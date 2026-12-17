// Voice notes: Pi can't listen to audio, so a voice note is turned into text with the speech-to-text
// service the owner picks (`/bluechatbox voice openai` or `groq`, saved in ~/.pi/agent/bluechatbox/config.json),
// using their own key (OPENAI_API_KEY / GROQ_API_KEY, or "transcriptionApiKey" in that file). Without one, the
// agent gets the audio file.
import fs from "node:fs";
import path from "node:path";

export type VoiceConfig = { transcription?: string; transcriptionApiKey?: string; transcriptionModel?: string };

const PROVIDERS: Record<string, { url: string; model: string; env: string }> = {
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", model: "gpt-4o-mini-transcribe", env: "OPENAI_API_KEY" },
  groq: { url: "https://api.groq.com/openai/v1/audio/transcriptions", model: "whisper-large-v3-turbo", env: "GROQ_API_KEY" },
};

export function voiceReady(cfg: VoiceConfig): boolean {
  const p = PROVIDERS[String(cfg.transcription ?? "").toLowerCase()];
  return !!p && !!(cfg.transcriptionApiKey || process.env[p.env]);
}

/** The words in an audio file, or throws. */
export async function transcribe(file: string, mime: string | undefined, cfg: VoiceConfig, signal?: AbortSignal): Promise<string> {
  const name = String(cfg.transcription ?? "").toLowerCase();
  const p = PROVIDERS[name];
  if (!p) throw new Error(`Unknown transcription service "${cfg.transcription}" (use "openai" or "groq")`);
  const key = cfg.transcriptionApiKey || process.env[p.env];
  if (!key) throw new Error(`No ${name} key: set ${p.env}, or transcriptionApiKey in ~/.pi/agent/bluechatbox/config.json`);
  const data = fs.readFileSync(file);
  if (data.length > 25 * 1024 * 1024) throw new Error("The voice note is over 25 MB");
  const form = new FormData();
  form.append("file", new Blob([data], { type: mime || "audio/mpeg" }), path.basename(file));
  form.append("model", cfg.transcriptionModel || p.model);
  form.append("response_format", "json");
  const res = await fetch(p.url, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: form, signal: signal ?? AbortSignal.timeout(120_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${name} ${res.status}: ${text.slice(0, 200)}`);
  try { return String(JSON.parse(text)?.text ?? "").trim(); } catch { return text.trim(); }
}
