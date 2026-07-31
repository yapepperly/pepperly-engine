// SSRF / URL safety. The engine drives a REAL browser to a user-supplied URL and
// follows links/redirects/LLM-chosen navigations — so an unguarded URL is a direct
// path into our own infra (cloud metadata at 169.254.169.254, localhost, intranet
// hosts). This module is the code-level defense: validate before we navigate.
//
// Two checks, used at different points:
//   • assertPublicUrl(url)  — async, DNS-resolving. Use at submit (API) and right
//     before each navigation. Rejects bad schemes, embedded credentials, and any
//     host that IS or RESOLVES TO a private/reserved/loopback/link-local address.
//   • isBlockedHostLiteral(host) — sync, no DNS. Use in a per-request route guard
//     to cheaply abort sub-resource/redirect requests to literal internal targets.
//
// NOTE: code checks cannot fully close DNS-rebinding (a host that resolves public
// at submit and private at fetch time). The real backstop is NETWORK-LEVEL egress
// filtering — run the worker where RFC1918 + 169.254.0.0/16 are simply unreachable
// (firewall/netns/egress proxy). This module is defense-in-depth on top of that.
import dns from 'node:dns/promises';
import net from 'node:net';
import type { BrowserContext } from 'playwright';

export class BlockedUrlError extends Error {
  reason: string;
  detail: string | null;
  constructor(reason: string, detail?: string) {
    super(`blocked_url: ${reason}${detail ? ` (${detail})` : ''}`);
    this.name = 'BlockedUrlError';
    this.reason = reason;
    this.detail = detail || null;
  }
}

// IPv4 ranges that must never be reachable from a user-driven browser.
const V4_BLOCKED = [
  '0.0.0.0/8', // "this host"
  '10.0.0.0/8', // private
  '100.64.0.0/10', // carrier-grade NAT
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link-local — INCLUDES 169.254.169.254 cloud metadata
  '172.16.0.0/12', // private
  '192.0.0.0/24', // IETF protocol assignments
  '192.0.2.0/24', // TEST-NET-1
  '192.88.99.0/24', // 6to4 relay anycast
  '192.168.0.0/16', // private
  '198.18.0.0/15', // benchmarking
  '198.51.100.0/24', // TEST-NET-2
  '203.0.113.0/24', // TEST-NET-3
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved (covers 255.255.255.255)
];

const v4ToInt = (ip: string): number => ip.split('.').reduce((a, o) => ((a << 8) + +o) >>> 0, 0);
function inV4Cidr(ip: string, cidr: string): boolean {
  const [base, bits] = cidr.split('/');
  const n = +bits;
  const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
}
const isBlockedV4 = (ip: string): boolean => V4_BLOCKED.some((c) => inV4Cidr(ip, c));

function isBlockedV6(ip: string): boolean {
  const a = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (a === '::1' || a === '::') return true; // loopback / unspecified
  // IPv4-mapped (::ffff:1.2.3.4) or -embedded (NAT64 64:ff9b::1.2.3.4): check the v4.
  const dq = a.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/);
  if (dq) return isBlockedV4(dq[1]);
  const head = parseInt(a.split(':')[0] || '0', 16);
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7  unique-local
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((head & 0xff00) === 0xff00) return true; // ff00::/8  multicast
  if (a.startsWith('2001:db8')) return true; // documentation
  return false;
}

// Is this literal IP address in a blocked range? Unknown/garbage → blocked.
export function isBlockedIp(ip: string): boolean {
  const t = net.isIP(ip);
  if (t === 4) return isBlockedV4(ip);
  if (t === 6) return isBlockedV6(ip);
  return true;
}

// Sync, DNS-free host check for a per-request route guard: literal IPs in a blocked
// range, and obvious internal names. (A public hostname passes here and is caught,
// if malicious, by assertPublicUrl's DNS resolution at navigation time.)
export function isBlockedHostLiteral(host: string | null | undefined): boolean {
  if (!host) return true;
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.internal') ||
    h.endsWith('.local')
  )
    return true;
  if (net.isIP(h)) return isBlockedIp(h);
  return false;
}

// Full validation for a URL we are about to navigate to. Throws BlockedUrlError.
export async function assertPublicUrl(
  raw: unknown,
  { resolve = true }: { resolve?: boolean } = {},
): Promise<URL> {
  let u: URL;
  try {
    u = new URL(String(raw));
  } catch {
    throw new BlockedUrlError('invalid_url', String(raw).slice(0, 80));
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    throw new BlockedUrlError('bad_scheme', u.protocol);
  if (u.username || u.password) throw new BlockedUrlError('userinfo_not_allowed');
  const host = u.hostname;
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new BlockedUrlError('blocked_ip', host);
    return u; // a public literal IP is allowed
  }
  if (isBlockedHostLiteral(host)) throw new BlockedUrlError('blocked_host', host);
  if (resolve) {
    let addrs: { address: string; family: number }[];
    try {
      addrs = await dns.lookup(host, { all: true });
    } catch {
      throw new BlockedUrlError('dns_failed', host);
    }
    if (!addrs.length) throw new BlockedUrlError('dns_empty', host);
    for (const a of addrs)
      if (isBlockedIp(a.address))
        throw new BlockedUrlError('resolves_to_blocked_ip', `${host} -> ${a.address}`);
  }
  return u;
}

// Attach a defense-in-depth request guard to a Playwright context: abort any request
// (redirects / sub-resources / LLM-chosen navigations) that targets an internal host.
//
// Navigation requests — the top-level document, INCLUDING every hop of a redirect
// chain Playwright follows inside a single goto — get the full DNS-resolving check.
// That closes the redirect/rebind hole an explicit pre-goto assertPublicUrl misses:
// a public host that 302s to an attacker-controlled name resolving to a private
// address (e.g. intranet.evil.com -> 10.0.0.5) is aborted here, not just literal-IP
// targets. Sub-resources stay on the cheap literal check to keep the hot path
// DNS-free (a page loads many of them); RFC1918 sub-resource fetches via a public
// DNS name remain the job of network-level egress filtering (see file header).
export async function guardContext(context: BrowserContext): Promise<void> {
  await context.route('**/*', async (route) => {
    const request = route.request();
    let host: string;
    try {
      host = new URL(request.url()).hostname;
    } catch {
      return route.continue();
    }
    if (request.isNavigationRequest()) {
      try {
        await assertPublicUrl(request.url());
      } catch {
        return route.abort('blockedbyclient');
      }
      return route.continue();
    }
    if (isBlockedHostLiteral(host)) return route.abort('blockedbyclient');
    return route.continue();
  });
}
