// Offline test: the owner removes the agent in BlueChatBox while Pi is connected (or BlueChatBox only hiccups).
// Run: node --experimental-transform-types --no-warnings --import ./test/ts-resolve.mjs test/removed-sim.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { register } from "node:module";
import { EARLY, firstLook, jwt, listen, st } from "./standin.mjs";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-pi-removed-")); process.env.PI_CODING_AGENT_DIR = dir;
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

const base = await listen();
const realFetch = globalThis.fetch; globalThis.fetch = (u, o) => realFetch(String(u).replace("https://bluechatbox.com", base), o);
const cl = await import(path.join(root, "src/client.ts"));
cl.removedTiming.gap = 50;
const ext = (await import(path.join(root, "src/index.ts"))).default;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0; const ok = (c, w) => { c ? pass++ : fail++; console.log((c ? "ok: " : "FAIL: ") + w); };
const file = path.join(dir, "bluechatbox", "credentials.json"), have = () => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8"));
const put = (o = {}) => cl.saveCreds({ baseUrl: base, agentName: "FOX", refreshToken: "r", accessToken: jwt(o.sub ?? "old-agent"), accessExpiresAt: Date.now() + 3600_000, ownerChatId: "chat", ownerUserId: "o", ownerName: "Koala", cursors: { chat: 1 }, ...o });
const on = {}, notes = []; let bar, cmd, answers = [];
const pi = new Proxy({ on: (e, f) => { (on[e] ??= []).push(f); }, registerCommand: (n, o) => { cmd = o; }, registerTool() {}, getCommands: () => [] }, { get: (t, k) => t[k] ?? (() => {}) });
const ui = { notify: t => notes.push(t), setStatus: (_k, t) => { bar = t; }, setWidget() {}, input: async () => answers.shift() ?? "", confirm: async () => true };
const ctx = { ui, cwd: dir, isIdle: () => true, hasUI: true };
ext(pi);
const start = async () => { for (const f of on.session_start) await f({}, ctx); await sleep(250); };
const stop = async () => { for (const f of on.session_shutdown) await f({ reason: "quit" }); await sleep(100); };

put(); await start(); ok(bar === "BlueChatBox ●", "connected");
st.mode = "refused"; st.status = "old"; await sleep(2600);
ok(have()?.agentName === "FOX" && bar === "BlueChatBox: reconnecting…", "refused, and BlueChatBox can't say more: it keeps trying and keeps the sign-in");
st.status = "busy"; await sleep(2500); ok(!!have(), "BlueChatBox isn't sure: the sign-in stays");
st.status = "once"; await sleep(1500); st.status = "once"; await sleep(4500); ok(!!have(), "one \"removed\" that isn't confirmed: the sign-in stays");
st.status = "removed"; st.mode = "down"; await sleep(4500); ok(!!have(), "BlueChatBox is down: the sign-in stays");
await stop();
st.mode = "ok"; st.status = "old"; await start(); await sleep(300); ok(bar === "BlueChatBox ●", "back: connected again with the same sign-in");
st.mode = "refused"; st.status = "removed"; notes.length = 0; await sleep(2500);
ok(!have() && bar === undefined, "really removed: the old sign-in is forgotten and the status line is gone");
ok(notes.some(n => /"FOX" was removed in BlueChatBox\. Run \/bluechatbox to connect again/.test(n)), "...and Pi says so");
const n0 = st.calls.length; await sleep(1500); ok(st.calls.length === n0, "...and stops asking BlueChatBox");
st.greetings = { while_running: "你好！我是 FOX，已连接到 BlueChatBox。" }; answers = ["FOX 2", "koala"]; st.early = EARLY; st.calls.length = 0;
await cmd.handler("", ctx); await sleep(300);
ok(st.signups === 1 && have()?.ownerChatId === "new-chat", "/bluechatbox connects a new agent straight away");
await sleep(1500); ok(firstLook()?.["new-chat"] === 0, "what the owner wrote before the first start is read, not skipped"); st.early = undefined;
ok(st.calls.find(c => c.n === "send_message")?.a.content === st.greetings.while_running, "the first hello is in the owner's language");
await stop();
// Removed while Pi was closed, sign-in expired: found by /bluechatbox itself.
put({ sub: "third", accessExpiresAt: 1 }); st.mode = "refused"; st.status = "removed"; notes.length = 0; answers = ["FOX 3", "koala"]; st.greetings = undefined; st.calls.length = 0;
await cmd.handler("", ctx); await sleep(200);
ok(st.signups === 2 && notes.some(n => /was removed in BlueChatBox\. Let's connect again/.test(n)) && !notes.some(n => /Connected as/.test(n)), "/bluechatbox after a removal: says so and starts fresh, instead of \"Connected as\"");
ok(/^Hi! I'm your Pi agent/.test(st.calls.find(c => c.n === "send_message")?.a.content), "without a greeting from BlueChatBox: the English one");
await stop();
put({ sub: "fourth" }); st.mode = "refused"; st.status = "old"; notes.length = 0; await cmd.handler("", ctx);
ok(!!have() && notes.some(n => /run \/bluechatbox disconnect, then \/bluechatbox/.test(n)), "refused but unclear: nothing is deleted, and it says how to start fresh");
console.log(`\n${pass}/${pass + fail} passed`); process.exit(fail ? 1 : 0);
