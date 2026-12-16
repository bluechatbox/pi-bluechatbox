// End-to-end encryption (MLS, RFC 9420) for the chats between the agent and its owner. The
// protocol every client follows is in BlueChatBox's agent e2e docs: one MLS group per owner↔agent
// pair, named by their main chat (side chats share it); members are every e2e device of the owner
// and this plugin install. The server never sees a key or a message: it hands out key packages,
// keeps commits in one order and passes welcomes.
//
// This module sits under BcbClient.call: once the owner's account has the feature, send_message and
// edit_message to an encrypted chat are encrypted here, and read_messages / wait_for_messages come
// back with the text decrypted, so the rest of the plugin works as before. The MLS core (mls-rs
// built to wasm, from bluechatbox/bluechatbox-mls) ships in ../mls.
//
// Ported from the OpenClaw plugin's e2e.ts, cut down to what Pi uses: messages (with buttons and task
// cards), edits, files and reads. Pi has no side chats, scheduled jobs or polls, so no titles to encrypt.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { hooks, loadCreds, saveCreds, stateDir as piDir, type BcbClient, type Creds } from "./client";
import * as safeFetch from "./safe-fetch";

const req = createRequire(import.meta.url);
let core: any;
const mls = () => (core ??= req("../mls/bcb_mls.js"));

const stateDir = () => path.join(piDir(), "e2e");
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const gid = (main: string) => enc.encode(main);
// A message can be edited, so a decrypted copy is kept per message id *and* ciphertext.
const keyOf = (id: string, msg: string) => `${id}:${crypto.createHash("sha256").update(msg).digest("base64url").slice(0, 16)}`;
const PLACEHOLDER = "🔒 Encrypted message";
const MAX_PLAIN = 5000;

type ChatState = { available: boolean; on: boolean; group_chat_id?: string; epoch?: number; generation?: number;
  off_notice?: { epoch?: number; msg?: string; generation?: number };   // the owner's signed "encryption off" (see guardOff)
  held?: boolean };                                                     // the server says off, but no valid notice: still treated as on
// gen: per group, the server's `generation` our copy belongs to (missing = 0). Turning encryption
// off and on again starts a new group with a new generation: our old copy is then dropped.
type Saved = { user_id: string; device_id: string; joined: Record<string, number>; gen?: Record<string, number>; created?: Record<string, boolean>; on?: Record<string, boolean>;
  // need: pairs this install has seen encrypted, with the generation. Only the owner's signed notice (or the
  // local accept-off command) takes a pair out; the server saying "off" does not.
  need?: Record<string, number>;
  // acts: ids of owner actions already carried out (id -> when), so one can't be played again.
  acts?: Record<string, number> };
// A file inside an encrypted message (protocol: AES-256-GCM per file, key in the MLS message).
type Att = { id: string; kind?: string; name?: string; mime?: string; size?: number; key: string; nonce: string; sha256: string; width?: number; height?: number; duration_ms?: number | null; view_once?: boolean };
// extra: the body's cards (poll, location, meeting_point, contact), shown as if they were in the payload.
type Plain = { chat_id: string; text: string | null; reply_to?: string | null; buttons?: unknown; attachments?: Att[]; extra?: Record<string, unknown>; failed?: "before_device" | "unreadable"; at: number;
  // own: this agent sent it (kept because a sender can't decrypt its own message). Never counts as the owner's.
  own?: boolean;
  // in: decrypted here from the group (someone else's message). Only these count as the owner's word.
  in?: boolean };
const MAX_FILE = 20 * 1024 * 1024;     // the MCP upload_file limit

// Decrypted messages show their files as the usual content tokens with a stand-in link; media.ts asks
// hooks.e2eFile for such a link and gets the decrypted bytes instead of downloading it.
const fileLinks = new Map<string, { chat: string; a: Att; mid?: string }>();
const linkFor = (chat: string, a: Att) => `https://bluechatbox.com/e2e-file/${chat}/${a.id}`;

function imageSize(b: Buffer): { width?: number; height?: number } {
  try {
    if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };   // PNG
    if (b.length > 10 && b.toString("ascii", 0, 3) === "GIF") return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    if (b.length > 30 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
      const f = b.toString("ascii", 12, 16);
      if (f === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
      if (f === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
      if (f === "VP8L") { const v = b.readUInt32LE(21); return { width: 1 + (v & 0x3fff), height: 1 + ((v >> 14) & 0x3fff) }; }
    }
    if (b[0] === 0xff && b[1] === 0xd8) {                                                                                         // JPEG: find a SOF marker
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1], len = b.readUInt16BE(i + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
        i += 2 + len;
      }
    }
  } catch {}
  return {};
}

function sniff(b: Buffer): string | undefined {
  if (b.length > 4 && b.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b.toString("ascii", 0, 3) === "GIF") return "image/gif";
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (b.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  return undefined;
}
const kindOf = (mime: string) => mime.startsWith("image/") && mime !== "image/svg+xml" ? "image" : mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "voice" : "file";
type Log = { info?: (s: string) => void; warn?: (s: string) => void };

/** A response body read up to `limit` bytes: refused at once by its Content-Length, and cut off while
 *  streaming if it runs past (so an oversized file never sits whole in memory). */
async function readBounded(res: Response, limit: number): Promise<Buffer> {
  const tooLarge = () => Object.assign(new Error("too large"), { tooLarge: true });
  const len = Number(res.headers.get("content-length") || 0);
  if (len > limit) { try { await res.body?.cancel(); } catch {} throw tooLarge(); }
  if (!res.body) return Buffer.alloc(0);
  const reader = (res.body as any).getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) { try { await reader.cancel(); } catch {} throw tooLarge(); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/** Downloads go through an SSRF guard (safe-fetch.ts: addresses checked at connect time, no
 *  private/loopback/link-local targets, every redirect hop checked); tests put a stand-in here. */
export const net: { guard?: { fetchWithSsrFGuard: (p: any) => Promise<{ response: Response; release: () => Promise<void> }> } } = { guard: safeFetch };

async function guardedGet(url: string, limit: number, opts: { signal?: AbortSignal; redirects: number; failed: (status: number) => string }) {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("Only https links can be fetched");
  if (u.username || u.password) throw new Error("Links with a user name or password can't be fetched");
  if (u.port && u.port !== "443") throw new Error("Only links on the standard https port can be fetched");
  const { response, release } = await net.guard!.fetchWithSsrFGuard({
    url: u.toString(), requireHttps: true, maxRedirects: opts.redirects, timeoutMs: 60_000,
    signal: opts.signal, auditContext: "bluechatbox-e2e-file",
  });
  try {
    if (!response.ok) { try { await response.body?.cancel(); } catch {} throw new Error(opts.failed(response.status)); }
    const bytes = await readBounded(response, limit);
    return { bytes, mime: response.headers.get("content-type")?.split(";")[0].trim() ?? "" };
  } finally { try { await release(); } catch {} }
}

const SENDS = new Set(["send_message", "create_poll", "send_file", "edit_message", "new_chat", "set_chat_title", "report_scheduled_jobs"]);

/** Written like the credentials: owner-only file, replaced in one step. */
function writeSecret(p: string, data: string | Uint8Array) {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, p);
}

const inRun = new AsyncLocalStorage<boolean>();   // true inside run(): the MLS state is ours to touch
const ACCEPT_OFF = "accept-off";                  // marker file written by `/bluechatbox accept-off`
const HELD = "BlueChatBox says end-to-end encryption was turned off for this chat, but this computer hasn't received your signed confirmation, so nothing was sent unencrypted. Turn encryption off again from an up-to-date BlueChatBox app, or run /bluechatbox accept-off in Pi.";
class HeldError extends Error { constructor() { super(HELD); } }
function readSaved(): Saved | null {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir(), "state.json"), "utf8")); } catch { return null; }
}
/** For the person running Pi: accept that encryption is off without the owner's signed notice (no owner
 *  device can make one any more, say). Picked up on the next check. */
export function acceptOffLocally() { writeSecret(path.join(stateDir(), ACCEPT_OFF), new Date().toISOString()); }

/** The last on/off this install confirmed for a chat, read from its saved state (no lock needed to read). */
function savedOn(chat: string): boolean | undefined {
  try { const v = JSON.parse(fs.readFileSync(path.join(stateDir(), "state.json"), "utf8"))?.on?.[chat]; return typeof v === "boolean" ? v : undefined; }
  catch { return undefined; }
}

/** One process at a time owns the MLS state. The lock file holds our pid; a dead process's lock is taken over. */
const lockFile = () => path.join(stateDir(), "lock");
function dropLock() { try { if (fs.readFileSync(lockFile(), "utf8") === String(process.pid)) fs.rmSync(lockFile()); } catch {} }
function takeLock(): boolean {
  const p = lockFile();
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(p, String(process.pid), { flag: "wx", mode: 0o600 });
      process.once("exit", dropLock);
      return true;
    } catch {
      let pid = 0; try { pid = Number(fs.readFileSync(p, "utf8")) || 0; } catch {}
      if (pid === process.pid) return true;
      let alive = false; try { if (pid) { process.kill(pid, 0); alive = true; } } catch {}
      if (alive) return false;
      try { fs.rmSync(p); } catch {}
    }
  }
  return false;
}

function userIdFromToken(token: string): string {
  const part = token.split(".")[1] ?? "";
  const sub = JSON.parse(Buffer.from(part, "base64url").toString("utf8"))?.sub;
  if (!sub) throw new Error("no user id in the access token");
  return String(sub);
}

export class E2e {
  private st!: Saved;
  private device: any = null;
  private plain = new Map<string, Plain>();
  private plainDirty = false;
  private lostDevice?: string;
  private chain: Promise<unknown> = Promise.resolve();
  private states = new Map<string, { at: number; s: ChatState }>();
  private sentChat = new Map<string, string>();      // our encrypted messages: id -> chat (for edits)
  private synced = new Map<string, { commits: number; roster: number }>();
  private lastRegister = 0;
  private knownOn = new Map<string, boolean>();   // last confirmed on/off per chat (also saved in state.json)
  active = false;
  private stopped = false;

  constructor(private c: BcbClient, private creds: Creds, private log: Log = {}) {}

  /** Call once when the channel starts. Turns encryption handling on if the owner's account has
   *  the feature; registers this install as a device so the owner can switch encryption on. */
  async start(signal?: AbortSignal): Promise<void> {
    // The guard goes in first: until encryption is ready, nothing is sent to a chat that's (or was last
    // seen) encrypted, whatever happens below (see notReady). index.ts calls start again a minute later.
    hooks.call = (client, tool, args, sig) => this.call(client, tool, args, sig);
    hooks.e2eFile = (url, max, sig) => this.fileFor(url, max, sig);
    hooks.owner = this;
    if (!this.creds.ownerChatId) return;
    let s: ChatState;
    try { s = await this.state(this.creds.ownerChatId, true); }
    catch (e: any) { this.log.warn?.(`bluechatbox e2e: ${e?.message ?? e}`); return; }
    if (!s.available) return;
    // Only the Pi window that answers BlueChatBox holds the encryption state (index.ts starts and
    // releases this with the bridge). Another window still holding it is finishing up: tried again later.
    if (!takeLock()) { this.log.info?.("bluechatbox e2e: another Pi window holds the encryption state"); return; }
    try {
      await this.run(async () => {
        await this.load();
        await this.register();
        if (s.on && s.group_chat_id) await this.sync(s.group_chat_id, true, true);
      });
    } catch (e: any) { this.log.warn?.(`bluechatbox e2e: setup failed, trying again soon: ${e?.message ?? e}`); return; }
    this.active = true;
    this.stopped = false;
    this.log.info?.(`BlueChatBox: end-to-end encryption ready (${s.on ? "on" : "off"} for your chat)`);
    // Keep up with the owner's commits (their apps add and remove devices), and top up key packages
    // every 10 minutes.
    (async () => {
      let ticks = 0;
      while (!signal?.aborted && !this.stopped) {
        await new Promise(r => setTimeout(r, 60_000));
        if (signal?.aborted || this.stopped) break;
        ticks++;
        try {
          const now = await this.state(this.creds.ownerChatId!, true);
          await this.run(async () => {
            if (ticks % 10 === 0) await this.register();
            if (now.on && !now.held && now.group_chat_id) await this.sync(now.group_chat_id, true, true);
          });
        } catch (e: any) { this.log.warn?.(`bluechatbox e2e: ${e?.message ?? e}`); }
      }
    })();
  }

  /** This window stops answering BlueChatBox: save, let go of the state, and stop encrypting here. */
  async release(): Promise<void> {
    if (!this.active) return;
    this.stopped = true;
    this.active = false;   // the guard stays: sends to an encrypted chat keep being refused (notReady)
    if (hooks.owner === this) hooks.e2eFile = undefined;
    await this.chain.catch(() => {});
    this.device = null;
    dropLock();
  }

  // ---- re-sending after the owner switches encryption on or off --------------------------------
  // On every switch the server marks the pair; the plugin then re-sends what's still live (on Pi, the
  // card of a running task) in the new mode, and clears the mark (resync_done).

  /** Chats whose owner switched encryption since we last re-sent: [{chat_id, on, since}]. */
  async resyncPending(): Promise<{ chat_id: string; on: boolean; since: string }[]> {
    const r: any = await this.e2e("resync_pending");
    return Array.isArray(r?.chats) ? r.chats : Array.isArray(r) ? r : [];
  }

  /** Fresh state for the pair and, when encryption is on, the new group joined. False while we
   *  aren't in the new group yet (the owner's app adds us); the caller tries again later. */
  async prepareResync(): Promise<boolean> {
    this.states.clear();
    const s = await this.state(this.creds.ownerChatId!, true);
    if (!s.on) return true;
    if (!s.group_chat_id) return false;
    return this.run(async () => { await this.load(); return this.sync(s.group_chat_id!, true, true); });
  }

  async resyncDone(chatId: string, since?: string): Promise<boolean> {
    const r: any = await this.e2e("resync_done", { chat_id: chatId, ...(since ? { since } : {}) });
    return !!r?.cleared;
  }

  /** The chat of a message we sent, so a later edit can be encrypted even if the post went out plain. */
  noteChat(messageId: string, chatId: string) { if (messageId && chatId) this.sentChat.set(messageId, chatId); }

  // ---- state ---------------------------------------------------------------------------------

  /** Serialises everything that touches the MLS state, and saves it after each step. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(async () => {
      try { return await inRun.run(true, fn); }
      finally { if (this.device) this.save(); }
    });
    this.chain = next.catch(() => {});
    return next;
  }

  private async load() {
    if (this.device) return;
    const userId = userIdFromToken(await this.c.token());
    const dir = stateDir();
    let st: Saved | null = null; try { st = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")); } catch {}
    let snap: Uint8Array | null = null; try { snap = new Uint8Array(fs.readFileSync(path.join(dir, "mls.bin"))); } catch {}
    const { Device } = mls();
    if (st && st.user_id === userId && snap) {
      this.st = st;
      this.device = Device.restore(snap);
    } else {
      // First start, or the state was lost: a new device. The old one (if we know it) is forgotten
      // on the server, and the owner's next online device adds this one in its place.
      const old = this.creds.e2eDevice;
      this.lostDevice = old && old !== st?.device_id ? old : st?.device_id;
      this.st = { user_id: userId, device_id: crypto.randomUUID(), joined: {} };
      this.device = new Device(enc.encode(`${userId}/${this.st.device_id}`));
      this.creds.e2eDevice = this.st.device_id;
      saveCreds({ ...(loadCreds() ?? this.creds), e2eDevice: this.st.device_id });
      try { fs.rmSync(path.join(dir, "plain.json")); } catch {}
    }
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(dir, "plain.json"), "utf8")) as Record<string, Plain>;
      for (const [k, v] of Object.entries(saved)) this.plain.set(k, v);
    } catch {}
  }

  private save() {
    const dir = stateDir();
    writeSecret(path.join(dir, "mls.bin"), this.device.export());
    writeSecret(path.join(dir, "state.json"), JSON.stringify(this.st));
    if (this.plainDirty) {
      const rows = [...this.plain.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_PLAIN);
      this.plain = new Map(rows);
      writeSecret(path.join(dir, "plain.json"), JSON.stringify(Object.fromEntries(rows)));
      this.plainDirty = false;
    }
  }

  private keep(key: string, p: Plain) { this.plain.set(key, p); this.plainDirty = true; }

  private e2e(action: string, args: Record<string, unknown> = {}) {
    return this.c.callRaw("e2e", { action, ...args });
  }

  async state(chatId: string, fresh = false): Promise<ChatState> {
    const hit = this.states.get(chatId);
    if (hit && !fresh && Date.now() - hit.at < 30_000) return hit.s;
    const s = await this.guardOff(chatId, await this.e2e("state", { chat_id: chatId }) as ChatState);
    this.states.set(chatId, { at: Date.now(), s });
    this.knownOn.set(chatId, !!s.on);
    if (this.st && (this.st.on ??= {})[chatId] !== !!s.on) { this.st.on[chatId] = !!s.on; if (this.device) void this.run(async () => {}); }
    return s;
  }

  /** This install keeps at least 5 unused key packages on the server (tops up to 20). */
  private async register() {
    if (this.lostDevice) {
      try { await this.e2e("forget_device", { device_id: this.lostDevice }); } catch {}
      this.lostDevice = undefined;
    }
    const r: any = await this.e2e("devices", { user_id: this.st.user_id });
    const unused = (r?.devices ?? []).find((x: any) => x.device_id === this.st.device_id)?.unused ?? 0;
    this.lastRegister = Date.now();
    if (unused >= 5) return;
    const packages = Array.from({ length: 20 - unused }, () => b64(this.device.keyPackage()));
    await this.e2e("publish_key_packages", {
      device_id: this.st.device_id, platform: "pi", label: `Pi on ${({ darwin: "Mac", win32: "Windows", linux: "Linux" } as Record<string, string>)[process.platform] ?? "a computer"}`, packages,
      ...(unused === 0 ? { last_resort: b64(this.device.keyPackage()) } : {}),
    });
  }

  // ---- group ---------------------------------------------------------------------------------

  /** Brings the group up to date: joins from a waiting welcome and applies the commits we missed.
   *  False if we're not in it yet (the owner's app lets this install in). */
  private async sync(main: string, on: boolean, force = false): Promise<boolean> {
    const d = this.device, g = gid(main), now = Date.now();
    // Step 0: a new generation means the owner started the group afresh; drop our old copy.
    const st = await this.state(main).catch(() => null);
    if (st) {
      const gen = Number(st.generation ?? 0);
      this.st.gen ??= {};
      if ((this.st.gen[main] ?? 0) !== gen) {
        if (d.hasGroup(g)) { d.deleteGroup(g); this.log.info?.("bluechatbox e2e: encryption was restarted; joining the new group"); }
        delete this.st.joined[main];
        this.synced.delete(main);
        this.st.gen[main] = gen;
      }
    }
    const last = this.synced.get(main) ?? { commits: 0, roster: 0 };
    for (let attempt = 0; ; attempt++) {
      if (!(await this.joinOrCreate(main, on))) return false;
      if (force || attempt || now - last.commits > 3000) {
        // Commits we missed, in order (skipped if we looked a moment ago).
        if (!(await this.applyCommits(main))) {
          if (attempt) return false;
          continue;  // our own group clashed with the real one: dropped, join from the welcome
        }
        last.commits = now;
      }
      break;
    }
    // Who is in the group is the owner's to decide: their apps add and remove devices. This install only
    // follows their commits, so nothing the server lists can put a device into the encrypted chat from here.
    this.synced.set(main, last);
    return true;
  }

  // ---- only the owner turns encryption off ------------------------------------------------------
  // The server says whether the chat is encrypted, but a server that could just say "off" could read the
  // agent's next messages. So once this install has seen the chat encrypted, "off" counts only with the
  // owner's notice: an MLS message from one of their devices, in the pair's group, saying this
  // generation is turned off. Without it the chat is still treated as encrypted (held), and since the
  // server no longer takes encrypted posts, nothing is sent at all.
  private heldLogged = new Set<string>();
  private badNotices = new Set<string>();

  private needOf(main: string): number | undefined {
    const st = this.st ?? readSaved();
    const n = st?.need?.[main];
    if (typeof n === "number") return n;
    return st?.on?.[main] === true ? Number(st?.gen?.[main] ?? 0) : undefined;   // saved by a version before `need`
  }

  private async guardOff(chatId: string, s: ChatState): Promise<ChatState> {
    const main = String(s?.group_chat_id ?? this.creds.ownerChatId ?? chatId);
    if (s?.on) {
      if (this.st) {
        const gen = Number(s.generation ?? 0);
        if ((this.st.need ??= {})[main] !== gen) { this.st.need[main] = gen; if (this.device) void this.run(async () => {}); }
      }
      this.heldLogged.delete(main);
      return s;
    }
    const need = this.needOf(main);
    if (need === undefined) return s;
    let ok = false;
    if (this.st && this.device) {
      try { ok = inRun.getStore() ? await this.acceptOff(main, need, s) : await this.run(() => this.acceptOff(main, need, s)); }
      catch { ok = false; }
    }
    if (ok) { this.heldLogged.delete(main); return s; }
    if (!this.heldLogged.has(main)) {
      this.heldLogged.add(main);
      this.log.warn?.("BlueChatBox: the server says encryption was turned off, but there's no signed confirmation from your device; nothing will be sent unencrypted. Turn it off again from an up-to-date BlueChatBox app, or run /bluechatbox accept-off.");
    }
    return { ...s, on: true, held: true };
  }

  /** True once the chat may go back to plain: the owner's notice checks out, or the local command was run. */
  private async acceptOff(main: string, need: number, s: ChatState): Promise<boolean> {
    const done = (how: string) => {
      delete this.st.need?.[main]; (this.st.on ??= {})[main] = false;
      this.log.info?.(`bluechatbox e2e: encryption turned off (${how})`);
      return true;
    };
    const marker = path.join(stateDir(), ACCEPT_OFF);
    if (fs.existsSync(marker)) { try { fs.unlinkSync(marker); } catch {} return done("accepted on this computer"); }
    const n = s?.off_notice;
    if (!n?.msg || Number(n.generation ?? NaN) !== need) return false;
    const key = crypto.createHash("sha256").update(n.msg).digest("base64url");
    if (this.badNotices.has(key)) return false;
    const d = this.device, g = gid(main);
    if (!d.hasGroup(g) || Number(this.st.gen?.[main] ?? 0) !== need) return false;
    if (Number(n.epoch ?? 0) > Number(d.epoch(g))) await this.applyCommits(main);   // a failure here: try again next time
    let ok = false;
    try {
      const got = d.process(g, unb64(n.msg));
      const body = got.kind === "app" && got.plaintext ? JSON.parse(dec.decode(got.plaintext)) : null;
      ok = !!body && body.chat_id === main && Number(body.e2e_off?.generation ?? NaN) === need;
    } catch { ok = false; }
    if (!ok) { this.badNotices.add(key); return false; }
    return done("signed by the owner's device");
  }

  /** In the group: already, or joined from a waiting welcome. */
  private async joinOrCreate(main: string, on: boolean): Promise<boolean> {
    const d = this.device, g = gid(main);
    if (!d.hasGroup(g)) {
      const r: any = await this.e2e("welcomes", { device_id: this.st.device_id });
      for (const w of (Array.isArray(r) ? r : r?.welcomes ?? [])) {
        if (w.group_chat_id !== main) continue;
        try { d.join(unb64(w.welcome)); this.st.joined[main] = w.epoch + 1; }
        catch { /* a welcome to an older version of the group */ }
        try { await this.e2e("ack_welcome", { id: w.id }); } catch {}
      }
    }
    // Not in it: the owner's app creates the group and lets this install in. The plugin never starts a
    // group or decides who is in one (see sync).
    return d.hasGroup(g);
  }

  /** A group we created ourselves that another member's group won over (both started it at once,
   *  right after the owner switched encryption on): drop ours. True if dropped. */
  private dropOwnGroup(main: string): boolean {
    const d = this.device, g = gid(main);
    const freshOwn = this.st.joined[main] === 0 && d.hasGroup(g) && Number(d.epoch(g)) === 0;
    if (!this.st.created?.[main] && !freshOwn) return false;
    if (d.hasGroup(g)) d.deleteGroup(g);
    delete this.st.created?.[main];
    delete this.st.joined[main];
    this.log.info?.("bluechatbox e2e: the owner's app started the encrypted chat at the same time; joining theirs");
    return true;
  }

  /** Commits we missed, in order. False if our own group turned out not to be the real one (it was
   *  dropped; the caller joins from the welcome). */
  private async applyCommits(main: string): Promise<boolean> {
    const d = this.device, g = gid(main);
    for (;;) {
      const r: any = await this.e2e("commits_since", { chat_id: main, from_epoch: Number(d.epoch(g)) });
      const commits: { epoch: number; commit: string }[] = Array.isArray(r) ? r : r?.commits ?? [];
      if (!commits.length) return true;
      for (const c of commits) {
        if (c.epoch !== Number(d.epoch(g))) continue;
        try { d.process(g, unb64(c.commit)); }
        catch (e) { if (this.dropOwnGroup(main)) return false; throw e; }
        delete this.st.created?.[main];  // someone else's commit applied: it's the real group
      }
      if (commits.length < 500) return true;
    }
  }

  // ---- messages ------------------------------------------------------------------------------

  private async encrypt(chatId: string, body: Record<string, unknown>): Promise<{ epoch: number; msg: string }> {
    const s = await this.state(chatId);
    if (!s.on || !s.group_chat_id) throw new Error("This chat isn't encrypted");
    const main = s.group_chat_id;
    return this.run(async () => {
      await this.load();
      if (!(await this.sync(main, true))) throw new Error("This agent hasn't been added to the encrypted chat yet: open the chat in BlueChatBox so your app can add it, then try again.");
      const g = gid(main);
      const epoch = Number(this.device.epoch(g));
      const msg = b64(this.device.encrypt(g, enc.encode(JSON.stringify({ chat_id: chatId, ...body }))));
      return { epoch, msg };
    });
  }

  /** Every message object in a tool result that carries e2e gets its text back. */
  private async decryptResult(r: any, chatHint?: string) {
    const items: { o: any; chat: string }[] = [];
    const walk = (x: any, chat?: string) => {
      if (Array.isArray(x)) { for (const y of x) walk(y, chat); return; }
      if (!x || typeof x !== "object") return;
      const here = typeof x.chat_id === "string" ? x.chat_id : chat;
      if ((x.id || x.message_id) && typeof x.e2e?.msg === "string") { if (here) items.push({ o: x, chat: here }); return; }
      for (const k of Object.keys(x)) walk(x[k], here);
    };
    walk(r, chatHint);
    if (!items.length) return;
    const need: typeof items = [];
    for (const it of items) {
      const p = this.plain.get(keyOf(String(it.o.id ?? it.o.message_id), it.o.e2e.msg));
      if (p) this.show(it.o, p, it.chat); else need.push(it);
    }
    if (!need.length) return;
    need.sort((a, b) => (a.o.seq ?? 0) - (b.o.seq ?? 0));
    const byMain = new Map<string, typeof items>();
    for (const it of need) {
      const s = await this.state(it.chat).catch(() => null);
      if (!s?.group_chat_id) { this.show(it.o, { chat_id: it.chat, text: null, failed: "unreadable", at: Date.now() }, it.chat); continue; }
      byMain.set(s.group_chat_id, [...(byMain.get(s.group_chat_id) ?? []), it]);
    }
    await this.run(async () => {
      await this.load();
      for (const [main, list] of byMain) {
        // A server hiccup isn't a verdict: those messages are tried again on the next read, not saved as unreadable.
        let hiccup = false;
        const inGroup = await this.sync(main, false).catch(() => { hiccup = true; return false; });
        const g = gid(main);
        for (const { o, chat } of list) {
          const id = String(o.id ?? o.message_id), key = keyOf(id, o.e2e.msg);
          const known = this.plain.get(key);      // decrypted while we waited for the lock
          if (known) { this.show(o, known, chat); continue; }
          let p: Plain;
          try {
            if (!inGroup) throw new Error("not in group");
            if (Number(o.e2e.epoch) > Number(this.device.epoch(g))) await this.sync(main, false, true).catch((e) => { hiccup = true; throw e; });
            const got = this.device.process(g, unb64(o.e2e.msg));
            if (got.kind !== "app" || !got.plaintext) throw new Error(got.kind);
            const body = JSON.parse(dec.decode(got.plaintext));
            // The server can't move a message between chats unnoticed.
            if (body.chat_id !== chat) throw new Error("wrong chat");
            // Only files the server tied to this message (e2e_files) count.
            const files: string[] = Array.isArray(o.e2e_files) ? o.e2e_files.map(String) : [];
            let atts = Array.isArray(body.attachments)
              ? (body.attachments as Att[]).filter(a => a && files.includes(String(a.id)) && a.key && a.nonce && a.sha256)
              : [];
            // An encrypted edit carries only the new text: the post keeps its files.
            if (!atts.length) for (const [k, v] of this.plain) if (k.startsWith(`${id}:`) && v.chat_id === chat && v.attachments?.length) { atts = v.attachments; break; }
            const extra: Record<string, unknown> = {};
            for (const k of ["location", "meeting_point", "contact"]) if (body[k] !== undefined) extra[k] = body[k];
            // A poll: the question and options are inside; when it ends comes from the clear poll_e2e. A poll whose
            // option count doesn't match the server's is dropped.
            if (body.poll && Array.isArray(body.poll.options) && (!o.poll_e2e || Number(o.poll_e2e.options) === body.poll.options.length)) {
              extra.poll = { ...body.poll, ...(o.poll_e2e?.multiple !== undefined ? { multiple: !!o.poll_e2e.multiple } : {}), ...(o.poll_e2e?.ends_at ? { ends_at: o.poll_e2e.ends_at } : {}) };
            }
            p = { chat_id: chat, text: String(body.text ?? ""), reply_to: body.reply_to ?? null, ...(body.buttons ? { buttons: body.buttons } : {}),
                  ...(atts.length ? { attachments: atts } : {}), ...(Object.keys(extra).length ? { extra } : {}), at: Date.now(), in: true };
          } catch {
            const joined = this.st.joined[main];
            p = { chat_id: chat, text: null, at: Date.now(), failed: joined === undefined || Number(o.e2e.epoch) < joined ? "before_device" : "unreadable" };
            if (hiccup) { p.failed = "unreadable"; this.show(o, p, chat); continue; }
          }
          this.keep(key, p);
          this.show(o, p, chat);
        }
      }
    });
  }

  private show(o: any, p: Plain, chat: string) {
    // A remembered copy counts only in the chat it was decrypted in: the same row turning up in another chat
    // gets the "can't read this" line, never that chat's text.
    if (p.chat_id !== chat) p = { chat_id: chat, text: null, failed: "unreadable", at: Date.now() };
    o.content = p.text ?? (p.failed === "before_device" ? "🔒 Sent before this agent was added to the encrypted chat" : PLACEHOLDER);
    // Files become the usual tokens (media.ts parses them), with stand-in links that hooks.e2eFile serves.
    for (const a of p.attachments ?? []) {
      const url = linkFor(p.chat_id, a);
      fileLinks.set(url, { chat: p.chat_id, a, mid: String(o.id ?? o.message_id ?? "") });
      const frag = a.width && a.height ? `#w=${a.width}&h=${a.height}` : "";
      const token = a.kind === "image"
        ? `![image](${url}${frag})`
        : `[file:${String(a.name ?? "file").replace(/[\]|]/g, "_")}|${Number(a.size ?? 0)}|${a.mime ?? ""}](${url}${frag})`;
      o.content = o.content ? `${o.content}\n${token}` : token;
    }
    // What the agent acts on comes from inside the encrypted body only: anything the server put beside it is dropped.
    o.reply_to = p.reply_to ?? null; delete o.reply_to_id;
    if (o.payload && typeof o.payload === "object") delete o.payload.reply_to;
    if (p.buttons) o.buttons = p.buttons; else delete o.buttons;
    for (const k of ["location", "meeting_point", "contact", "poll"]) { if (p.extra?.[k] !== undefined) o[k] = p.extra[k]; else delete o[k]; }
    delete o.text;
    o.e2e_plain = p.text !== null;
    this.shown.add(o);
    if (p.text !== null) this.opened.add(o);
    if (p.own) this.ownRows.add(o); else this.ownRows.delete(o);
    if (p.in && !p.own && p.text !== null) this.inRows.add(o); else this.inRows.delete(o);
  }
  private opened = new WeakSet<object>();   // rows whose content was decrypted here
  private ownRows = new WeakSet<object>();  // rows whose text is this agent's own (from its sent copy)
  private inRows = new WeakSet<object>();   // rows decrypted here from someone else's message
  private shown = new WeakSet<object>();    // …or replaced by our own "can't read this" line

  /** An owner action (here: Stop on a task card) that the owner's device sent encrypted in the pair's group.
   *  Returns the action when it is genuine, current and new; otherwise null. Checked: it decrypts as a message
   *  of this pair's group, names this pair, carries the current encryption generation, was made in the last
   *  24 hours, and its id hasn't been carried out before (ids are kept on disk). */
  async openAction(blob: any): Promise<Record<string, any> | null> {
    const owner = this.creds.ownerChatId;
    if (!owner || !this.active || typeof blob?.msg !== "string") return null;
    const s = await this.state(owner).catch(() => null);
    const main = s?.group_chat_id;
    if (!s?.on || !main) return null;
    return this.run(async () => {
      await this.load();
      try {
        if (!(await this.sync(main, false))) return null;
        const g = gid(main);
        if (Number(blob.epoch) > Number(this.device.epoch(g))) await this.sync(main, false, true);
        const got = this.device.process(g, unb64(blob.msg));
        if (got.kind !== "app" || !got.plaintext) return null;
        const body = JSON.parse(dec.decode(got.plaintext));
        const a = body?.action, now = Date.now();
        if (body?.chat_id !== main || !a || typeof a !== "object" || typeof a.kind !== "string") return null;
        if (typeof body.gen !== "number" || body.gen !== Number(s.generation ?? 0)) return null;
        if (typeof body.id !== "string" || !body.id || typeof body.at !== "number") return null;
        if (body.at < now - 86_400_000 || body.at > now + 600_000) return null;
        const seen = (this.st.acts ??= {});
        for (const [k, v] of Object.entries(seen)) if (now - Number(v) > 172_800_000) delete seen[k];
        if (seen[body.id]) return null;
        seen[body.id] = now;
        return a as Record<string, any>;
      } catch { return null; }
    });
  }

  /** Whether the chat is encrypted as far as this computer knows (a fresh answer when the server gives one;
   *  the server saying "off" without the owner's signed notice still counts as encrypted). */
  async pairOn(fresh = false): Promise<boolean> {
    const owner = this.creds.ownerChatId;
    if (!owner) return false;
    try { return !!(await this.state(owner, fresh)).on; }
    catch { return (this.knownOn.get(owner) ?? this.st?.on?.[owner] ?? savedOn(owner)) === true; }
  }
  /** Whether this row's content was decrypted from the group. */
  wasOpened(m: any): boolean { return !!m && typeof m === "object" && this.opened.has(m); }
  /** Whether a message may be acted on. In an encrypted chat only a message decrypted here from someone
   *  else's message counts (or our own "can't read this" line in its place): a plain row there, or the
   *  agent's own message handed back as the owner's, is the server's word, not the owner's. */
  async inboundOk(m: any): Promise<boolean> {
    if (!m || typeof m !== "object" || !this.creds.ownerChatId) return true;
    if (this.ownRows.has(m)) return false;
    if (this.opened.has(m)) return this.inRows.has(m);
    if (this.shown.has(m)) return true;
    if (!(await this.pairOn())) return true;       // not encrypted
    return !(await this.pairOn(true));             // encrypted a moment ago: ask again, the owner may just have turned it off
  }

  private async sendEncrypted(c: BcbClient, args: any, signal?: AbortSignal) {
    const body: Record<string, unknown> = { text: String(args.content ?? ""), reply_to: args.reply_to ?? null };
    if (args.buttons?.length) body.buttons = args.buttons;
    if (args.task) body.task = args.task;
    const e = await this.encrypt(args.chat_id, body);
    const out: any = { chat_id: args.chat_id, e2e: { ...e, ...(args.buttons?.length ? { buttons_meta: { count: args.buttons.length } } : {}) } };
    for (const k of ["reply_to", "agent_name", "streaming"]) if (args[k] !== undefined) out[k] = args[k];
    const r = await c.callRaw("send_message", out, signal);
    const id = r?.message?.id ?? r?.message_id ?? r?.id;
    if (id) {
      this.sentChat.set(String(id), args.chat_id);
      await this.run(async () => { this.keep(keyOf(String(id), e.msg), { chat_id: args.chat_id, text: String(args.content ?? ""), reply_to: args.reply_to ?? null, at: Date.now(), own: true }); });
    }
    return r;
  }

  private async editEncrypted(c: BcbClient, chatId: string, args: any, signal?: AbortSignal) {
    const body: Record<string, unknown> = { text: String(args.content ?? "") };
    if (args.task) body.task = args.task;
    const e = await this.encrypt(chatId, body);
    const out: any = { message_id: args.message_id, e2e: e };
    for (const k of ["streaming", "streaming_done"]) if (args[k] !== undefined) out[k] = args[k];
    const r = await c.callRaw("edit_message", out, signal);
    await this.run(async () => {
      let attachments: Att[] | undefined;
      for (const [k, v] of this.plain) if (k.startsWith(`${args.message_id}:`) && v.attachments?.length) { attachments = v.attachments; break; }
      this.keep(keyOf(String(args.message_id), e.msg), { chat_id: chatId, text: String(args.content ?? ""), ...(attachments ? { attachments } : {}), at: Date.now(), own: true });
    });
    return r;
  }

  /** The decrypted bytes behind a stand-in file link; null for any other link. */
  async fileFor(url: string, maxBytes: number, signal?: AbortSignal): Promise<{ bytes: Buffer; mime?: string; name?: string } | null> {
    const hit = fileLinks.get(url.split("#")[0]);
    if (!hit) return null;
    const { chat, a, mid } = hit;
    if ((a.size ?? 0) > maxBytes) throw Object.assign(new Error("too large"), { tooLarge: true });
    // A view-once photo can only be opened once, through its message (file_url refuses it).
    const r: any = a.view_once && mid
      ? await this.e2e("open_view_once", { message_id: mid })
      : await this.e2e("file_url", { chat_id: chat, file_id: a.id });
    // the file plus its 16-byte tag, never more; the storage link is used as given (no redirects)
    const { bytes: enc } = await guardedGet(String(r?.url ?? r), maxBytes + 16, { signal, redirects: 0, failed: (st) => `download ${st}` });
    if (crypto.createHash("sha256").update(enc).digest("base64") !== a.sha256.replace(/\s+/g, "")) throw new Error("checksum mismatch");
    const d = crypto.createDecipheriv("aes-256-gcm", Buffer.from(a.key, "base64"), Buffer.from(a.nonce, "base64"));
    d.setAuthTag(enc.subarray(enc.length - 16));
    const bytes = Buffer.concat([d.update(enc.subarray(0, enc.length - 16)), d.final()]);
    return { bytes, mime: a.mime, name: a.name };
  }

  /** send_file to an encrypted chat: encrypt the file here, upload it, then send the message that carries its key. */
  private async sendFileEncrypted(c: BcbClient, args: any, signal?: AbortSignal) {
    let bytes: Buffer, name = String(args.filename ?? ""), mime = String(args.mime_type ?? "");
    if (args.data_base64) {
      bytes = Buffer.from(String(args.data_base64).replace(/^data:[^,]*,/, ""), "base64");
    } else {
      const u = new URL(String(args.url));
      if (u.protocol !== "https:") throw new Error("Only https links can be sent");
      const got = await guardedGet(u.toString(), MAX_FILE - 16, { signal, redirects: 3, failed: (st) => `Couldn't download the file (${st})` });
      bytes = got.bytes;
      if (!mime) mime = got.mime;
      if (!name) name = decodeURIComponent(u.pathname.split("/").pop() ?? "") || "file";
    }
    if (!bytes.length) throw new Error("The file is empty");
    if (bytes.length > MAX_FILE - 16) throw new Error(`File is ${(bytes.length / 1048576).toFixed(1)} MB; encrypted chats take up to 20 MB per file`);
    mime = sniff(bytes) ?? (mime || "application/octet-stream");
    const key = crypto.randomBytes(32), nonce = crypto.randomBytes(12);
    const ci = crypto.createCipheriv("aes-256-gcm", key, nonce);
    const sealed = Buffer.concat([ci.update(bytes), ci.final(), ci.getAuthTag()]);
    const up: any = await this.e2e("upload_file", { chat_id: args.chat_id, data_base64: sealed.toString("base64") });
    const id = String(up?.file_id ?? "");
    if (!id) throw new Error("Upload failed");
    const kind = kindOf(mime);
    const att: Att = { id, kind, name: name || (kind === "image" ? "image" : "file"), mime, size: bytes.length,
      key: key.toString("base64"), nonce: nonce.toString("base64"), sha256: crypto.createHash("sha256").update(sealed).digest("base64"),
      ...(kind === "image" ? imageSize(bytes) : {}) };
    const text = String(args.caption ?? "");
    const e = await this.encrypt(args.chat_id, { text, reply_to: null, attachments: [att] });
    const r = await c.callRaw("send_message", { chat_id: args.chat_id, e2e: { ...e, files: [id] }, ...(args.agent_name ? { agent_name: args.agent_name } : {}) }, signal);
    const mid = r?.message?.id ?? r?.message_id ?? r?.id;
    if (mid) await this.run(async () => { this.keep(keyOf(String(mid), e.msg), { chat_id: args.chat_id, text, attachments: [att], at: Date.now(), own: true }); });
    return r;
  }

  /** For anything we're about to send: whether the chat is encrypted. A fresh answer if the server gives
   *  one, else the last one we had confirmed; with neither, nothing is sent (never plain on a guess). */
  private async onForSend(chatId: string): Promise<boolean> {
    // Always a fresh answer: a cached "off" from a few seconds ago must not let anything go out plain
    // right after the owner switches encryption on.
    try { const s = await this.state(chatId, true); if (s.held) throw new HeldError(); return !!s.on; }
    catch (e: any) {
      if (e instanceof HeldError) throw e;
      // An old "on" leads to the encrypted path, which needs the server too, so it fails rather than going
      // out plain. An old "off" is never taken as leave to send plain.
      if ((this.knownOn.get(chatId) ?? this.st?.on?.[chatId]) === true) return true;
      throw new Error(`Couldn't check whether this chat is end-to-end encrypted, so nothing was sent. Try again in a moment. (${e?.message ?? e})`);
    }
  }

  /** Drop every remembered on/off (called on each switch event), so the next send asks the server. */
  forget() { this.states.clear(); }

  /** Message rows of the encrypted chat with the owner, as returned to the plugin: only rows decrypted here (or
   *  our own "can't read this" line in their place) keep their content. In history (read_messages) any other
   *  row is left out, and so is a row that names another chat than the one asked for. In the live feed
   *  (wait_for_messages) it stays, so the reader moves past it, but emptied of everything the server wrote. */
  private async sealRows(tool: string, r: any, asked?: string): Promise<void> {
    const rows: any[] | undefined = Array.isArray(r?.messages) ? r.messages : Array.isArray(r) ? r : undefined;
    const owner = this.creds.ownerChatId;
    if (!rows?.length || !owner) return;
    const history = tool === "read_messages";
    let on: boolean | undefined;
    const keep: any[] = [];
    for (const m of rows) {
      if (!m || typeof m !== "object") { keep.push(m); continue; }
      const chat = typeof m.chat_id === "string" ? m.chat_id : asked;
      if (history && asked && typeof m.chat_id === "string" && m.chat_id !== asked) continue;
      if (chat !== owner || this.shown.has(m)) { keep.push(m); continue; }
      on ??= await this.pairOn();
      if (!on) { keep.push(m); continue; }
      if (history) continue;
      for (const k of Object.keys(m)) if (!["id", "message_id", "chat_id", "seq", "created_at", "sender", "user_id", "sender_id", "is_mine", "from_self", "is_ai"].includes(k)) delete m[k];
      m.content = "";
      keep.push(m);
    }
    if (Array.isArray(r?.messages)) r.messages = keep; else if (Array.isArray(r)) r.splice(0, r.length, ...keep);
  }

  private static refused(e: any) { return /end-to-end encrypted/i.test(String(e?.message ?? e)); }

  /** Every MCP tool call goes through here while encryption handling is active. */
  /** Before encryption is ready: anything sent to a chat that's encrypted (by the server's answer, or by
   *  the last answer saved here when the server can't say) is refused instead of going out plain. */
  private async notReady(c: BcbClient, tool: string, args: any, signal?: AbortSignal): Promise<any> {
    if (!SENDS.has(tool) || !this.creds.ownerChatId) {
      const r = await c.callRaw(tool, args, signal);
      if (tool === "read_messages" || tool === "wait_for_messages") await this.sealRows(tool, r, args?.chat_id);
      return r;
    }
    const chat = String(args?.chat_id ?? this.creds.ownerChatId);   // edits follow the owner's switch
    let on: boolean;
    try { const s = await this.state(chat, true); if (s.held) throw new HeldError(); on = !!s.on; }
    catch (e: any) {
      if (e instanceof HeldError) throw e;
      if ((this.knownOn.get(chat) ?? this.st?.on?.[chat] ?? savedOn(chat)) !== true)
        throw new Error(`Couldn't check whether this chat is end-to-end encrypted, so nothing was sent. Try again in a moment. (${e?.message ?? e})`);
      on = true;
    }
    if (on) throw new Error("This chat is end-to-end encrypted, but encryption isn't ready on this computer yet, so nothing was sent. Try again in a minute.");
    return c.callRaw(tool, args, signal);
  }

  async call(c: BcbClient, tool: string, args: any, signal?: AbortSignal): Promise<any> {
    if (!this.active) return this.notReady(c, tool, args, signal);
    if (tool === "send_message" && args?.chat_id && !args.e2e) {
      if (await this.onForSend(args.chat_id)) return this.sendEncrypted(c, args, signal);
      try { const r = await c.callRaw(tool, args, signal); this.noteChat(String(r?.message?.id ?? r?.message_id ?? r?.id ?? ""), args.chat_id); return r; }
      catch (e) {
        if (!E2e.refused(e)) throw e;               // switched on in the last 30 s
        this.states.delete(args.chat_id);
        return this.sendEncrypted(c, args, signal);
      }
    }
    if (tool === "send_file" && args?.chat_id) {
      if (await this.onForSend(args.chat_id)) return this.sendFileEncrypted(c, args, signal);
      try { return await c.callRaw(tool, args, signal); }
      catch (e) {
        if (!E2e.refused(e)) throw e;
        this.states.delete(args.chat_id);
        return this.sendFileEncrypted(c, args, signal);
      }
    }
    if (tool === "edit_message" && args?.message_id && !args.e2e) {
      // Our own encrypted messages, including ones sent before a restart (found in the saved copies).
      let chat = this.sentChat.get(String(args.message_id));
      if (!chat) for (const [k, v] of this.plain) if (k.startsWith(`${args.message_id}:`)) { chat = v.chat_id; break; }
      if (!chat) {
        // Which chat isn't known (a message from before a restart): the owner's switch covers the chat with
        // the agent, so its answer decides; while it's on, the edit is refused rather than sent plain.
        if (this.creds.ownerChatId && await this.onForSend(this.creds.ownerChatId)) throw new Error("Couldn't tell which chat this message is in while end-to-end encryption is on, so the edit wasn't sent.");
        return c.callRaw(tool, args, signal);
      }
      if (await this.onForSend(chat)) return this.editEncrypted(c, chat, args, signal);
      return c.callRaw(tool, args, signal);
    }
    if (tool === "read_messages" || tool === "wait_for_messages") {
      const r = await c.callRaw(tool, args, signal);
      try { await this.decryptResult(r, args?.chat_id); }
      catch (e: any) { this.log.warn?.(`bluechatbox e2e: couldn't decrypt: ${e?.message ?? e}`); }
      finally { await this.sealRows(tool, r, args?.chat_id); }   // also when decrypting failed
      return r;
    }
    return c.callRaw(tool, args, signal);
  }
}
