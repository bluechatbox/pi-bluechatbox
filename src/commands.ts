// The agent's commands and skills, reported to BlueChatBox so the owner's apps can list them when they type "/".
// Only once BlueChatBox says it takes them (whoami: features.command_list). In an encrypted chat the list goes
// encrypted (e2e.ts), as job titles do.
export type Command = { name: string; description: string; takes_text: boolean; group: "command" | "skill" };
export type Row = { name: string; description?: unknown; takes_text?: boolean; group?: "command" | "skill" };
// Words can follow these, but they hardly ever do: a tap sends them at once.
const AT_ONCE = new Set(["new", "status", "stop", "compact", "compress", "help", "usage", "who"]);
const line = (t: unknown, n: number) => { const s = String(t ?? "").replace(/\s+/g, " ").trim(); return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…"; };

/** Everyday commands first, the rest in the agent's own order, then skills by name; no name twice. */
export function arrange(rows: Row[], first: string[], hidden: string[] = []): Command[] {
  const out: Command[] = [], seen = new Set(hidden);
  for (const r of rows) {
    const name = String(r.name ?? "").replace(/^\//, "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, description: line(r.description, 120), takes_text: !!r.takes_text && (r.group === "skill" || !AT_ONCE.has(name)), group: r.group === "skill" ? "skill" : "command" });
  }
  const rank = (c: Command) => first.includes(c.name) ? first.indexOf(c.name) : first.length;
  const commands = out.filter(c => c.group === "command").map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map(x => x.c);
  return [...commands, ...out.filter(c => c.group === "skill").sort((a, b) => a.name < b.name ? -1 : 1)].slice(0, 150);
}

type Caller = { call(tool: string, args?: any): Promise<any> };
/** Sends the list when BlueChatBox takes it: at the start, when it changes and after `dirty` is set. */
export class Reporter {
  on = false; dirty = true;
  private sig?: string; private waitUntil = 0; private busy = false;
  features(who: any) { this.on = !!who?.features?.command_list; if (!this.on) this.waitUntil = Date.now() + 3600_000; }
  async tick(c: Caller, collect: () => Command[] | null) {
    if (this.busy || Date.now() < this.waitUntil) return;
    this.busy = true;
    try {
      if (!this.on) { this.features(await c.call("whoami", {})); if (!this.on) return; }
      const commands = collect(), sig = JSON.stringify(commands);
      if (!commands || (!this.dirty && sig === this.sig) || (!commands.length && this.sig === undefined)) return;
      this.dirty = false;
      try { await c.call("report_commands", { commands }); this.sig = sig; }
      catch { this.dirty = true; this.waitUntil = Date.now() + 600_000; }
    } catch { this.waitUntil = Date.now() + 600_000; }   // whoami didn't answer
    finally { this.busy = false; }
  }
}
