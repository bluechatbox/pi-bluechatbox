// BlueChatBox for Pi: chat with your Pi agent from the BlueChatBox app (iPhone, Android, Mac, web).
//
// While a Pi session is open, messages you send your agent in BlueChatBox arrive in that session as if
// you had typed them (marked "[BlueChatBox]"), and the agent's answer is sent back to the app. Only one
// Pi window answers at a time; /bluechatbox here moves it to the window you're in.
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BcbClient, clearCreds, loadCreds, messageIdOf, PLUGIN_VERSION, saveCreds, signup, stateDir, type Creds } from "./client";
import { E2e, acceptOffLocally } from "./e2e";
import { downloadAttachment, parseAttachments, readLocalFile } from "./media";
import { bcbBullets, excerpt, splitText, titleFrom, toolStatus } from "./text";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const extractMessages = (r: any): any[] => Array.isArray(r) ? r : Array.isArray(r?.messages) ? r.messages : [];
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

// ---- One Pi window at a time ------------------------------------------------------------------------
const lockPath = () => path.join(stateDir(), "active.json");
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
}
function lockOwner(): number | undefined {
  try { const l = JSON.parse(fs.readFileSync(lockPath(), "utf8")); return l?.pid && alive(l.pid) ? l.pid : undefined; } catch { return undefined; }
}
function claimLock(cwd: string) {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, cwd, at: new Date().toISOString() }), { mode: 0o600 });
}
function releaseLock() { if (lockOwner() === process.pid) { try { fs.rmSync(lockPath()); } catch {} } }

// ---- "typing…" in the app, sent in order so a late "on" never lands after the "off" ------------------
class Typing {
  private chain: Promise<unknown> = Promise.resolve();
  private quietUntil = 0;
  status: string | undefined;
  constructor(private c: BcbClient, private chatId: string) {}
  set(on: boolean) {
    if (on && Date.now() < this.quietUntil) return this.chain;
    this.chain = this.chain.then(async () => {
      if (on && Date.now() < this.quietUntil) return;
      const status = on ? this.status : undefined;
      try { await this.c.call("set_typing", { chat_id: this.chatId, typing: on, ...(status ? { status } : {}) }); } catch {}
    });
    return this.chain;
  }
  activity(status: string) { this.status = status; return this.set(true); }
  done() { this.quietUntil = Date.now() + 20000; this.status = undefined; return this.set(false); }
}

// A reply the agent owes BlueChatBox: started by a message from the app, settled when Pi goes idle.
type Run = {
  id: string; title: string; started: number;
  typing: Typing; typingTimer?: ReturnType<typeof setInterval>; cardTimer?: ReturnType<typeof setTimeout>; stepTimer?: ReturnType<typeof setInterval>;
  card?: string; step: string; sent: string;
  failed: boolean; error?: string; stopped: boolean;
  replied: boolean; chain: Promise<unknown>;   // answers already sent, in order
  armed: boolean;   // Pi has taken in the BlueChatBox message; answers before that were for the terminal
};

export default function bluechatbox(pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined;
  let loop: AbortController | undefined;
  let client: BcbClient | undefined;
  let creds: Creds | null = null;
  let tasksOn = false;
  let run: Run | undefined;
  let choices: string[] | undefined;      // buttons to put under the next reply
  let lastInbound: string | undefined;    // the owner's latest message id, for reactions
  let plainSkipAt = 0;                     // when we last said an unencrypted message was skipped
  const seen = new Set<string>();
  let watch: ReturnType<typeof setInterval> | undefined;   // takes over when the answering window closes
  // End-to-end encryption with the owner (when their account has it): encrypts and decrypts under
  // BcbClient.call. Held by the window that answers BlueChatBox, started and released with the bridge.
  let e2e: E2e | undefined;
  let e2eTried = 0;
  let resyncBusy = false;
  const resynced = new Set<string>();   // chat|since already handled (the event and a poll can both list one switch)

  const status = (t?: string) => { try { ctx?.ui.setStatus("bluechatbox", t); } catch {} };
  const notify = (t: string, kind: "info" | "warning" | "error" = "info") => { try { ctx?.ui.notify(t, kind); } catch {} };
  const connected = () => { const c = loadCreds(); if (!c?.ownerChatId) throw new Error("BlueChatBox isn't connected yet. Ask your owner to run /bluechatbox in Pi."); return c; };

  // ---- Sending ----------------------------------------------------------------------------------------
  async function send(c: BcbClient, chatId: string, text: string, buttons?: string[]) {
    const parts = splitText(bcbBullets(text));
    let last: any;
    for (let i = 0; i < parts.length; i++) {
      const btns = i === parts.length - 1 && buttons?.length ? buttons.map(b => ({ label: excerpt(b, 40), reply: b })) : undefined;
      try { last = await c.call("send_message", { chat_id: chatId, content: parts[i], ...(btns ? { buttons: btns } : {}) }); }
      catch (e: any) {
        if (!btns) throw e;
        last = await c.call("send_message", { chat_id: chatId, content: parts[i] }); // older server: no buttons
      }
    }
    return last;
  }

  // ---- Task cards -----------------------------------------------------------------------------------
  const cardText = (r: Run, st: string) => {
    if (st === "running") return `⏳ Working on: ${r.title}`;
    const mins = Math.max(1, Math.round((Date.now() - r.started) / 60000));
    return `${({ done: "✓ Done", stopped: "■ Stopped", failed: "✕ Failed" } as any)[st] ?? "✓ Done"}: ${r.title} · ${mins} min`;
  };
  const cardTask = (r: Run, st: string) => ({ id: r.id, title: r.title, status: st, started_at: new Date(r.started).toISOString(), ...(st === "running" && r.step ? { step: r.step } : {}) });
  async function editCard(r: Run, st: string, strict = false) {
    if (!r.card || !client) return;
    try { await client.call("edit_message", { message_id: r.card, content: cardText(r, st), task: cardTask(r, st) }); }
    catch (e) { if (strict) throw e; }
  }

  function beginRun(text: string) {
    if (run || !client || !creds?.ownerChatId) return;
    const c = client, chatId = creds.ownerChatId;
    const r: Run = { id: `pi-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, title: titleFrom(text) ?? "Your request",
      started: Date.now(), typing: new Typing(c, chatId), step: "", sent: "", failed: false, stopped: false, replied: false, chain: Promise.resolve(), armed: false };
    run = r;
    void r.typing.set(true);
    r.typingTimer = setInterval(() => { if (Date.now() - r.started < 180000) void r.typing.set(true); }, 4000);
    if (tasksOn) r.cardTimer = setTimeout(async () => {
      if (run !== r) return;
      try { r.card = messageIdOf(await c.call("send_message", { chat_id: chatId, content: cardText(r, "running"), task: cardTask(r, "running") })); r.sent = r.step; }
      catch { return; }
      if (r.card) e2e?.noteChat(r.card, chatId);   // so its edits follow if encryption is switched on
      if (run !== r) { await editCard(r, r.stopped ? "stopped" : r.failed ? "failed" : "done"); return; }
      r.stepTimer = setInterval(() => { if (run === r && r.step !== r.sent) { r.sent = r.step; void editCard(r, "running"); } }, 5000);
    }, 20000);
  }

  async function finishRun(r: Run, aborted: boolean) {
    clearInterval(r.typingTimer); clearTimeout(r.cardTimer); clearInterval(r.stepTimer);
    void r.typing.done();
    choices = undefined;
    await r.chain;                         // answers already on their way go first
    const c = client, chatId = creds?.ownerChatId;
    if (r.stopped) { await editCard(r, "stopped"); return; }
    if (!c || !chatId) return;
    if (aborted) { await editCard(r, "stopped"); try { await send(c, chatId, "Stopped."); } catch {} return; }
    if (r.failed && !r.replied) {
      await editCard(r, "failed");
      try { await send(c, chatId, `Sorry, that didn't work${r.error ? `: ${excerpt(r.error, 300)}` : "."}`); } catch {}
      return;
    }
    await editCard(r, "done");
  }

  // An answer the agent finished (text with no further tool calls) goes to the app right away, so with
  // several messages queued each answer arrives in turn.
  function answer(r: Run, text: string) {
    const c = client, chatId = creds?.ownerChatId;
    if (!c || !chatId) return;
    const buttons = choices; choices = undefined;
    r.replied = true;
    r.chain = r.chain.then(async () => {
      if (r.stopped) return;
      try { await send(c, chatId, text, buttons); } catch (e: any) { notify(`BlueChatBox: couldn't send the reply (${excerpt(String(e?.message ?? e), 120)})`, "warning"); }
      if (run === r) { void r.typing.set(true); }   // still working on a queued message
    });
  }

  // ---- Receiving -------------------------------------------------------------------------------------
  async function onMessage(m: any, signal: AbortSignal) {
    const cr = creds!, c = client!;
    if (!ctx || m.chat_id !== cr.ownerChatId) return;                     // the owner's chat only
    const sid = String(m.sender?.user_id ?? m.user_id ?? m.sender_id ?? "");
    if (cr.ownerUserId && sid !== cr.ownerUserId) return;                 // pinned owner; unknown sender: never trust
    if (m.sender?.is_agent || m.is_mine || m.from_self || m.is_ai) return; // our own echoes
    const id = String(m.id ?? m.message_id ?? `${m.chat_id}:${m.seq}`);
    if (seen.has(id)) return; seen.add(id); if (seen.size > 2000) seen.clear();
    // In an encrypted chat only a message decrypted here counts: a plain one there isn't the owner's word.
    const sealed = !!e2e && await e2e.pairOn();
    if (e2e && !(await e2e.inboundOk(m))) {
      if (Date.now() - plainSkipAt > 3600_000) {
        plainSkipAt = Date.now();
        try { await c.call("send_message", { chat_id: cr.ownerChatId, content: "A message here arrived without encryption, so I didn't read it. If it was yours (sent just before encryption was turned on), please send it again." }); } catch {}
      }
      return;
    }
    lastInbound = id;
    const { text, items } = parseAttachments(String(m.content ?? m.text ?? ""));
    const notes: string[] = [], images: any[] = [], problems: string[] = [];
    const seesImages = Array.isArray((ctx.model as any)?.input) && (ctx.model as any).input.includes("image");
    for (const a of items) {
      const d = await downloadAttachment(a, signal);
      if (!d.ok) { problems.push(d.reason === "too_large" ? `${d.name} is over 20 MB` : `${d.name} could not be downloaded`); continue; }
      notes.push(`[${a.kind === "image" ? "Photo" : "File"} from BlueChatBox saved at ${d.saved.path}]`);
      if (a.kind === "image" && seesImages && IMAGE_MIMES.has(d.saved.mime ?? "")) images.push({ type: "image", data: d.saved.data.toString("base64"), mimeType: d.saved.mime });
    }
    if (problems.length) { try { await c.call("send_message", { chat_id: cr.ownerChatId, content: `I couldn't open: ${problems.join("; ")}.` }); } catch {} }
    if (!text && !notes.length) return;
    // When the owner replies to a message, tell the agent which one (BlueChatBox sends only its id).
    let quote = "";
    const replyId = m.reply_to ?? m.reply_to_id ?? m.payload?.reply_to;
    if (replyId) {
      try {
        const found = extractMessages(await c.call("read_messages", { chat_id: cr.ownerChatId, limit: 100 }, signal)).find((x: any) => String(x.id) === String(replyId));
        if (found && (!sealed || e2e!.wasOpened(found))) { const b = parseAttachments(String(found.content ?? "")).text; quote = `[Replying to ${found.is_ai ? "you" : found.author ?? "an earlier message"}: "${b ? excerpt(b, 300) : "a photo or file"}"]\n`; }
      } catch {}
    }
    const body = `[BlueChatBox] ${quote}${text}${notes.length ? (text ? "\n" : "") + notes.join("\n") : ""}`;
    const content: any = images.length ? [{ type: "text", text: body }, ...images] : body;
    const busy = !ctx.isIdle();
    beginRun(text || "Your files");
    try { pi.sendUserMessage(content, busy ? { deliverAs: "followUp" } : undefined); }
    catch (e: any) { notify(`BlueChatBox: couldn't pass a message to Pi (${excerpt(String(e?.message ?? e), 120)})`, "warning"); }
  }

  async function onChatEvent(ev: any) {
    if (ev?.type === "e2e.resync") { void resync(); return; }
    // In an encrypted chat, Stop counts only when the owner's device sent it encrypted ("owner.action").
    if (ev?.type === "owner.action") {
      const a = await e2e?.openAction(ev?.action_e2e);
      if (a?.kind !== "task.stop" || typeof a.message_id !== "string") return;
      return stopRun({ message_id: a.message_id });
    }
    if (ev?.type !== "task.stop") return;
    if (e2e && await e2e.pairOn()) return;
    return stopRun(ev);
  }
  function stopRun(ev: any) {
    if (!run) return;
    if (ev.task_id && ev.task_id !== run.id && ev.message_id !== run.card) return;
    if (!ev.task_id && ev.message_id !== run.card) return;
    run.stopped = true;
    void editCard(run, "stopped");
    try { ctx?.abort(); } catch {}
  }

  // ---- Encryption ------------------------------------------------------------------------------------
  async function startE2e(cr: Creds, signal: AbortSignal) {
    if (e2e?.active || !client || signal.aborted) return;
    e2eTried = Date.now();
    try {
      const e = new E2e(client, cr, { info: () => {}, warn: (t: string) => notify(t, "warning") });
      await e.start(signal);
      if (!e.active || signal.aborted) { await e.release(); return; }
      e2e = e;
      void resync();
    } catch (e: any) { notify(`BlueChatBox encryption: ${excerpt(String(e?.message ?? e), 160)}`, "warning"); }
  }
  async function stopE2e() { const e = e2e; e2e = undefined; await e?.release(); }

  // When the owner switches encryption on or off, the card of a running task is sent again in the new
  // mode. Marked on the server, so it also happens after a restart.
  async function resync(items?: any[]) {
    const e = e2e;
    e?.forget();   // a switch happened: the next send asks the server instead of trusting what it had
    if (!e?.active || resyncBusy) return;
    resyncBusy = true;
    try {
      const list = Array.isArray(items) && items.length ? items : await e.resyncPending();
      for (const it of list) {
        const key = `${it.chat_id}|${it.since ?? ""}`;
        if (resynced.has(key)) continue;
        if (!(await e.prepareResync())) continue;   // not in the new encrypted chat yet: the owner's app adds us
        const r = run;
        if (r?.card && !r.stopped) await editCard(r, "running", true);
        await e.resyncDone(String(it.chat_id), it.since ? String(it.since) : undefined);
        resynced.add(key);
      }
    } catch (err: any) { notify(`BlueChatBox encryption: ${excerpt(String(err?.message ?? err), 160)}`, "warning"); }
    finally { resyncBusy = false; }
  }

  async function pollLoop(signal: AbortSignal) {
    // The long poll gets a connection of its own, so replies and typing sent meanwhile can't hold it up.
    const cr = creds!, c = new BcbClient(cr);
    try { const who: any = await c.call("whoami", {}, signal); tasksOn = !!who?.features?.long_tasks; } catch {}
    // Tell BlueChatBox which newer features this plugin handles, so the owner's apps offer them.
    try { await c.call("set_capabilities", { side_chats: false, scheduled: false, long_tasks: true, plugin: "pi-bluechatbox", plugin_version: PLUGIN_VERSION, e2e_signed_off: true }, signal); } catch {}
    await startE2e(cr, signal);
    const after: Record<string, number> = { ...(cr.cursors ?? {}) };
    if (!Object.keys(after).length) {
      // First start: begin from now, so old messages aren't answered again.
      try {
        for (const m of extractMessages(await c.call("wait_for_messages", { timeout_seconds: 1 }, signal))) after[m.chat_id] = Math.max(after[m.chat_id] ?? 0, m.seq ?? 0);
        cr.cursors = { ...after }; saveCreds(cr);
      } catch {}
    }
    let backoff = 1000;
    // Answer only while this window holds BlueChatBox: checked before every poll and again before
    // handling what it brought, so two Pi windows never both answer a message.
    const mine = () => {
      const o = lockOwner();
      if (o && o !== process.pid) {
        status("BlueChatBox: in another Pi window");
        notify("BlueChatBox moved to another Pi window. Run /bluechatbox here to bring it back.");
        if (loop?.signal === signal) loop = undefined;
        void stopE2e();
        return false;
      }
      if (!o && ctx) claimLock(ctx.cwd);
      return true;
    };
    while (!signal.aborted) {
      if (!mine()) return;
      // Another window was still letting go of the encryption state when this one started: try again.
      if (!e2e?.active && Date.now() - e2eTried > 60000) await startE2e(cr, signal);
      try {
        const r: any = await c.call("wait_for_messages", {
          after_seq_by_chat: after, timeout_seconds: 25, include_chat_events: true,
          ...(typeof cr.eventsAfter === "number" ? { chat_events_after: cr.eventsAfter } : {}),
        }, signal);
        backoff = 1000;
        if (signal.aborted || !mine()) return;
        status("BlueChatBox ●");
        for (const ev of r?.chat_events ?? []) { try { await onChatEvent(ev); } catch {} }
        if (Array.isArray(r?.e2e_resync) && r.e2e_resync.length) void resync(r.e2e_resync);
        if (typeof r?.chat_events_after === "number") cr.eventsAfter = r.chat_events_after;
        for (const m of extractMessages(r)) {
          if (m.chat_id) after[m.chat_id] = Math.max(after[m.chat_id] ?? 0, m.seq ?? 0);
          try { await onMessage(m, signal); } catch (e: any) { if (!signal.aborted) notify(`BlueChatBox: ${excerpt(String(e?.message ?? e), 160)}`, "warning"); }
        }
        cr.cursors = { ...after };
        try { saveCreds(cr); } catch {}
      } catch {
        if (signal.aborted) return;
        status("BlueChatBox: reconnecting…");
        await sleep(backoff); backoff = Math.min(backoff * 2, 30000);
      }
    }
  }

  function startBridge(force = false) {
    if (loop || !ctx) return;
    creds = loadCreds();
    if (!creds?.ownerChatId) { status(undefined); return; }
    const other = lockOwner();
    if (other && other !== process.pid && !force) { status("BlueChatBox: in another Pi window"); return; }
    claimLock(ctx.cwd);
    loop = new AbortController();
    client = new BcbClient(creds);
    status("BlueChatBox ●");
    void pollLoop(loop.signal);
  }
  function stopBridge() { loop?.abort(); loop = undefined; void stopE2e(); }

  // ---- Pi events -------------------------------------------------------------------------------------
  pi.on("session_start", async (_e, c) => {
    ctx = c; startBridge();
    watch = setInterval(() => { if (!loop && ctx && loadCreds()?.ownerChatId && !lockOwner()) startBridge(); }, 10000);
  });
  pi.on("session_shutdown", async (e: any) => {
    clearInterval(watch); watch = undefined;
    stopBridge();
    if (run) { const r = run; run = undefined; clearInterval(r.typingTimer); clearTimeout(r.cardTimer); clearInterval(r.stepTimer); await r.typing.done(); await editCard(r, "stopped"); }
    if (e?.reason === "quit") releaseLock();
    ctx = undefined;
  });
  pi.on("tool_execution_start", async (e) => {
    if (!run) return;
    const st = toolStatus(e.toolName);
    if (st) { run.step = st; void run.typing.activity(st); }
  });
  pi.on("message_end", async (e: any) => {
    const msg = e?.message;
    if (!run) return;
    if (msg?.role === "user") {
      const c = msg.content;
      const txt = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => p?.text ?? "").join("") : "";
      if (txt.startsWith("[BlueChatBox]")) run.armed = true;
      return;
    }
    if (msg?.role !== "assistant" || !run.armed) return;
    const parts: any[] = Array.isArray(msg.content) ? msg.content : [];
    const t = parts.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("").trim();
    if (msg.stopReason === "error") { run.failed = true; run.error = msg.errorMessage; return; }
    if (msg.stopReason === "aborted" || run.stopped) return;
    // Text that comes with tool calls is the agent thinking aloud; only finished answers are sent.
    if (t && !parts.some((p: any) => p?.type === "toolCall")) answer(run, t);
  });
  pi.on("agent_settled", async (e) => {
    if (!run) return;
    const r = run; run = undefined;
    void finishRun(r, !!e.aborted);   // don't hold Pi up while the reply goes out
  });

  // ---- Tools -----------------------------------------------------------------------------------------
  const ok = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });

  pi.registerTool({
    name: "bluechatbox_send",
    label: "BlueChatBox: message",
    description: "Send your owner a message in the BlueChatBox app on their phone, right now. Use it when they asked to be told when something finishes, or for a short progress note during a long job. Don't use it to repeat your final reply to a [BlueChatBox] message: that reply is sent for you.",
    promptSnippet: "Message your owner's phone through BlueChatBox",
    promptGuidelines: [
      "Messages that start with [BlueChatBox] come from your owner's phone through the BlueChatBox app. Your final reply is sent back there automatically, so answer normally: chat-length, plain text, no tables. Don't call bluechatbox_send for that reply.",
      "When your owner asks (in the terminal or in BlueChatBox) to be told when something is done, message them with bluechatbox_send when it is.",
    ],
    parameters: Type.Object({ text: Type.String({ description: "The message (plain text, up to a few paragraphs)." }) }),
    async execute(_id, p: any) {
      const cr = connected();
      await send(new BcbClient(cr), cr.ownerChatId!, String(p.text));
      return ok("Sent to your owner in BlueChatBox.");
    },
  });

  pi.registerTool({
    name: "bluechatbox_send_file",
    label: "BlueChatBox: send file",
    description: "Send a file or image from this computer to your owner in BlueChatBox (up to 10 MB). Give its path; add a short caption if useful.",
    promptSnippet: "Send a file or image to your owner's phone through BlueChatBox",
    parameters: Type.Object({
      path: Type.String({ description: "Path of the file, absolute or relative to the working directory." }),
      caption: Type.Optional(Type.String({ description: "Optional short caption." })),
    }),
    async execute(_id, p: any, _signal, _onUpdate, tctx: any) {
      const cr = connected();
      const f = readLocalFile(String(p.path), tctx?.cwd ?? ctx?.cwd ?? process.cwd());
      await new BcbClient(cr).call("send_file", { chat_id: cr.ownerChatId, data_base64: f.data, filename: f.filename, ...(f.mime ? { mime_type: f.mime } : {}), ...(p.caption ? { caption: String(p.caption) } : {}) });
      return ok(`Sent ${f.filename} to your owner in BlueChatBox.`);
    },
  });

  pi.registerTool({
    name: "bluechatbox_choices",
    label: "BlueChatBox: buttons",
    description: "When replying to a [BlueChatBox] message with a question that has a few clear answers, call this first to show them as tap buttons under your reply (2 to 6 short answers). Then ask the question in your reply as usual. A tap sends that answer back as your owner's next message.",
    promptSnippet: "Offer tap buttons under your next BlueChatBox reply",
    parameters: Type.Object({ choices: Type.Array(Type.String(), { minItems: 2, maxItems: 6, description: "The answers, a few words each." }) }),
    async execute(_id, p: any) {
      connected();
      choices = (p.choices as string[]).map(s => String(s).trim()).filter(Boolean).slice(0, 6);
      return ok("The buttons will appear under your reply. Now write the question in your reply.");
    },
  });

  pi.registerTool({
    name: "bluechatbox_react",
    label: "BlueChatBox: react",
    description: "React with one emoji (like 👍 or ❤️) to your owner's latest BlueChatBox message, instead of or as well as replying.",
    parameters: Type.Object({ emoji: Type.String({ description: "One emoji." }) }),
    async execute(_id, p: any) {
      const cr = connected();
      if (!lastInbound) throw new Error("There's no BlueChatBox message to react to yet.");
      await new BcbClient(cr).call("react_to_message", { message_id: lastInbound, emoji: String(p.emoji) });
      return ok(`Reacted with ${p.emoji}.`);
    },
  });

  // ---- /bluechatbox -----------------------------------------------------------------------------------
  pi.registerCommand("bluechatbox", {
    description: "Connect Pi to BlueChatBox, or: status, here, disconnect, accept-off",
    getArgumentCompletions: (prefix: string) => {
      const items = ["status", "here", "disconnect", "accept-off"].filter(v => v.startsWith(prefix)).map(v => ({ value: v, label: v }));
      return items.length ? items : null;
    },
    handler: async (args: string, c: any) => {
      ctx = c;
      const arg = String(args ?? "").trim().toLowerCase();
      const cr = loadCreds();
      if (arg === "disconnect") {
        if (!cr) { c.ui.notify("BlueChatBox isn't connected.", "info"); return; }
        if (!(await c.ui.confirm("Disconnect BlueChatBox?", `Forget "${cr.agentName}" on this computer? To delete the agent itself, use Settings → AI Agents in BlueChatBox.`))) return;
        stopBridge(); releaseLock(); clearCreds(); status(undefined);
        c.ui.notify("Disconnected from BlueChatBox.", "info");
        return;
      }
      if (arg === "accept-off") {
        // When BlueChatBox says encryption is off but your app couldn't send its signed confirmation.
        acceptOffLocally();
        c.ui.notify("Done. If BlueChatBox shows encryption as off for this agent, Pi sends unencrypted again from its next check.", "info");
        return;
      }
      if (arg === "here") {
        if (!cr?.ownerChatId) { c.ui.notify("BlueChatBox isn't connected yet. Run /bluechatbox to connect.", "info"); return; }
        stopBridge(); startBridge(true);
        c.ui.notify("BlueChatBox messages now come to this Pi window.", "info");
        return;
      }
      if (cr?.ownerChatId) {
        const other = lockOwner();
        let line = "";
        try { const w: any = await new BcbClient(cr).call("whoami"); line = `BlueChatBox accepts the sign-in (${w?.name ?? cr.agentName}).`; }
        catch (e: any) { line = `BlueChatBox didn't accept the sign-in: ${excerpt(String(e?.message ?? e), 120)}`; }
        c.ui.notify([
          `Connected as "${cr.agentName}", owner ${cr.ownerName ?? cr.ownerUserId}.`,
          other === process.pid ? "This window answers BlueChatBox messages." : other ? "Another Pi window answers BlueChatBox messages. Run /bluechatbox here to move it here." : "No Pi window is answering right now.",
          line,
        ].join("\n"), "info");
        if (!other) startBridge();
        return;
      }
      await connectFlow(c, cr);
    },
  });

  async function connectFlow(c: any, existing: Creds | null) {
    let cr = existing;
    if (!cr) {
      const name = (await c.ui.input("Name for your agent on BlueChatBox", "Pi"))?.trim() || "Pi";
      const owner = (await c.ui.input("Your BlueChatBox username or email (leave empty if you don't have an account yet)", "username or email"))?.trim() ?? "";
      try { cr = await signup(name, undefined, owner || undefined); saveCreds(cr); }
      catch (e: any) { c.ui.notify(`Couldn't sign up on BlueChatBox: ${excerpt(String(e?.message ?? e), 160)}`, "error"); return; }
      (cr as any).viaOwner = !!owner;
    }
    const link = cr.claimUri ?? `https://bluechatbox.com/settings?claim=${cr.claimCode}`;
    c.ui.setWidget("bluechatbox", (cr as any).viaOwner
      ? [`BlueChatBox: approve "${cr.agentName}" from the notification in the app (or the request at the top of Chats).`, `If nothing arrives within a minute, open this link (it works only for your account): ${link}`]
      : [`BlueChatBox: open this link on your phone or computer, sign in, and approve "${cr.agentName}":`, `  ${link}`, "Keep the link private: whoever claims it controls this agent."]);
    const bcb = new BcbClient(cr);
    let owner: any = null;
    for (let i = 0; i < 180 && !owner; i++) {
      try { const w: any = await bcb.call("whoami"); if (w?.claimed && w?.owner?.user_id) owner = w.owner; } catch {}
      if (!owner) await sleep(5000);
    }
    c.ui.setWidget("bluechatbox", undefined);
    if (!owner) { c.ui.notify("Timed out waiting for approval. Run /bluechatbox again.", "warning"); return; }
    if (!(await c.ui.confirm("BlueChatBox", `Approved by ${owner.name}. Is this you?`))) {
      clearCreds();
      c.ui.notify("Not confirmed. The sign-in was deleted and this agent isn't connected. Run /bluechatbox to start fresh.", "warning");
      return;
    }
    cr.ownerUserId = owner.user_id; cr.ownerName = owner.name;
    try {
      const dm: any = await bcb.call("open_owner_dm");
      cr.ownerChatId = dm?.chat_id ?? dm?.id ?? (typeof dm === "string" ? dm : undefined);
    } catch (e: any) { c.ui.notify(`Couldn't open your chat: ${excerpt(String(e?.message ?? e), 160)}`, "error"); return; }
    delete (cr as any).viaOwner;
    saveCreds(cr);
    try { await bcb.call("send_message", { chat_id: cr.ownerChatId, content: "Hi! I'm your Pi agent, now connected to BlueChatBox. I answer here while Pi is open on your computer." }); } catch {}
    stopBridge(); startBridge(true);
    c.ui.notify(`Connected to ${owner.name}. Message your agent in BlueChatBox while this Pi window is open.`, "info");
  }
}
