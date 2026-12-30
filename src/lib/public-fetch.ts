/**
 * Fetch for addresses the catalog does not control: a mapped domain, and every
 * URL that domain (or the model reading its docs) points us at.
 *
 * Each address is validated before it is requested, and again on every redirect:
 * http(s) only, no credentials in the URL, and every IP the host resolves to
 * must be publicly routable. Redirects are followed by hand so that the next
 * hop is held to the same rule as the first.
 */
import { parse } from "tldts";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type Resolve = (host: string) => Promise<{ exists: boolean; addresses: string[] }>;
/** Performs one request to a host whose addresses were already validated. */
export type Connect = (url: URL, init: RequestInit, addresses: readonly string[]) => Promise<Response>;

const MAX_REDIRECTS = 5;
const RESOLVE_TIMEOUT_MS = 4000;
const RESOLVE_CACHE_MS = 30_000;

/** The address itself is the problem — retrying cannot help. */
export class AddressRefused extends Error {}
/** We could not find out where the host points. Says nothing about the host. */
export class ResolverUnavailable extends Error {}

const V4_RESERVED: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["168.63.129.16", 32],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function v4ToInt(ip: string): number | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  return octets.reduce((acc, octet) => acc * 256 + octet, 0);
}

/** The eight 16-bit groups of an IPv6 address, or null when it isn't one. */
function v6Groups(input: string): number[] | null {
  let ip = input.replace(/^\[|\]$/g, "").toLowerCase();
  if (!ip.includes(":")) return null;
  const embedded = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (embedded) {
    const v4 = v4ToInt(embedded[2]);
    if (v4 === null) return null;
    ip = `${embedded[1]}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const read = (half: string) => (half ? half.split(":") : []);
  const head = read(halves[0]);
  const tail = halves.length === 2 ? read(halves[1]) : [];
  const gap = 8 - head.length - tail.length;
  if (halves.length === 2 ? gap < 1 : gap !== 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? gap : 0).fill("0"), ...tail];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

/** Whether an IP literal is ordinary, publicly routable unicast space. */
export function isPublicIp(ip: string): boolean {
  const v4 = v4ToInt(ip);
  if (v4 !== null) {
    return !V4_RESERVED.some(([base, bits]) => {
      const size = 2 ** (32 - bits);
      return Math.floor(v4 / size) === Math.floor(v4ToInt(base)! / size);
    });
  }
  const groups = v6Groups(ip);
  if (!groups) return false;
  // Only 2000::/3 is allocated for global unicast. That leaves out loopback,
  // link-local, unique-local, multicast, and the mapped/translated IPv4 forms.
  if (groups[0] < 0x2000 || groups[0] > 0x3fff) return false;
  if (groups[0] === 0x2001 && (groups[1] < 0x200 || groups[1] === 0xdb8)) return false; // special-purpose, documentation
  if (groups[0] === 0x2002) return false; // 6to4 carries an IPv4 address
  return groups[0] !== 0x3fff; // documentation
}

/** DNS over HTTPS, which is the same call in the Worker and in Bun. */
async function resolveDoh(host: string): Promise<{ exists: boolean; addresses: string[] }> {
  const query = async (type: "A" | "AAAA") => {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as { Status: number; Answer?: Array<{ type: number; data: string }> };
  };
  for (let attempt = 0; ; attempt++) {
    try {
      const answers = await Promise.all([query("A"), query("AAAA")]);
      return {
        exists: answers.some((answer) => answer.Status !== 3), // 3 = NXDOMAIN
        addresses: answers.flatMap((answer) => (answer.Answer ?? []).filter((row) => row.type === 1 || row.type === 28).map((row) => row.data)),
      };
    } catch (error) {
      if (attempt >= 1) throw new ResolverUnavailable(`could not resolve ${host}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** One detection run asks about the same host a dozen times at once. */
function cached(resolve: Resolve): Resolve {
  const entries = new Map<string, { at: number; answer: ReturnType<Resolve> }>();
  return (host) => {
    const now = Date.now();
    const hit = entries.get(host);
    if (hit && now - hit.at < RESOLVE_CACHE_MS) return hit.answer;
    if (entries.size > 500) entries.clear();
    const answer = resolve(host);
    entries.set(host, { at: now, answer });
    answer.catch(() => entries.delete(host));
    return answer;
  };
}

export const resolveHost: Resolve = cached(resolveDoh);

/** Validate one URL and return it with the addresses its host resolves to. */
export async function validateAddress(input: string, resolve: Resolve = resolveHost): Promise<{ url: URL; addresses: string[] }> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new AddressRefused("not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new AddressRefused("only http and https addresses are supported");
  if (url.username || url.password) throw new AddressRefused("the address must not contain credentials");
  // URL() has already normalized every spelling of an IP literal.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (v4ToInt(host) !== null || host.includes(":")) {
    if (!isPublicIp(host)) throw new AddressRefused("not a public address");
    return { url, addresses: [host] };
  }
  const name = parse(host, { allowPrivateDomains: true });
  if (!host.includes(".") || !(name.isIcann || name.isPrivate)) throw new AddressRefused("not a public host name");
  const { exists, addresses } = await resolve(host);
  if (!exists || addresses.length === 0) throw new AddressRefused("the host does not resolve");
  if (!addresses.every(isPublicIp)) throw new AddressRefused("not a public address");
  return { url, addresses };
}

export function createPublicFetch(connect: Connect, resolve: Resolve = resolveHost): FetchLike {
  return async (input, init = {}) => {
    let { url, addresses } = await validateAddress(input, resolve);
    let request: RequestInit = init;
    for (let hop = 0; ; hop++) {
      const res = await connect(url, { ...request, redirect: "manual" }, addresses);
      const location = res.headers.get("location");
      if (init.redirect === "manual" || ![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
      await res.body?.cancel().catch(() => {});
      if (hop >= MAX_REDIRECTS) throw new Error("too many redirects");
      const from = url;
      ({ url, addresses } = await validateAddress(new URL(location, from).toString(), resolve));
      const headers = new Headers(request.headers);
      if (url.origin !== from.origin) for (const name of ["authorization", "cookie"]) headers.delete(name);
      const method = (request.method ?? "GET").toUpperCase();
      // What fetch itself does: 303, and 301/302 after a POST, continue as GET.
      if ((res.status === 303 && method !== "HEAD") || (method === "POST" && res.status < 303)) {
        headers.delete("content-type");
        request = { ...request, headers, method: "GET", body: undefined };
      } else {
        request = { ...request, headers };
      }
    }
  };
}

/** The site this code runs as. It answers for its own documents itself. */
export interface OwnSite {
  hosts: ReadonlySet<string>;
  answer: (request: Request) => Promise<Response>;
}
let ownSite: OwnSite | null = null;
export const setOwnSite = (site: OwnSite | null): void => {
  ownSite = site;
};

/** For the Worker, whose runtime opens the connection and offers no way to
 *  choose the address. */
export const publicFetch: FetchLike = createPublicFetch((url, init) =>
  ownSite?.hosts.has(url.host) ? ownSite.answer(new Request(url, init)) : fetch(url, init),
);

/** For Bun scripts: connect to the very address that was validated, so a DNS
 *  answer that changes in between cannot move the request elsewhere. The
 *  certificate is still checked against the real host name. */
export const pinnedPublicFetch: FetchLike = createPublicFetch((url, init, addresses) => {
  const address = addresses.find((ip) => !ip.includes(":")) ?? addresses[0];
  const target = new URL(url);
  target.hostname = address.includes(":") ? `[${address}]` : address;
  const headers = new Headers(init.headers);
  headers.set("host", url.host);
  return fetch(target, { ...init, headers, tls: { serverName: url.hostname } } as RequestInit);
});
