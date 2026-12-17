// Side chats: more 1-1 chats between the agent and its owner, each its own Pi conversation.
// Used only while BlueChatBox's side_chats switch is on (whoami.features); otherwise the plugin keeps its
// single chat. Ported from the OpenClaw plugin's sidechats.ts.
import fs from "node:fs";
import path from "node:path";
import { stateDir, type BcbClient } from "./client";
import { titleFrom } from "./text";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isChatId = (v: unknown) => typeof v === "string" && UUID.test(v);

type Ask = { title: string; first: string; chat: string; at: number };
type Saved = {
  context: Record<string, string>;   // chat -> context still to give the agent with the next message there
  asks: Record<string, Ask>;         // "start a new chat?" question message id -> what to start
  renamed: string[]; titled: string[]; contextDone: string[];
};

export const side = {
  on: false,
  newChats: "off" as string,          // "off" | "ask" | "allowed"
  chats: new Map<string, any>(),
  mainChatId: "",
  saved: null as Saved | null,
};

const savePath = () => path.join(stateDir(), "side-chats.json");
export function saved(): Saved {
  if (side.saved) return side.saved;
  let s: any = {};
  try { s = JSON.parse(fs.readFileSync(savePath(), "utf8")) ?? {}; } catch {}
  side.saved = {
    context: s.context && typeof s.context === "object" ? s.context : {},
    asks: s.asks && typeof s.asks === "object" ? s.asks : {},
    renamed: Array.isArray(s.renamed) ? s.renamed : [],
    titled: Array.isArray(s.titled) ? s.titled : [],
    contextDone: Array.isArray(s.contextDone) ? s.contextDone : [],
  };
  return side.saved;
}
export function persist() {
  const s = saved();
  for (const k of ["renamed", "titled", "contextDone"] as const) if (s[k].length > 300) s[k] = s[k].slice(-200);
  try {
    fs.mkdirSync(path.dirname(savePath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(savePath(), JSON.stringify(s, null, 2), { mode: 0o600 });
  } catch {}
}

export function cut(s: string, n: number) { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…"; }

export function isOwnerChat(chatId?: string) {
  if (!chatId) return false;
  return chatId === side.mainChatId || (side.on && side.chats.has(chatId));
}
export function isSideChat(chatId?: string) {
  return !!chatId && chatId !== side.mainChatId && side.on && side.chats.has(chatId);
}
export function chatTitle(chatId: string): string {
  return String(side.chats.get(chatId)?.title ?? "").trim() || "New chat";
}

export async function refreshChats(client: BcbClient, signal?: AbortSignal) {
  let r: any;
  try { r = await client.call("list_owner_chats", {}, signal); } catch { return; }
  if (r?.side_chats_enabled === false) side.on = false;
  side.newChats = String(r?.new_chats ?? "off");
  const chats = new Map<string, any>();
  for (const c of r?.chats ?? []) if (c?.chat_id) chats.set(String(c.chat_id), c);
  side.chats = chats;
  const s = saved();
  for (const [id, c] of chats) await noteBranch(id, c?.branched_from);
  for (const id of Object.keys(s.context)) if (!chats.has(id)) delete s.context[id];
  persist();
}

// "Continue in new chat": the agent gets the quoted message as the new chat's context. In an encrypted chat
// the quote the server sends isn't used: the channel sets these so the original is read and decrypted here.
export const branchHooks: { sealed: () => Promise<boolean>; quote: (b: any) => Promise<string | undefined> } = {
  sealed: async () => false, quote: async () => undefined,
};
export async function noteBranch(chatId: string, b: any) {
  const s = saved();
  if (!b || typeof b !== "object" || s.contextDone.includes(chatId) || s.context[chatId]) return;
  let quote = cut(String(b.quote ?? ""), 800);
  let who = String(b.author ?? "").trim().slice(0, 40);
  let sealed = true;
  try { sealed = await branchHooks.sealed(); } catch {}
  if (sealed) { who = ""; try { quote = cut(String((await branchHooks.quote(b)) ?? ""), 800); } catch { quote = ""; } }
  if (!quote || s.context[chatId]) return;
  s.context[chatId] = `[New chat, continued from this message${who ? ` by ${who}` : ""} in another chat with your owner: "${quote}"]`;
}
export function takeContext(chatId: string): string | undefined {
  const s = saved();
  const c = s.context[chatId];
  if (!c) return undefined;
  delete s.context[chatId]; s.contextDone.push(chatId); persist();
  return c;
}
export function needsTitle(chatId: string) {
  const c = side.chats.get(chatId); const s = saved();
  return !!(side.on && c && !c.is_main && !String(c.title ?? "").trim() && !s.renamed.includes(chatId) && !s.titled.includes(chatId));
}
/** A title for a new side chat from the owner's first message: its opening words. */
export async function autoTitle(client: BcbClient, chatId: string, text: string) {
  const s = saved();
  if (s.titled.includes(chatId)) return;
  s.titled.push(chatId); persist();
  const quote = String(side.chats.get(chatId)?.branched_from?.quote ?? "");
  const title = titleFrom(text) ?? titleFrom(quote);
  const c = side.chats.get(chatId);
  if (!title || !c || s.renamed.includes(chatId) || String(c.title ?? "").trim()) return;
  try { await client.call("set_chat_title", { chat_id: chatId, title: title.slice(0, 60) }); c.title = title; } catch {}
}

// The agent wants a chat of its own for a topic: start it, or first ask the owner with buttons.
export async function startSideChat(client: BcbClient, fromChat: string, title: string, first: string, question: string | undefined,
  send: (chat: string, text: string, buttons: string[]) => Promise<string | undefined>): Promise<string> {
  if (!side.on) throw new Error("Side chats aren't available for this BlueChatBox account yet.");
  title = cut(title, 60); first = String(first ?? "").trim();
  if (!title || !first) throw new Error("title and first_message are required");
  if (side.newChats === "off") throw new Error("Your owner has turned off chats started by you. Carry on in this chat.");
  if (side.newChats === "allowed") return createSideChat(client, title, first);
  const mid = await send(fromChat, cut(question || `Shall I move this to a new chat, "${title}"?`, 500), ["Move", "Stay here"]);
  if (!mid) throw new Error("Couldn't ask your owner");
  const s = saved(); const now = Date.now();
  for (const [k, v] of Object.entries(s.asks)) if (now - (v?.at ?? 0) > 86400000) delete s.asks[k];
  s.asks[String(mid)] = { title, first: first.slice(0, 3900), chat: fromChat, at: now };
  persist();
  return "Your owner got Move / Stay here buttons with your question. If they tap Move, the new chat starts with your first_message and you'll be told. Don't repeat the question or mention the buttons; reply NO_REPLY unless you have something else to say.";
}
export async function createSideChat(client: BcbClient, title: string, first: string, approval?: string): Promise<string> {
  const r: any = await client.call("new_chat", { title, first_message: first.slice(0, 3900), ...(approval ? { approval_message_id: approval } : {}) })
    .catch((e: any) => { if (/ask first/i.test(String(e?.message))) side.newChats = "ask"; throw e; });
  const id = String(r?.chat_id ?? "");
  if (!id) throw new Error("BlueChatBox did not return the new chat");
  side.chats.set(id, { chat_id: id, is_main: false, title, created_by: "agent" });
  const s = saved();
  s.titled.push(id);
  s.context[id] = `[You started this chat, "${title}", from another chat with your owner, and opened it with: "${cut(first, 800)}"]`;
  persist();
  return `Started "${title}" with your first message. Continue the topic there when your owner writes in it.`;
}
/** The owner tapped Move or Stay here: what the agent is told. */
export async function answerAsk(client: BcbClient, m: any, askId: string): Promise<string> {
  const s = saved();
  const ask = s.asks[askId]; delete s.asks[askId]; persist();
  const tapped = String(m?.content ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const yes = typeof m?.button_index === "number" ? m.button_index === 0 : tapped === "move";
  if (!yes) return `[Your owner tapped "Stay here": keep going in this chat.]`;
  const title = ask?.title ?? "New chat";
  try {
    await createSideChat(client, title, ask?.first ?? "", askId);
    return `[Your owner tapped Move: the new chat "${title}" is started and your first message is there. Here, reply NO_REPLY unless something else needs saying.]`;
  } catch (e: any) {
    return `[Your owner tapped Move, but the new chat couldn't be started: ${cut(String(e?.message ?? e), 200)}. Tell them in one short line and carry on here.]`;
  }
}
