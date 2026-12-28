// Offline test: sends that don't go through the running BlueChatBox connection keep the encryption policy.
// The stand-in BlueChatBox would accept anything, so what stops a plain message here is the plugin.
// Run: node --experimental-transform-types --no-warnings --import ./test/ts-resolve.mjs test/outside-sim.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { register } from "node:module";
import { jwt, listen, st } from "./standin.mjs";
const home = process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-pi-outside-")), DIR = path.join(home, "bluechatbox");
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const fakeSdk = path.join(home, "fake-sdk.mjs");
fs.writeFileSync(fakeSdk, `export function getAgentDir() { return ${JSON.stringify(home)}; }\nexport const SessionManager = {}; export class DefaultResourceLoader {} export async function createAgentSession() { return {}; }`);
register("data:text/javascript," + encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    if (spec === "@earendil-works/pi-coding-agent") return { url: ${JSON.stringify("file://" + fakeSdk)}, shortCircuit: true };
    if (spec === "typebox") return next(${JSON.stringify(path.join(os.homedir(), ".nvm/versions/node/v24.22.3/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs"))}, ctx);
    return next(spec, ctx);
  }`), import.meta.url);
const base = await listen();
const realFetch = globalThis.fetch; globalThis.fetch = (u, o) => realFetch(String(u).replace("https://bluechatbox.com", base), o);
let pass = 0, fail = 0; const ok = (c, w) => { c ? pass++ : fail++; console.log((c ? "ok: " : "FAIL: ") + w); };
const cl = await import(path.join(root, "src/client.ts"));
const ext = (await import(path.join(root, "src/index.ts"))).default;
const tools = {};
ext(new Proxy({ on() {}, registerCommand() {}, registerTool: t => { tools[t.name] = t; }, getCommands: () => [] }, { get: (t, k) => t[k] ?? (() => {}) }));
cl.saveCreds({ baseUrl: base, agentName: "FOX", refreshToken: "r", accessToken: jwt("agent"), accessExpiresAt: Date.now() + 3600_000, ownerChatId: "chat", ownerUserId: "o", ownerName: "Koala" });

const MAIN = "chat", SIDE = "side", GROUP = "group";
let on = [], silent = false, noList = false, turnOn = false;
st.e2e = a => { if (silent) throw new Error("server unreachable"); const y = on.includes(a.chat_id); const r = { available: true, on: y, generation: 2, epoch: 1, ...(y ? { group_chat_id: MAIN } : {}) }; if (turnOn) { on = [MAIN, SIDE]; turnOn = false; } return r; };
st.list = () => { if (noList) throw new Error("server unreachable"); return { chats: [{ chat_id: MAIN, is_main: true }, { chat_id: SIDE }] }; };
const saved = path.join(DIR, "e2e", "state.json"), SEEN = JSON.stringify({ on: { [MAIN]: true }, need: { [MAIN]: 2 } });
const reset = (o = {}) => { on = o.on ?? []; silent = !!o.silent; noList = !!o.noList; turnOn = !!o.turnOn; st.calls.length = 0; fs.rmSync(path.dirname(saved), { recursive: true, force: true }); if (o.seen) { fs.mkdirSync(path.dirname(saved), { recursive: true }); fs.writeFileSync(saved, SEEN); } };
const SENT = new Set(["send_message", "send_file", "create_poll", "edit_message", "new_chat", "set_chat_title"]);
const out = () => st.calls.filter(c => SENT.has(c.n)).map(c => c.n);
const tried = async f => { try { await f(); return ""; } catch (e) { return String(e?.message ?? e) || "error"; } };

// The client by itself, as in any process that doesn't hold the encryption state.
const c = new cl.BcbClient(cl.loadCreds());
const text = chat => () => c.call("send_message", { chat_id: chat, content: "secret" });
reset(); ok(!(await tried(text(MAIN))) && out().length === 1, "unencrypted chat: sent as before");
for (const [t, a] of [["send_message", { content: "secret" }], ["send_file", { data_base64: "eA==", filename: "x" }], ["create_poll", { question: "secret", options: ["a", "b"] }], ["edit_message", { message_id: "m", content: "secret" }], ["new_chat", { title: "secret" }], ["set_chat_title", { title: "secret" }]]) {
  reset({ on: [MAIN, SIDE] }); const e = await tried(() => c.call(t, { ...(t === "new_chat" || t === "edit_message" ? {} : { chat_id: MAIN }), ...a }));
  ok(/end-to-end encrypted/.test(e) && !out().length, `encrypted chat: ${t} is refused, nothing leaves`);
}
reset({ on: [MAIN, SIDE] }); ok(await tried(text(SIDE)) && !out().length, "a side chat too");
reset({ seen: true }); ok(/signed confirmation/.test(await tried(text(MAIN))) && !out().length, "the server says off, but the owner's notice was never checked: held");
ok(/signed confirmation/.test(await tried(text(SIDE))) && !out().length, "...a side chat too");
ok(!(await tried(text(GROUP))) && out().length === 1, "a group with other people isn't covered by the owner's switch: sent");
ok(fs.readFileSync(saved, "utf8") === SEEN && fs.readdirSync(path.dirname(saved)).length === 1, "the saved policy is only read");
reset({ seen: true, noList: true }); ok(/signed confirmation/.test(await tried(text(GROUP))) && !out().length, "can't tell whose chat it is: treated as the owner's");
reset({ seen: true, silent: true }); ok(await tried(text(MAIN)) && !out().length, "server silent, saved as encrypted: refused");
reset({ silent: true }); ok(/Couldn't check/.test(await tried(text(MAIN))) && !out().length, "server silent, nothing saved: refused");
reset({ turnOn: true }); await tried(text(MAIN)); ok(await tried(text(MAIN)) && out().length === 1, "switched on in between: the next one is refused");
reset({ silent: true }); await c.call("whoami"); await c.call("read_messages", { chat_id: MAIN }); ok(!st.calls.some(x => x.n === "e2e"), "reading needs no check");

// The agent's own tools in a Pi window that isn't connected to BlueChatBox.
const file = path.join(home, "chart.png"); fs.writeFileSync(file, "x");
for (const [k, a] of [["bluechatbox_send", { text: "secret" }], ["bluechatbox_send_file", { path: file, caption: "secret" }]]) {
  const run = () => tools[k].execute("1", a, undefined, undefined, { cwd: home });
  reset(); const e0 = await tried(run); ok(!e0 && out().length === 1, `${k}, unencrypted chat: sent${e0 && ` (${e0})`}`);
  reset({ on: [MAIN] }); ok(/end-to-end encrypted/.test(await tried(run)) && !out().length, `${k}, encrypted chat: refused, nothing leaves`);
  reset({ seen: true }); ok(await tried(run) && !out().length, `${k}, held: refused`);
}

console.log(`\n${pass}/${pass + fail} passed`); process.exit(fail ? 1 : 0);
