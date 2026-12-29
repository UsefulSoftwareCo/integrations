#!/usr/bin/env bun
/**
 * Probes every catalogued MCP endpoint and records whether it answers like an
 * MCP server.
 *
 * WHY THIS EXISTS. A large share of MCP surfaces reached the catalog from LLM
 * discovery, which is happy to assert that a service runs a server at
 * `https://<domain>/mcp` because that is the common convention. 150 catalogued
 * endpoints have exactly that shape and none carry a verification basis. They
 * cannot be judged by inspection — probing shows the guess is right far more
 * often than it looks: `logging.googleapis.com/mcp` and
 * `orgpolicy.googleapis.com/mcp` return valid initialize results, while
 * `gmail.googleapis.com/mcp` 404s. Only the wire can tell them apart.
 *
 * The verdicts are conservative on purpose. A dead endpoint is one the network
 * positively denies (404/410, unknown host, refused connection). Anything
 * ambiguous — a timeout, a 5xx, a proxy error — is `unknown` and changes
 * nothing, because a service being down for a minute is not evidence that it
 * does not exist. Only `dead` removes a record.
 *
 * Output: output/mcp-endpoints.json, tracked like the other slow network caches
 * (output/tools, output/favicons.json). `normalize.ts` reads it; nothing here
 * runs at build time.
 *
 * Endpoints come from BOTH catalogues: the normalized feeds
 * (output/mcp.json) and the per-domain repo tree (domains/). The tree was
 * missing before, so every MCP surface that only ever arrived through
 * discovery — including 31 claiming `authStatus: "none"` — had never been
 * probed at all, and their public-access claim rested on nothing.
 *
 * Usage:
 *   bun run scripts/verify-mcp-endpoints.ts            # probe everything
 *   bun run scripts/verify-mcp-endpoints.ts --stale 30 # only re-probe entries older than 30 days
 *   bun run scripts/verify-mcp-endpoints.ts --url <endpoint> [--url <endpoint> …] # probe just these
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { AddressRefused, pinnedPublicFetch } from "../src/lib/public-fetch.ts";
import { readDomainCatalogTree } from "./batch/discovered-catalog.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = join(ROOT, "output");
const CACHE = join(OUTPUT, "mcp-endpoints.json");

const CONCURRENCY = 24;
const TIMEOUT_MS = 12_000;

export type EndpointStatus = "live" | "auth" | "dead" | "unknown";

export interface EndpointVerdict {
  readonly status: EndpointStatus;
  /** Short human reason, for auditing a verdict without re-probing. */
  readonly detail: string;
  /** Set when the endpoint publishes RFC 9728 protected-resource metadata that
   *  names an authorization server: the server is OAuth-protected, whatever
   *  the status of its unauthenticated `initialize`. Absent means "not seen",
   *  never "not OAuth". */
  readonly oauth?: true;
  readonly checkedAt: string;
}

interface Cache {
  readonly checkedAt: string;
  readonly endpoints: Record<string, EndpointVerdict>;
}

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "integrations.sh-verify", version: "1" },
  },
});

/** An MCP server answers `initialize` with a JSON-RPC result carrying a
 *  protocol version — over plain JSON or as an SSE `data:` frame. */
const looksLikeMcp = (body: string): boolean => {
  const payloads = body.includes("data:")
    ? body
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
    : [body];
  for (const payload of payloads) {
    // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: JSON.parse reports malformed input by throwing
    try {
      const parsed = JSON.parse(payload) as { result?: { protocolVersion?: unknown } };
      if (parsed?.result?.protocolVersion !== undefined) return true;
    } catch {
      continue;
    }
  }
  return false;
};

const fetchJson = async (url: string, init?: RequestInit): Promise<unknown> => {
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: fetch and JSON.parse report failure by throwing
  try {
    const response = await pinnedPublicFetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
};

/** Whether the endpoint publishes RFC 9728 protected-resource metadata naming
 *  an authorization server. The URL comes from the `WWW-Authenticate`
 *  `resource_metadata` parameter when the server sent one, else from the
 *  well-known path derived from the endpoint, with the endpoint's path first
 *  and the bare origin second. */
const declaresOAuth = async (url: string, status: EndpointStatus, wwwAuthenticate: string | null): Promise<boolean> => {
  const advertised = wwwAuthenticate?.match(/resource_metadata="([^"]+)"/)?.[1];
  const parsed = new URL(url);
  const path = parsed.pathname === "/" ? "" : parsed.pathname;
  const candidates = [
    ...(advertised ? [advertised] : []),
    `${parsed.origin}/.well-known/oauth-protected-resource${path}`,
    // Metadata for the whole origin may describe another API on the host, so it
    // counts only for a server that did ask for credentials.
    ...(status === "auth" ? [`${parsed.origin}/.well-known/oauth-protected-resource`] : []),
  ];
  for (const candidate of candidates) {
    const metadata = (await fetchJson(candidate)) as { authorization_servers?: unknown } | undefined;
    if (Array.isArray(metadata?.authorization_servers) && metadata.authorization_servers.length > 0) return true;
  }
  return false;
};

const verdictFor = async (url: string): Promise<EndpointVerdict> => {
  const { verdict, wwwAuthenticate } = await initializeVerdict(url);
  if (verdict.status !== "auth" && verdict.status !== "live") return verdict;
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: a malformed catalogued URL must not abort the run
  try {
    return (await declaresOAuth(url, verdict.status, wwwAuthenticate)) ? { ...verdict, oauth: true } : verdict;
  } catch {
    return verdict;
  }
};

const initializeVerdict = async (
  url: string,
): Promise<{ verdict: EndpointVerdict; wwwAuthenticate: string | null }> => {
  const checkedAt = new Date().toISOString();
  const response = await (async () => {
    // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: fetch reports transport failure by rejecting
    try {
      return await pinnedPublicFetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: INITIALIZE,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "follow",
      });
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  })();

  if (response instanceof Error) {
    const message = response.message.toLowerCase();
    // A host that does not resolve, is not a public address, or refuses the
    // connection outright, is a positive denial. A timeout is not.
    const denied =
      response instanceof AddressRefused ||
      message.includes("dns") ||
      message.includes("getaddrinfo") ||
      message.includes("enotfound") ||
      message.includes("unable to connect") ||
      message.includes("econnrefused") ||
      message.includes("certificate");
    return {
      verdict: { status: denied ? "dead" : "unknown", detail: response.message.slice(0, 140), checkedAt },
      wwwAuthenticate: null,
    };
  }

  // A server that demands credentials is a server.
  if (response.status === 401 || response.status === 403) {
    return {
      verdict: { status: "auth", detail: `HTTP ${response.status}`, checkedAt },
      wwwAuthenticate: response.headers.get("www-authenticate"),
    };
  }
  if (response.status === 404 || response.status === 410) {
    return { verdict: { status: "dead", detail: `HTTP ${response.status}`, checkedAt }, wwwAuthenticate: null };
  }
  if (!response.ok) {
    return { verdict: { status: "unknown", detail: `HTTP ${response.status}`, checkedAt }, wwwAuthenticate: null };
  }

  const body = await (async () => {
    // oxlint-disable-next-line executor/no-try-catch-or-throw -- boundary: body read can fail mid-stream
    try {
      return await response.text();
    } catch {
      return "";
    }
  })();
  if (looksLikeMcp(body)) {
    return {
      verdict: { status: "live", detail: `HTTP ${response.status}, initialize ok`, checkedAt },
      wwwAuthenticate: null,
    };
  }
  // 200 is not proof: an API gateway will happily return its own JSON for an
  // unrouted path. Without an initialize result this is not an MCP server, but
  // it answered, so call it unknown rather than dead.
  return {
    verdict: { status: "unknown", detail: `HTTP ${response.status}, no initialize result`, checkedAt },
    wwwAuthenticate: null,
  };
};

const addUrl = (urls: Set<string>, value: string | undefined): void => {
  const url = value?.trim();
  if (url && /^https?:\/\//i.test(url)) urls.add(url);
};

/** Normalized feeds. Generated by `bun run normalize`; absent on a fresh
 *  checkout, which is fine — the repo tree below is the tracked source. */
const endpointsFromFeeds = (urls: Set<string>): number => {
  const path = join(OUTPUT, "mcp.json");
  if (!existsSync(path)) {
    console.warn("output/mcp.json is missing — probing the domains/ tree only. Run `bun run normalize` to include the feeds.");
    return 0;
  }
  const records = JSON.parse(readFileSync(path, "utf8")) as { mcp?: { remoteUrl?: string } }[];
  const before = urls.size;
  for (const record of records) addUrl(urls, record.mcp?.remoteUrl);
  return urls.size - before;
};

/** The per-domain repo tree — the catalogue the site's domain and surface
 *  pages render from. */
const endpointsFromDomainTree = (urls: Set<string>): number => {
  const before = urls.size;
  for (const domain of readDomainCatalogTree().domains) {
    for (const surface of domain.surfaces ?? []) {
      if (surface.type === "mcp") addUrl(urls, surface.url);
    }
  }
  return urls.size - before;
};

const endpointsFromCatalog = (): string[] => {
  const only = process.argv.flatMap((arg, i, argv) => (arg === "--url" && argv[i + 1] ? [argv[i + 1]!] : []));
  if (only.length > 0) return only;
  const urls = new Set<string>();
  const fromFeeds = endpointsFromFeeds(urls);
  const fromTree = endpointsFromDomainTree(urls);
  console.log(`endpoints: ${fromFeeds} from output/mcp.json, ${fromTree} more from domains/`);
  if (urls.size === 0) {
    console.error("no MCP endpoints found in output/mcp.json or domains/.");
    process.exit(1);
  }
  return [...urls].sort();
};

const readCache = (): Cache =>
  existsSync(CACHE)
    ? (JSON.parse(readFileSync(CACHE, "utf8")) as Cache)
    : { checkedAt: "", endpoints: {} };

async function main(): Promise<void> {
  const staleArg = process.argv.indexOf("--stale");
  const staleDays = staleArg >= 0 ? Number(process.argv[staleArg + 1] ?? "0") : 0;
  const staleBefore =
    staleDays > 0 ? Date.now() - staleDays * 24 * 60 * 60 * 1000 : Number.POSITIVE_INFINITY;

  const previous = readCache();
  const urls = endpointsFromCatalog();
  const todo = urls.filter((url) => {
    if (process.argv.includes("--url")) return true;
    const seen = previous.endpoints[url];
    if (!seen) return true;
    return Date.parse(seen.checkedAt) < staleBefore;
  });

  console.log(`${urls.length} catalogued endpoints, ${todo.length} to probe`);
  const endpoints: Record<string, EndpointVerdict> = { ...previous.endpoints };
  let done = 0;

  const queue = [...todo];
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    for (let url = queue.pop(); url !== undefined; url = queue.pop()) {
      endpoints[url] = await verdictFor(url);
      done++;
      if (done % 100 === 0) console.log(`  ${done}/${todo.length}`);
    }
  });
  await Promise.all(workers);

  mkdirSync(OUTPUT, { recursive: true });
  const ordered = Object.fromEntries(Object.entries(endpoints).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(
    CACHE,
    JSON.stringify({ checkedAt: new Date().toISOString(), endpoints: ordered }, null, 2) + "\n",
  );

  const tally: Record<string, number> = {};
  for (const verdict of Object.values(ordered)) {
    tally[verdict.status] = (tally[verdict.status] ?? 0) + 1;
  }
  console.log("verdicts:", tally);
}

await main();
