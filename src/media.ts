// Photos and files for BlueChatBox.
// Incoming: BlueChatBox puts attachments in message text as tokens:
//   images  ![image](URL#w=..&h=..)
//   files   [file:NAME|BYTES|MIME](URL)
// We save them under the Pi's folder (bluechatbox/inbox) so the agent can read them. Outgoing: local files go
// up through send_file as base64.
import fs from "node:fs";
import path from "node:path";
import { hooks, loadCreds, stateDir, DEFAULT_BASE } from "./client";

export const MAX_IN_BYTES = 20 * 1024 * 1024;
export const MAX_OUT_BYTES = 10 * 1024 * 1024;  // BlueChatBox send_file data_base64 cap

export type Attachment = { kind: "image" | "file"; url: string; name?: string; bytes?: number; mime?: string };

const IMG = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;
const FILE = /\[file:([^\]|]*)\|(\d+)\|([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;

export function parseAttachments(content: string): { text: string; items: Attachment[] } {
  const items: Attachment[] = [];
  let text = content;
  text = text.replace(FILE, (_m, name, bytes, mime, url) => { items.push({ kind: "file", url, name, bytes: Number(bytes), mime: mime || undefined }); return ""; });
  text = text.replace(IMG, (_m, url) => { items.push({ kind: "image", url }); return ""; });
  return { text: text.trim(), items };
}

const EXT: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/heic": ".heic",
  "application/pdf": ".pdf", "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm",
  "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/ogg": ".ogg", "audio/aac": ".aac",
  "text/plain": ".txt", "text/csv": ".csv", "text/markdown": ".md", "application/json": ".json", "application/zip": ".zip",
};
const MIME_BY_EXT: Record<string, string> = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
MIME_BY_EXT[".jpeg"] = "image/jpeg"; MIME_BY_EXT[".htm"] = "text/html"; MIME_BY_EXT[".html"] = "text/html";
MIME_BY_EXT[".ts"] = "text/plain"; MIME_BY_EXT[".js"] = "text/plain"; MIME_BY_EXT[".py"] = "text/plain";

function safeName(name: string, mime?: string): string {
  let n = path.basename(name || "").replace(/[^\w.\- ]+/g, "_").replace(/^\.+/, "").trim().slice(0, 80);
  if (!n) n = "file";
  if (!path.extname(n) && mime && EXT[mime]) n += EXT[mime];
  return n;
}

// Only download from BlueChatBox's own storage: https, a BlueChatBox or Supabase storage host, never an
// IP address or a local name, and no redirects. A link in a message can't make Pi fetch anything else.
export function isAllowedAttachmentUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return false;
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || /^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return false;
  let base = "";
  try { base = new URL(loadCreds()?.baseUrl ?? DEFAULT_BASE).hostname.toLowerCase(); } catch {}
  const isBcb = host === "bluechatbox.com" || host.endsWith(".bluechatbox.com") || (!!base && host === base);
  const isStorage = host.endsWith(".supabase.co") && u.pathname.startsWith("/storage/v1/");
  return isBcb || isStorage;
}

export type Saved = { path: string; mime?: string; name: string; bytes: number; data: Buffer };
export type DownloadResult = { ok: true; saved: Saved } | { ok: false; reason: "too_large" | "failed"; name: string };

export async function downloadAttachment(a: Attachment, signal?: AbortSignal, max = MAX_IN_BYTES): Promise<DownloadResult> {
  const fallback = a.kind === "image" ? "image" : "file";
  const name = safeName(a.name ?? fallback, a.mime);
  if (a.bytes && a.bytes > max) return { ok: false, reason: "too_large", name };
  // A file in an encrypted message: e2e.ts downloads and decrypts it (its link is a stand-in).
  if (hooks.e2eFile) {
    try {
      const f = await hooks.e2eFile(a.url, max, signal);
      if (f) return { ok: true, saved: save(f.bytes, a.mime || f.mime, a.name ?? f.name ?? fallback) };
    } catch (e: any) { return { ok: false, reason: e?.tooLarge ? "too_large" : "failed", name }; }
  }
  if (!isAllowedAttachmentUrl(a.url)) return { ok: false, reason: "failed", name };
  try {
    const signals = [AbortSignal.timeout(30000), ...(signal ? [signal] : [])];
    const res = await fetch(a.url, { signal: AbortSignal.any(signals), redirect: "error" });
    if (!res.ok || !res.body) return { ok: false, reason: "failed", name };
    if (Number(res.headers.get("content-length") || 0) > max) return { ok: false, reason: "too_large", name };
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body as any) {
      total += chunk.length;
      if (total > max) return { ok: false, reason: "too_large", name };
      chunks.push(Buffer.from(chunk));
    }
    const mime = a.mime || res.headers.get("content-type")?.split(";")[0].trim() || undefined;
    return { ok: true, saved: save(Buffer.concat(chunks), mime, a.name ?? fallback) };
  } catch {
    return { ok: false, reason: "failed", name };
  }
}

// One message's files together: how many, how much, and how long, so no message can keep a chat waiting or fill the disk.
export const MESSAGE_LIMITS = { files: 20, bytes: 100 * 1024 * 1024, ms: 120_000 };
export function messageFiles(signal?: AbortSignal, limits = MESSAGE_LIMITS) {
  const all = AbortSignal.any([AbortSignal.timeout(limits.ms), ...(signal ? [signal] : [])]);
  let count = 0, left = limits.bytes, skipped = 0;
  return {
    signal: all,
    /** The next file, or undefined when this message has used up what one message may. */
    async next(a: Attachment): Promise<DownloadResult | undefined> {
      if (++count > limits.files || all.aborted || left <= 0) { skipped++; return undefined; }
      const cap = Math.min(MAX_IN_BYTES, left);
      const r = await downloadAttachment(a, all, cap);
      if (r.ok) left -= r.saved.bytes;
      // Too big for what's left of this message, though not for a file on its own.
      else if ((r as { reason: string }).reason === "too_large" && cap < MAX_IN_BYTES) { skipped++; left = 0; return undefined; }
      return r;
    },
    /** What to tell the person about the files that were left out. */
    note: () => skipped && !signal?.aborted ? `${skipped} more file${skipped > 1 ? "s" : ""}: that's too much for one message, so please send ${skipped > 1 ? "them" : "it"} separately` : undefined,
  };
}

function save(data: Buffer, mime: string | undefined, rawName: string): Saved {
  const fileName = safeName(rawName, mime);
  const dir = path.join(stateDir(), "inbox");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const file = path.join(dir, `${stamp}-${fileName}`);
  fs.writeFileSync(file, data, { mode: 0o600 });
  return { path: file, mime, name: fileName, bytes: data.length, data };
}

// Never upload this plugin's own sign-in files, however a path reaches us (symlinks included).
export function readLocalFile(p: string, cwd: string): { data: string; filename: string; mime?: string } {
  const real = fs.realpathSync(path.resolve(cwd, p.replace(/^@/, "")));
  const own = (() => { try { return fs.realpathSync(stateDir()); } catch { return stateDir(); } })();
  if ((real === own || real.startsWith(own + path.sep)) && !real.startsWith(path.join(own, "inbox") + path.sep)) throw new Error("That file can't be sent.");
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error(`${p} is not a file`);
  if (st.size > MAX_OUT_BYTES) throw new Error(`File is ${(st.size / 1048576).toFixed(1)} MB; BlueChatBox accepts up to 10 MB per file`);
  return { data: fs.readFileSync(real).toString("base64"), filename: path.basename(real), mime: MIME_BY_EXT[path.extname(real).toLowerCase()] };
}

/** Cards in a message (a shared place, a meeting point, a contact, a poll) as text the agent can read. In an
 *  encrypted chat e2e.ts puts the decrypted cards in the same places. */
export function cardText(m: any): string {
  const out: string[] = [];
  const loc = m?.location ?? m?.payload?.location;
  const lat = Number(loc?.lat), lng = Number(loc?.lng);
  if (loc && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
    const live = m?.live_location ?? m?.payload?.live_location;
    const what = (m?.meeting_point ?? m?.payload?.meeting_point) ? "Meeting point" : live ? "Live location" : "Location";
    const place = [loc.name, loc.address].filter((x: unknown) => typeof x === "string" && x.trim()).join(", ");
    const a = lat.toFixed(6), b = lng.toFixed(6);
    out.push(`[${what}: ${a}, ${b}${place ? ` (${place})` : ""}, map: https://www.openstreetmap.org/?mlat=${a}&mlon=${b}#map=17/${a}/${b}]`);
  }
  const ct = m?.contact ?? m?.payload?.contact;
  if (ct && typeof ct.username === "string" && ct.username) {
    out.push(`[Contact: ${typeof ct.name === "string" && ct.name ? `${String(ct.name).slice(0, 80)} ` : ""}(@${String(ct.username).replace(/^@/, "").slice(0, 40)} on BlueChatBox)]`);
  }
  const poll = m?.poll ?? m?.payload?.poll;
  if (poll && typeof poll.question === "string") {
    const opts = Array.isArray(poll.options) ? poll.options.map((o: any, i: number) => `${o?.id ?? i + 1}. ${String(o?.text ?? o?.label ?? "").slice(0, 100)}${typeof o?.votes === "number" ? ` (${o.votes})` : ""}`).join("; ") : "";
    out.push(`[Poll: ${poll.question.slice(0, 300)}${opts ? ` — ${opts}` : ""}${poll.multiple ? " (several answers allowed)" : ""}]`);
  }
  return out.join("\n");
}
