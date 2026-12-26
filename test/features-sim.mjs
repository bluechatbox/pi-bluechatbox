// Offline test of src/index.ts (0.3.0 features) with stand-ins for Pi, its SDK and BlueChatBox.
// Run: node --experimental-transform-types --no-warnings --import ./test/ts-resolve.mjs test/features-sim.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-pi-sim-"));
process.env.PI_CODING_AGENT_DIR = dir;
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const fakeSdk = path.join(dir, "fake-sdk.mjs");
// The SDK stand-in: a "Pi conversation" runs the script the test sets for each prompt.
fs.writeFileSync(fakeSdk, `
export const sessions = (globalThis.piSessions ??= []);
export function getAgentDir() { return ${JSON.stringify(dir)}; }
export const SessionManager = { continueRecent: (cwd, d) => ({ cwd, d }) };
export class DefaultResourceLoader { constructor(o) { this.o = o; } async reload() {} }
export async function createAgentSession(opts) {
  const handlers = {}, tools = {}, listeners = [];
  const rpi = { on: (ev, fn) => { (handlers[ev] ??= []).push(fn); }, registerTool: (t) => { tools[t.name] = t; }, registerCommand() {} };
  for (const f of opts.resourceLoader.o.extensionFactories) f(rpi);
  const emit = (e) => { for (const l of listeners) l(e); };
  const session = {
    opts, tools, prompts: [], aborted: 0, disposed: false,
    subscribe(fn) { listeners.push(fn); return () => {}; },
    async bindExtensions() {}, async abort() { this.aborted++; this.stop?.(); }, dispose() { this.disposed = true; },
    async prompt(text, o) {
      this.prompts.push({ text, o });
      const step = globalThis.script?.shift?.() ?? { reply: "ok" };
      if (step.tool) {
        emit({ type: "tool_execution_start", toolName: step.tool.name });
        let blocked;
        for (const h of handlers.tool_call ?? []) { const r = await h({ toolName: step.tool.name, input: step.tool.input, toolCallId: "t1" }); if (r?.block) { blocked = r; break; } }
        this.lastBlock = blocked;
        if (!blocked && tools[step.tool.name]) this.lastTool = await tools[step.tool.name].execute("t1", step.tool.input);
        if (!blocked && !tools[step.tool.name]) this.ran = (this.ran ?? []).concat(step.tool.name);
      }
      if (step.wait) await new Promise(r => { this.stop = r; setTimeout(r, step.wait); });
      const reply = step.reply ?? (this.lastBlock ? "blocked: " + this.lastBlock.reason : "done");
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply } });
      emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: this.aborted ? "aborted" : "stop" } });
    },
  };
  sessions.push(session);
  return { session };
}`);
register("data:text/javascript," + encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    if (spec === "@earendil-works/pi-coding-agent") return { url: ${JSON.stringify("file://" + fakeSdk)}, shortCircuit: true };
    if (spec === "typebox") return next(${JSON.stringify(path.join(os.homedir(), ".nvm/versions/node/v24.22.3/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs"))}, ctx);
    return next(spec, ctx);
  }`), import.meta.url);

const sdk = { get sessions() { return globalThis.piSessions ?? []; } };
const { default: bluechatbox } = await import(path.join(root, "src/index.ts"));
const gr = await import(path.join(root, "src/groups.ts"));
const sc = await import(path.join(root, "src/sidechats.ts"));
const jb = await import(path.join(root, "src/jobs.ts"));

let pass = 0, fail = 0;
const ok = (c, label) => { if (c) { pass++; console.log("ok:", label); } else { fail++; console.log("FAIL:", label); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const OWNER = "owner-1", MAIN = "chat-main", SIDE = "chat-side", G = "group-1", BOB = "bob-1";

const calls = [];
let seq = 0, readRows = [], ask = { decision: "pending", request_id: "R1" };
const client = { async call(tool, args) {
  calls.push({ tool, args });
  if (["send_message", "send_file", "create_poll"].includes(tool)) return { message: { id: `m${++seq}` } };
  if (tool === "read_messages") return { messages: readRows };
  if (tool === "ask_owner") return { ...ask };
  if (tool === "new_chat") return { chat_id: "chat-new" };
  return {};
} };
const named = (t) => calls.filter(c => c.tool === t).map(c => c.args);

const handlers = {}, sent = [];
const pi = { on: (ev, fn) => { handlers[ev] = fn; }, registerTool() {}, registerCommand() {}, sendUserMessage: (c, o) => sent.push({ c, o }) };
bluechatbox(pi);
const T = bluechatbox._test;
const baseCreds = { ownerChatId: MAIN, ownerUserId: OWNER, ownerName: "Ann", agentName: "Pi", refreshToken: "r", baseUrl: "x" };
T.client = client; T.creds = { ...baseCreds };
T.ctx = { cwd: dir, ui: { setStatus() {}, notify() {} }, isIdle: () => true, abort() { T.aborted = true; }, model: undefined };
T.tasksOn = false;
gr.setup({ userId: "agent-1", username: "pibot", name: "Pi" });
sc.side.mainChatId = MAIN;
const sig = new AbortController().signal;
const msg = (o) => T.onMessage({ seq: 1, sender: { user_id: OWNER, name: "Ann" }, ...o }, sig);

// -- the window: streaming ---------------------------------------------------------------------------
await msg({ id: "a1", chat_id: MAIN, content: "hello there" });
ok(sent.at(-1)?.c === "[BlueChatBox] hello there", "a main-chat message goes into the Pi window");
await handlers.message_end({ message: { role: "user", content: "[BlueChatBox] hello there" } });
await handlers.message_update({ assistantMessageEvent: { type: "text_delta", delta: "Hi! " } });
await sleep(1300);
await handlers.message_update({ assistantMessageEvent: { type: "text_delta", delta: "How can I help today?" } });
await sleep(50);
ok(named("send_message").some(a => a.streaming === true && a.chat_id === MAIN), "the reply streams into one message");
await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "Hi! How can I help today?" }], stopReason: "stop" } });
await handlers.agent_settled({ aborted: false });
await sleep(50);
ok(named("edit_message").at(-1)?.streaming_done === true && named("edit_message").at(-1).content === "Hi! How can I help today?", "…and ends with the whole text");
ok(!Object.keys(JSON.parse(fs.readFileSync(path.join(dir, "bluechatbox", "credentials.json"), "utf8")).inflight ?? {}).length, "a finished turn isn't kept for recovery");

// thinking aloud before a tool call is taken back
calls.length = 0;
await msg({ id: "a2", chat_id: MAIN, content: "list the files" });
await handlers.message_end({ message: { role: "user", content: "[BlueChatBox] list the files" } });
await handlers.message_update({ assistantMessageEvent: { type: "text_delta", delta: "Let me look at the files in this folder first." } });
await sleep(1300);
await handlers.message_update({ assistantMessageEvent: { type: "text_delta", delta: " One moment." } });
await sleep(50);
await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "Let me look… One moment." }, { type: "toolCall" }], stopReason: "toolUse" } });
await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "a.txt and b.txt" }], stopReason: "stop" } });
await handlers.agent_settled({ aborted: false });
await sleep(50);
ok(named("delete_message").length === 1 && named("send_message").at(-1).content === "a.txt and b.txt", "text that came with a tool call is taken back; the answer is sent");

// buttons
calls.length = 0;
await T.toolRequest("choices", { choices: ["Tea", "Coffee"] }, { chat: MAIN });
await msg({ id: "a3", chat_id: MAIN, content: "ask me" });
await handlers.message_end({ message: { role: "user", content: "[BlueChatBox] ask me" } });
await handlers.message_update({ assistantMessageEvent: { type: "text_delta", delta: "Tea or coffee?" } });
await sleep(1300);
await handlers.message_update({ assistantMessageEvent: { type: "text_delta", delta: "" } });
await handlers.message_end({ message: { role: "assistant", content: [{ type: "text", text: "Tea or coffee?" }], stopReason: "stop" } });
await handlers.agent_settled({ aborted: false });
await sleep(50);
const bt = named("send_message");
ok(bt.length === 1 && bt[0].buttons?.map(b => b.label).join() === "Tea,Coffee" && !bt[0].streaming, "a reply with buttons is sent whole, with them");

// reactions
readRows = [{ id: "m1", content: "Here's the plan", is_ai: true }];
await T.noteReaction({ chat_id: MAIN, message_id: "m1", emoji: "👍", action: "added", user: { user_id: OWNER } });
await msg({ id: "a4", chat_id: MAIN, content: "thanks" });
ok(sent.at(-1).c.startsWith("[BlueChatBox] [BlueChatBox: your owner reacted 👍 to your message \"Here's the plan\".]"), "the owner's reaction comes with their next message");
await handlers.agent_settled({ aborted: false });

// -- side chats ---------------------------------------------------------------------------------------
sc.side.on = true; sc.side.chats.set(SIDE, { chat_id: SIDE, is_main: false, title: "" });
calls.length = 0;
globalThis.script = [{ reply: "Lisbon in April is lovely." }];
await msg({ id: "s1", chat_id: SIDE, content: "plan a trip to Lisbon" });
await T.rooms.get(SIDE).chain;
const s1 = sdk.sessions.at(-1);
ok(s1 && s1.prompts[0].text.includes("plan a trip to Lisbon") && s1.prompts[0].text.includes("bluechatbox_set_title") && s1.prompts[0].o.expandPromptTemplates === false,
  "a side chat is its own Pi conversation, with a title hint");
ok(s1.opts.resourceLoader.o.noExtensions === true && s1.opts.resourceLoader.o.appendSystemPrompt[0].includes("side chat"), "…without other extensions, told where it is");
ok(named("send_message").some(a => a.chat_id === SIDE && a.content === "Lisbon in April is lovely."), "the side chat's answer goes to that chat");
ok(named("set_chat_title").some(a => a.chat_id === SIDE && a.title === "Plan a trip to Lisbon"), "…and it's titled from the opening words");
ok(s1.tools.bluechatbox_set_title, "its conversation has the BlueChatBox tools");
const r = await s1.tools.bluechatbox_set_title.execute("x", { title: "Lisbon trip" });
ok(named("set_chat_title").at(-1).chat_id === SIDE && /Lisbon trip/.test(r.content[0].text), "…acting for that chat");
calls.length = 0;
await msg({ id: "s2", chat_id: SIDE, content: "/new" });
ok(s1.disposed && !T.rooms.has(SIDE) && named("send_message").at(-1).content === "Starting fresh in this chat.", "/new in a side chat starts its conversation fresh");

// -- groups ----------------------------------------------------------------------------------------------
const gmsg = (o, who = BOB, name = "Bob") => T.onMessage({ chat_id: G, chat_kind: "group", seq: 1, sender: { user_id: who, name, username: name.toLowerCase() }, ...o }, sig);
calls.length = 0;
await gmsg({ id: "g1", content: "lunch anyone?" });
ok(!T.rooms.has(G), "a group message not for the agent isn't answered");
globalThis.script = [{ tool: { name: "bash", input: { command: "ls" } }, reply: undefined }];
await gmsg({ id: "g2", content: "@pibot what's in your folder?" });
await sleep(50);
const gs = sdk.sessions.at(-1);
ok(gs.prompts[0].text.includes("lunch anyone?") && gs.prompts[0].text.includes("[Bob (@bob) in the group]: @pibot what's in your folder?"), "an addressed message gets the background and who's asking");
ok(gs.opts.resourceLoader.o.appendSystemPrompt[0].includes("group chat"), "the group's conversation has the group rules");
const a = named("ask_owner")[0];
ok(a && a.requester_id === BOB && a.chat_id === G && a.tool === "bash" && /ls/.test(a.summary), "a tool for someone else asks the owner first (a card)");
ok(named("send_message").some(x => x.chat_id === G && /asked my owner/.test(x.content) && x.reply_to === "g2"), "…and the group is told, quoting the question");
await T.onChatEvent({ type: "action.decided", request_id: "R1", decision: "allowed" });
await T.rooms.get(G).chain;
ok(gs.ran?.includes("bash") && !gs.lastBlock, "on the owner's OK the tool runs");
ask = { decision: "declined" };
globalThis.script = [{ tool: { name: "write", input: { path: "x.txt" } }, reply: undefined }];
await gmsg({ id: "g3", content: "@pibot write x.txt" });
await T.rooms.get(G).chain;
ok(gs.lastBlock?.block && /didn't allow/.test(gs.lastBlock.reason), "a declined tool is blocked");
globalThis.script = [{ tool: { name: "bluechatbox_read", input: {} }, reply: undefined }];
await gmsg({ id: "g4", content: "@pibot read the chat" });
await T.rooms.get(G).chain;
ok(gs.lastBlock?.block && /Only your owner/.test(gs.lastBlock.reason), "the owner's BlueChatBox tools are refused for others");
calls.length = 0;
globalThis.script = [{ tool: { name: "bash", input: { command: "echo hi" } }, reply: "hi" }];
await gmsg({ id: "g5", content: "Pi, run echo hi" }, OWNER, "Ann");
await T.rooms.get(G).chain;
ok(gs.ran?.filter(x => x === "bash").length === 2 && !named("ask_owner").length, "the owner's own request runs without a card");
ok(named("send_message").at(-1).reply_to === "g5", "answers in the group quote the message");
await gmsg({ id: "g6", content: "@pibot hi", sender: { user_id: "bot-2", name: "Otto", is_agent: true } }, "bot-2", "Otto");
ok(sdk.sessions.at(-1).prompts.length === gs.prompts.length, "another agent's message is background only");

// -- scheduled jobs --------------------------------------------------------------------------------------
calls.length = 0;
const jr = await T.toolRequest("schedule", { title: "Water", prompt: "remind me to drink water", every_minutes: 60 }, { chat: MAIN });
ok(/Scheduled "Water"/.test(jr) && named("report_scheduled_jobs").at(-1)?.jobs?.[0]?.title === "Water", "a scheduled job shows in the app's list");
const jid = jb.jobs()[0].id;
await T.onChatEvent({ type: "job.pause", job_id: jid });
ok(jb.jobs()[0].paused && named("report_scheduled_jobs").at(-1).jobs[0].paused === true, "Pause in the app pauses it");
await T.onChatEvent({ type: "job.resume", job_id: jid });
const side2 = "chat-side2"; sc.side.chats.set(side2, { chat_id: side2, is_main: false, title: "Plants" });
jb.addJob("Plants", "check the plants", side2, { every_minutes: 5 });
const j2 = jb.jobs().find(j => j.chatId === side2); j2.nextRun = Date.now() - 1000; jb.saveJobs();
globalThis.script = [{ reply: "Plants look fine." }];
T.runDueJobs();
await sleep(20); await T.rooms.get(side2).chain;
ok(sdk.sessions.at(-1).prompts[0].text.includes("[Scheduled job \"Plants\"") && named("send_message").some(x => x.chat_id === side2 && x.content === "Plants look fine."),
  "a due job runs in its side chat and answers there");
await T.onChatEvent({ type: "job.delete", job_id: jid });
ok(!jb.findJob(jid), "Delete in the app deletes it");

// -- Stop on a room's task card ---------------------------------------------------------------------------
T.tasksOn = true;
globalThis.script = [{ wait: 25000, reply: "late" }];
await msg({ id: "s3", chat_id: side2, content: "do a long thing" });
await sleep(20500);
const card = named("send_message").find(x => x.task && x.chat_id === side2);
ok(card && card.task.status === "running", "a long side-chat turn gets a task card");
const sess = sdk.sessions.at(-1);
await T.onChatEvent({ type: "task.stop", message_id: `m${seq}` });
await T.rooms.get(side2).chain;
ok(sess.aborted >= 1 && named("edit_message").some(x => x.task?.status === "stopped"), "Stop on the card stops that conversation's turn");

// -- crash recovery --------------------------------------------------------------------------------------
calls.length = 0;
const credFile = path.join(dir, "bluechatbox", "credentials.json");
T.creds = { ...baseCreds, openStreams: { "half-1": MAIN }, openCards: { "card-1": { id: "t1", title: "Old", started: 0 } },
  inflight: { "lost-1": { chat: MAIN, tries: 1, at: 0 }, "lost-2": { chat: MAIN, tries: 2, at: 0 }, "lost-g": { chat: G, tries: 1, at: 0 } } };
readRows = [{ id: "lost-1", from_owner: true, is_ai: false, content: "the long question", author: "Ann" },
  { id: "lost-g", author_user_id: BOB, author: "Bob", is_ai: false, from_owner: false, content: "and 5+5?" }];
sent.length = 0;
globalThis.script = [{ reply: "10" }];
ask = { decision: "allowed" };
await T.recover(sig);
await T.rooms.get(G).chain;
ok(named("delete_message")[0]?.message_id === "half-1" && named("edit_message").some(x => x.message_id === "card-1" && x.task.status === "stopped"), "a cut-off stream is removed and its card marked Stopped");
ok(sent.at(-1)?.c === "[BlueChatBox] the long question", "an unfinished main-chat message is answered again in the window");
ok(named("send_message").some(x => /couldn't answer that message/.test(x.content) && x.reply_to === "lost-2"), "one tried twice is skipped with a note");
ok(gs.prompts.at(-1).text.includes("[Bob in the group]: and 5+5?"), "an unfinished group message is answered again, as its sender");

// one message's files together
{ const pics = "look " + Array.from({ length: 25 }, (_, i) => `![](https://example.com/${i}.png)`).join(" ");
  const n0 = named("send_message").length; await msg({ id: "many-1", chat_id: MAIN, content: pics });
  const said = named("send_message").slice(n0).filter(x => /couldn't open/.test(x.content));
  ok(said.length === 1 && said[0].content.split("could not be downloaded").length === 21 && /5 more files/.test(said[0].content), "25 files in one message: the first 20 are tried, and the person is told about the rest"); }

// the list behind "/"
{ pi.getCommands = () => [{ name: "bluechatbox", source: "extension" }, { name: "fix", source: "prompt" }, { name: "skill:pdf-tools", description: "Work with PDFs", source: "skill", sourceInfo: { path: "/s/pdf-tools/SKILL.md" } }];
  const n0 = named("report_commands").length;
  T.reporter.features({ features: {} }); await T.reportCommands();
  ok(named("report_commands").length === n0, "BlueChatBox doesn't take command lists yet: nothing is sent");
  T.reporter.features({ features: { command_list: true } }); T.reporter.waitUntil = 0;
  await T.reportCommands(); await T.reportCommands();
  const r = named("report_commands").slice(n0);
  ok(r.length === 1 && r[0].commands.map(c => c.name).join() === "stop,compact,pdf-tools" && r[0].commands[2].group === "skill", "what works from here is reported once: two commands, then the skills");
  await msg({ id: "sk1", chat_id: MAIN, content: "/pdf-tools join a.pdf and b.pdf" });
  ok(/Use your "pdf-tools" skill/.test(sent.at(-1).c) && sent.at(-1).c.includes("/s/pdf-tools/SKILL.md") && sent.at(-1).c.endsWith("join a.pdf and b.pdf"), "a skill picked from the list reaches Pi as a request to use it");
  await msg({ id: "sk2", chat_id: MAIN, content: "/unknown thing" });
  ok(sent.at(-1).c.endsWith("/unknown thing"), "other words with a slash stay as they are");
  let compacted = 0; const idle = T.ctx; const s0 = sent.length;
  T.ctx = { ...idle, isIdle: () => true, compact: o => { compacted++; o.onComplete({}); } };
  await msg({ id: "sk3", chat_id: MAIN, content: "/compact" }); await sleep(50);
  ok(compacted === 1 && sent.length === s0 && /shorter now/.test(named("send_message").at(-1).content), "/compact shortens the conversation and says so"); }

// cards
const { cardText } = await import(path.join(root, "src/media.ts"));
ok(cardText({ location: { lat: 37.7956, lng: -122.3935, name: "Ferry Building" }, meeting_point: true }).startsWith("[Meeting point: 37.795600"), "a meeting point reaches the agent as one");

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
