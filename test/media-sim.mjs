// Offline test of src/media.ts: the limits on one message's files together.
// Run: node --experimental-transform-types --no-warnings --import ./test/ts-resolve.mjs test/media-sim.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bcb-media-sim-"));
process.env.PI_CODING_AGENT_DIR = dir;
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const { messageFiles } = await import(path.join(root, "src/media.ts"));
const { hooks } = await import(path.join(root, "src/client.ts"));
let n = 0; const ok = (c, what) => { n++; if (!c) { console.error("FAIL:", what); process.exit(1); } console.log("ok:", what); };
let calls = 0, size = 1000, slow = 0;
hooks.e2eFile = async (url, max, signal) => {
  calls++;
  if (slow) await new Promise((res, rej) => { const t = setTimeout(res, slow); signal.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); }); });
  if (size > max) throw Object.assign(new Error("big"), { tooLarge: true });
  return { bytes: Buffer.alloc(size, 65), mime: "text/plain", name: "a.txt" };
};
const run = async (count, signal, limits) => {
  calls = 0; const m = messageFiles(signal, { files: 5, bytes: 10_000, ms: 5000, ...limits }), got = [], bad = [];
  for (let i = 0; i < count; i++) { const r = await m.next({ kind: "file", url: `https://x/${i}`, name: `f${i}.txt`, mime: "text/plain" }); if (r?.ok) got.push(r); else if (r) bad.push(r); }
  return { got, bad, note: m.note() };
};
let r = await run(3); ok(r.got.length === 3 && !r.note, "a normal message: every file");
r = await run(50); ok(r.got.length === 5 && calls === 5 && /^45 more files/.test(r.note), "too many files: the first ones, and the person is told about the rest");
size = 4000; r = await run(5); ok(r.got.length === 2 && calls === 3 && /^3 more files/.test(r.note), "too much altogether: it stops at the total");
size = 21 * 1024 * 1024; r = await run(1, undefined, { bytes: 100 * 1024 * 1024 }); ok(r.bad[0]?.reason === "too_large" && !r.note, "one file over its own limit says so");
size = 10; slow = 300; let t = Date.now(); r = await run(5, undefined, { ms: 500 }); ok(Date.now() - t < 900 && r.got.length === 1, "slow files: one time limit for the whole message");
const stop = new AbortController(); setTimeout(() => stop.abort(), 100); t = Date.now(); r = await run(5, stop.signal); ok(Date.now() - t < 400 && !r.got.length, "stopping the bridge stops the downloads");
fs.rmSync(dir, { recursive: true, force: true });
console.log(`All ${n} checks passed.`); process.exit(0);
