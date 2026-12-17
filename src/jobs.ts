// Scheduled jobs: prompts the agent runs on a schedule, in one of the owner's chats. The plugin keeps them
// itself (jobs.json in its folder), runs them while the channel runs, and reports them to BlueChatBox so the
// owner's Scheduled list shows them, with pause, resume and delete working right there.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "./client";

export type Schedule = { cron?: string; every_minutes?: number; at?: string };
export type Job = {
  id: string; title: string; prompt: string; chatId: string; schedule: Schedule;
  paused: boolean; created: string; nextRun?: number; lastRun?: number; runs: number;
};

const file = () => path.join(stateDir(), "jobs.json");
let cache: Job[] | null = null;
export function jobs(): Job[] {
  if (cache) return cache;
  try { const v = JSON.parse(fs.readFileSync(file(), "utf8")); cache = Array.isArray(v) ? v : []; } catch { cache = []; }
  return cache!;
}
export function saveJobs() {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true, mode: 0o700 });
    const tmp = `${file()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(jobs(), null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file());
  } catch {}
}
export function _reset() { cache = null; }

// ---- schedules -------------------------------------------------------------------------------------------
// Standard 5-field cron (minute hour day-of-month month day-of-week; *, lists, ranges, steps; 0 or 7 = Sunday),
// in this computer's time zone.
type CronSet = { min: Set<number>; hour: Set<number>; dom: Set<number>; mon: Set<number>; dow: Set<number>; domAny: boolean; dowAny: boolean };
const NAMES: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function field(spec: string, lo: number, hi: number): Set<number> {
  const out = new Set<number>();
  for (const part of spec.toLowerCase().split(",")) {
    const [range, stepS] = part.split("/");
    const step = stepS === undefined ? 1 : Number(stepS);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in "${spec}"`);
    let a: number, b: number;
    const num = (x: string) => { const v = NAMES[x] ?? Number(x); if (!Number.isInteger(v)) throw new Error(`bad value "${x}"`); return v; };
    if (range === "*") { a = lo; b = hi; }
    else if (range.includes("-")) { const [x, y] = range.split("-"); a = num(x); b = num(y); }
    else { a = num(range); b = stepS === undefined ? a : hi; }
    if (a < lo || b > hi || a > b) throw new Error(`"${spec}" is out of range`);
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out;
}
export function parseCron(expr: string): CronSet {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error("A cron schedule has 5 fields: minute hour day-of-month month day-of-week");
  const dow = field(f[4], 0, 7); if (dow.has(7)) { dow.delete(7); dow.add(0); }
  return { min: field(f[0], 0, 59), hour: field(f[1], 0, 23), dom: field(f[2], 1, 31), mon: field(f[3], 1, 12), dow, domAny: f[2] === "*", dowAny: f[4] === "*" };
}
function cronNext(c: CronSet, after: number): number | undefined {
  const d = new Date(after); d.setSeconds(0, 0); d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    const domOk = c.dom.has(d.getDate()), dowOk = c.dow.has(d.getDay());
    const dayOk = c.domAny && c.dowAny ? true : c.domAny ? dowOk : c.dowAny ? domOk : domOk || dowOk;
    if (c.mon.has(d.getMonth() + 1) && dayOk && c.hour.has(d.getHours()) && c.min.has(d.getMinutes())) return d.getTime();
    if (!c.mon.has(d.getMonth() + 1) || !dayOk) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); i += 1439 - 0; continue; }
    if (!c.hour.has(d.getHours())) { d.setHours(d.getHours() + 1, 0, 0, 0); continue; }
    d.setMinutes(d.getMinutes() + 1);
  }
  return undefined;
}
export function checkSchedule(s: Schedule): Schedule {
  const n = [s.cron, s.every_minutes, s.at].filter(x => x !== undefined && x !== null && x !== "").length;
  if (n !== 1) throw new Error("Give exactly one of cron, every_minutes or at");
  if (s.cron) { parseCron(s.cron); return { cron: s.cron.trim() }; }
  if (s.every_minutes !== undefined) {
    const m = Number(s.every_minutes);
    if (!Number.isFinite(m) || m < 5 || m > 525600) throw new Error("every_minutes must be between 5 and 525600");
    return { every_minutes: Math.round(m) };
  }
  const t = Date.parse(String(s.at));
  if (!Number.isFinite(t)) throw new Error(`"${s.at}" isn't a date and time (use ISO 8601, e.g. 2026-12-18T09:00:00-08:00)`);
  if (t < Date.now() - 60_000) throw new Error("That time has passed");
  return { at: new Date(t).toISOString() };
}
export function nextRun(s: Schedule, after: number, created?: number): number | undefined {
  if (s.cron) return cronNext(parseCron(s.cron), after);
  if (s.every_minutes) { const step = s.every_minutes * 60_000; const base = created ?? after; return base + Math.ceil((after + 1 - base) / step) * step; }
  if (s.at) { const t = Date.parse(s.at); return t > after ? t : undefined; }
  return undefined;
}
export function describe(s: Schedule): string {
  if (s.cron) return `cron ${s.cron}`;
  if (s.every_minutes) { const m = s.every_minutes; return m % 1440 === 0 ? `every ${m / 1440} day(s)` : m % 60 === 0 ? `every ${m / 60}h` : `every ${m} min`; }
  if (s.at) return `once at ${new Date(s.at).toLocaleString()}`;
  return "Scheduled";
}

// ---- jobs ------------------------------------------------------------------------------------------------
export function addJob(title: string, prompt: string, chatId: string, schedule: Schedule): Job {
  title = String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  prompt = String(prompt ?? "").trim().slice(0, 4000);
  if (!title || !prompt) throw new Error("title and prompt are required");
  if (jobs().length >= 50) throw new Error("There are already 50 scheduled jobs; delete one first.");
  const s = checkSchedule(schedule);
  const now = Date.now();
  const j: Job = { id: crypto.randomUUID(), title, prompt, chatId, schedule: s, paused: false, created: new Date(now).toISOString(), runs: 0, nextRun: nextRun(s, now, now) };
  if (!j.nextRun) throw new Error("That schedule never runs");
  jobs().push(j); saveJobs();
  return j;
}
export function findJob(id: string): Job | undefined { return jobs().find(j => j.id === id); }
export function removeJob(id: string): boolean {
  const all = jobs(); const i = all.findIndex(j => j.id === id);
  if (i < 0) return false;
  all.splice(i, 1); saveJobs(); return true;
}
export function setPaused(id: string, paused: boolean, moveTo?: string): Job | undefined {
  const j = findJob(id);
  if (!j) return undefined;
  j.paused = paused;
  if (moveTo) j.chatId = moveTo;
  if (!paused) j.nextRun = nextRun(j.schedule, Date.now(), Date.parse(j.created));
  saveJobs();
  return j;
}
/** Jobs due now (and moves each to its next run; a one-time job is removed after it runs). */
export function takeDue(now = Date.now()): Job[] {
  const due: Job[] = [];
  let changed = false;
  for (const j of [...jobs()]) {
    if (j.paused || !j.nextRun || j.nextRun > now) continue;
    due.push({ ...j });
    j.lastRun = now; j.runs++;
    j.nextRun = j.schedule.at ? undefined : nextRun(j.schedule, now, Date.parse(j.created));
    if (!j.nextRun) removeJob(j.id);
    changed = true;
  }
  if (changed) saveJobs();
  return due;
}
/** The list BlueChatBox's Scheduled screen shows. */
export function report(mainChatId: string): any[] {
  return jobs().map(j => ({
    job_id: j.id, title: j.title, schedule: describe(j.schedule).slice(0, 200), paused: j.paused,
    ...(!j.paused && j.nextRun ? { next_run_at: new Date(j.nextRun).toISOString() } : {}),
    ...(j.chatId !== mainChatId ? { chat_id: j.chatId } : {}),
  }));
}
