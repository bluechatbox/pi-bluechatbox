// Text helpers shared with the other BlueChatBox plugins.

// BlueChatBox accepts at most 4000 characters per message. Longer replies are split, at a paragraph,
// line or space where possible, and sent in order.
const MAX_MSG = 3900;
export function splitText(text: string, max = MAX_MSG): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

// BlueChatBox draws lists from lines starting with "• ". Models often write "- " or "* ": convert those
// (outside code blocks) so lists show as bullets.
export function bcbBullets(text: string): string {
  let inCode = false;
  return text.split("\n").map(line => {
    if (/^\s*```/.test(line)) { inCode = !inCode; return line; }
    if (inCode) return line;
    return line.replace(/^(\s*)[-*] (?=\S)/, "$1• ");
  }).join("\n");
}

// What the agent is doing, shown beside the typing dots and on the task card. Up to 40 characters.
export function toolStatus(name?: string): string | undefined {
  const n = String(name ?? "").toLowerCase();
  if (!n || /bluechatbox|todo|ask_?user/.test(n)) return undefined;
  if (/web_?search|search_?web|google|brave|tavily|perplexity/.test(n)) return "Searching the web";
  if (/fetch|browser|browse|navigate|scrape|crawl|url/.test(n)) return "Reading a web page";
  if (/bash|shell|exec|terminal|command|process/.test(n)) return "Running a command";
  if (/edit|patch|apply/.test(n)) return "Editing a file";
  if (/write|create_file/.test(n)) return "Writing a file";
  if (/read|grep|glob|find|^ls$|list/.test(n)) return "Reading files";
  if (/task|delegate|spawn|subagent|agent/.test(n)) return "Handing off a task";
  return "Working on it";
}

// A short card title from the owner's message: its opening words.
export function titleFrom(text: string): string | undefined {
  let t = String(text ?? "").replace(/\[[^\]]*\]\([^)]*\)/g, " ").replace(/[*_~`#>]/g, "").replace(/\s+/g, " ").trim();
  t = t.replace(/^(hey|hi|hello|ok|okay|so|please|can you|could you|would you|i want to|i need to|help me)\b[\s,!:]*/i, "");
  t = t.replace(/^(hey|hi|hello|please|can you|could you|help me)\b[\s,!:]*/i, "").replace(/[?.!]+$/, "");
  if (!t) return undefined;
  if (t.length > 40) { t = t.slice(0, 40); const sp = t.lastIndexOf(" "); if (sp > 20) t = t.slice(0, sp); t = t.replace(/[,;:\s]+$/, "") + "…"; }
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export function excerpt(s: string, n: number): string {
  s = s.replace(/\s+/g, " ").trim();
  return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…";
}
