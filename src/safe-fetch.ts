// A small SSRF guard for links the plugin downloads (Pi has no built-in one).
//  - https only, on the standard port, no user name or password in the link;
//  - the DNS answer is checked at connect time (the request connects to the address that was checked),
//    and private, loopback, link-local, carrier-grade NAT, multicast, documentation and other special
//    addresses are refused, for IPv4 and IPv6 (including IPv4-mapped and NAT64 forms);
//  - each redirect is checked the same way, up to a limit.
// Same shape as OpenClaw's fetchWithSsrFGuard, so e2e.ts uses either.
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import { Readable } from "node:stream";

const blocked = new net.BlockList();
for (const [a, p] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(a, p, "ipv4");
for (const [a, p] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["100::", 64],
  ["2001::", 32], ["2001:db8::", 32], ["2002::", 16],
] as const) blocked.addSubnet(a, p, "ipv6");

/** True for an address the plugin must never connect to. */
export function isBlockedAddress(address: string): boolean {
  const fam = net.isIP(address);
  if (fam === 4) return blocked.check(address, "ipv4");
  if (fam !== 6) return true;
  const lower = address.toLowerCase();
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the IPv4 address inside.
  const m = lower.match(/^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) return blocked.check(m[1], "ipv4");
  const hex = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
    return blocked.check([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."), "ipv4");
  }
  if (lower.startsWith("::ffff:") || lower.startsWith("64:ff9b:")) return true;
  return blocked.check(address, "ipv6");
}

export class SsrFBlockedError extends Error { name = "SsrFBlockedError"; }

function checkLink(u: URL) {
  if (u.protocol !== "https:") throw new SsrFBlockedError("Only https links can be fetched");
  if (u.username || u.password) throw new SsrFBlockedError("Links with a user name or password can't be fetched");
  if (u.port && u.port !== "443") throw new SsrFBlockedError("Only links on the standard https port can be fetched");
}

// Connect only to checked addresses: the request uses this lookup, so what was checked is what's dialed.
const lookup: any = (host: string, opts: any, cb: any) => {
  dns.lookup(host, { ...opts, all: true }, (err, addrs: dns.LookupAddress[]) => {
    if (err) return cb(err);
    if (!addrs?.length || addrs.some(a => isBlockedAddress(a.address))) {
      return cb(Object.assign(new SsrFBlockedError(`Blocked link to a private or internal address (${host})`), { code: "EBLOCKED" }));
    }
    if (opts?.all) cb(null, addrs); else cb(null, addrs[0].address, addrs[0].family);
  });
};

function getOnce(u: URL, signal: AbortSignal): Promise<import("node:http").IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = https.get(u, { lookup, signal, headers: { "user-agent": "pi-bluechatbox", accept: "*/*" } }, resolve);
    req.on("error", reject);
  });
}

export async function fetchWithSsrFGuard(p: { url: string; maxRedirects?: number; timeoutMs?: number; signal?: AbortSignal }) {
  const signal = AbortSignal.any([AbortSignal.timeout(p.timeoutMs ?? 60_000), ...(p.signal ? [p.signal] : [])]);
  let u = new URL(p.url);
  for (let hop = 0; ; hop++) {
    checkLink(u);
    if (net.isIP(u.hostname.replace(/^\[|\]$/g, "")) && isBlockedAddress(u.hostname.replace(/^\[|\]$/g, ""))) {
      throw new SsrFBlockedError(`Blocked link to a private or internal address (${u.hostname})`);
    }
    const res = await getOnce(u, signal);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      if (hop >= (p.maxRedirects ?? 0)) throw new SsrFBlockedError("Too many redirects, or a redirect where none is allowed");
      u = new URL(res.headers.location, u);
      continue;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
    const empty = status === 204 || status === 205 || status === 304;
    if (empty) res.resume();
    const response = new Response(empty ? null : Readable.toWeb(res) as any, { status: status || 500, headers });
    return { response, finalUrl: u.toString(), release: async () => { res.destroy(); } };
  }
}
