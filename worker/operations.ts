/**
 * Operations — the single source of truth, written once.
 *
 * Each operation's input schema, output schema, description, and handler live
 * here exactly once. The REST API (worker/api.ts → also emits /openapi.json) and
 * the MCP server (worker/registry.ts) are both projected from these — sharing
 * the Effect Schema directly rather than round-tripping through OpenAPI (lossless,
 * fully typed, since both transports are Effect).
 */
import { Effect, Schema } from "effect";
import { detect } from "../src/lib/detect.ts";
import { withVerifiedSurfaces } from "../src/lib/verified-discovery.ts";
import { discover, DiscoveryFailure, type ChatFn, type DiscoverEvent, type WebBackend } from "../src/lib/discover.ts";
import { naiveWeb } from "../src/lib/contextdev.ts";
import { Credential, CredentialType, DISCOVERY_VERSION, Surface } from "../src/lib/discovery-schema.ts";
import { canonicalDomain } from "../src/lib/domain-aliases.ts";
import { denylistEntry } from "../src/lib/catalog-denylist.ts";
import { isPlatformHost, registrableDomain } from "../src/lib/favicon.ts";
import { isPublicIp, resolveHost, type Resolve } from "../src/lib/public-fetch.ts";
import type { DiscoveryRun } from "./discovery-health.ts";
import { costUsd, RUN_LIMIT_USD, type Reserve } from "./mapping-budget.ts";

export const DetectParams = Schema.Struct({ domain: Schema.String });

export const DetectionResult = Schema.Struct({
  domain: Schema.String,
  found: Schema.Array(Schema.String),
  probed: Schema.optional(Schema.Array(Schema.String)),
  integrationsJson: Schema.optional(Schema.NullOr(Schema.Unknown)),
  apiCatalog: Schema.optional(Schema.Unknown),
  apiSchema: Schema.optional(Schema.Unknown),
  auth: Schema.optional(Schema.Unknown),
  mcp: Schema.Array(Schema.Unknown),
  agentCard: Schema.optional(Schema.Unknown),
  agentSkills: Schema.optional(Schema.Unknown),
  llmsTxt: Schema.optional(Schema.Struct({ url: Schema.String, content: Schema.String })),
  errors: Schema.Array(Schema.String),
});

export const DETECT_DESCRIPTION =
  "Detect a domain's agent-readiness: well-known manifests (integrations.json, api-catalog, MCP " +
  "server-card, agent-card, agent-skills, llms.txt) plus live capability " +
  "detection — MCP self-onboarding (DCR/CIMD) and the live OpenAPI schema.";

/** The detect handler, shared by REST and MCP. JSON-cleans the result so the
 * Schema.Unknown response encoder never sees an explicit `undefined` (not a
 * valid JSON value). */
export const runDetect = (domain: string): Effect.Effect<typeof DetectionResult.Type> =>
  Effect.promise(async () => {
    const canonical = canonicalDomain(domain);
    const refusal = invalidDomain(canonical) ?? (await addressRefusal(canonical));
    if (refusal) return { domain: canonical, found: [], mcp: [], errors: [refusal.message] };
    const r = await detect(canonical);
    return JSON.parse(JSON.stringify(r)) as typeof DetectionResult.Type;
  });

// ── discover: the LLM long-tail fallback ──────────────────────────────────────

export const DiscoverParams = Schema.Struct({ domain: Schema.String });

export const DiscoverResult = Schema.Struct({
  /** Payload schema version (v3) — readers dispatch on it, never shape-sniff. */
  version: Schema.Literal(DISCOVERY_VERSION),
  domain: Schema.String,
  /** The full deterministic detection result (always run first, seeds the agent). */
  detect: Schema.Unknown,
  /** One-line summary of the service's integration surface. */
  summary: Schema.optional(Schema.String),
  /** Plain factual description of what the service/product does. */
  description: Schema.optional(Schema.String),
  /** ISO timestamp this result was produced. */
  discoveredAt: Schema.String,
  /** Global credential registry, keyed by id — the CANONICAL Credential schema,
   * so /openapi.json and the MCP tool result publish the full annotated model. */
  credentials: Schema.optional(Schema.Record(Schema.String, Credential)),
  /** Typed surface inventory (http/graphql/mcp/cli), each with a stable slug
   * and auth entries referencing credentials. */
  surfaces: Schema.optional(Schema.Array(Surface)),
  /** Whether the LLM agent ran (false = no model binding available). */
  usedLlm: Schema.Boolean,
});

export const DISCOVER_DESCRIPTION =
  "Map a domain's complete public integration surface for agents — MCP servers, REST/OpenAPI, " +
  "GraphQL, CLIs, SDKs, webhooks — plus how to authenticate (per method: where to get the " +
  "credential and how to pass it). Runs deterministic detection first to seed authoritative " +
  "signals, then a bounded model-driven agent (web search, sitemap, JS-rendered scrape) maps the " +
  "rest. Returns pointers (spec/docs URLs), never parsed specs.";

/** The injected chat model (OpenAI tool-calling). Set by the Worker per isolate;
 * null in Bun/tests, where the agent is skipped. */
let chatFn: ChatFn | null = null;
export const setChat = (fn: ChatFn | null): void => {
  chatFn = fn;
};

/** What the Worker lets mapping cost. Null in Bun/tests: no limit. */
let reserve: Reserve | null = null;
export const setBudget = (fn: Reserve | null): void => {
  reserve = fn;
};

/** The day's or the total budget is used up. Not a fault, so it doesn't count as a failed run. */
export class MappingLimitReached extends Error {
  constructor() {
    super("Mapping has reached its limit for now. Please try again later.");
  }
}

/** The injected web backend (context.dev when a key is wired, else naive fetch).
 * Set by the Worker per isolate. */
let webBackend: WebBackend | null = null;
export const setWebBackend = (b: WebBackend): void => {
  webBackend = b;
};

/** Where the outcome of each agent run is reported. Set by the Worker, which
 * keeps it in KV so that an outage is visible from outside (/healthz). */
let reportRun: ((run: DiscoveryRun) => Promise<void>) | null = null;
export const setRunReporter = (fn: typeof reportRun): void => {
  reportRun = fn;
};

let resolve: Resolve = resolveHost;
export const setResolver = (fn: Resolve | null): void => {
  resolve = fn ?? resolveHost;
};

/** What a caller sees when a run fails. The cause goes to the operators. */
export const DiscoveryUnavailable = Schema.Struct({
  error: Schema.String.annotate({ description: "Why no result was produced. Nothing was stored." }),
});
export const DISCOVERY_UNAVAILABLE_MESSAGE = "Mapping isn't working right now. Nothing was saved. Please try again later.";

/** The engine's Credential.type is a free string (the model writes it);
 * the wire schema is the CredentialType enum. Coerce off-vocabulary → custom. */
const CRED_TYPES = new Set<string>(CredentialType.literals);
const coerceCredentials = (creds: Record<string, { type: string }> | undefined) => {
  if (!creds) return undefined;
  return Object.fromEntries(
    Object.entries(creds).map(([id, c]) => [id, { ...c, type: CRED_TYPES.has(c.type) ? c.type : "custom" }]),
  );
};

/** A surface's locator — the stable thing it points at, independent of its
 * display name. Used to carry slugs across re-discovery. */
type SlugSurface = {
  slug: string;
  type: string;
  url?: string;
  spec?: string;
  command?: string;
  packages?: readonly { identifier?: string }[];
};

/** HTTP surfaces key on their spec first: distinct APIs can share a base url,
 * and the spec is what tells them apart. (GraphQL's spec can be the literal
 * "introspection", so it keeps url-first.) */
export const locatorOf = (s: SlugSurface): string | undefined => {
  const loc =
    s.type === "cli" ? (s.command ?? s.packages?.[0]?.identifier) : s.type === "http" ? (s.spec ?? s.url) : (s.url ?? s.spec);
  return loc ? `${s.type}|${loc.toLowerCase()}` : undefined;
};

const urlKeyOf = (s: SlugSurface): string | undefined => (s.type !== "cli" && s.url ? `${s.type}|${s.url.toLowerCase()}` : undefined);

const countBy = (surfaces: readonly SlugSurface[], key: (s: SlugSurface) => string | undefined): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const s of surfaces) {
    const k = key(s);
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
};

/** Slug continuity: a fresh result's surface that matches a PRIOR surface by
 * locator keeps the prior slug, even if the model renamed it — /{domain}/{slug}/
 * links never break across re-runs. A surface whose locator changed (an HTTP
 * API that gained or lost a spec) falls back to its url, but only when exactly
 * one prior and one fresh surface have that url. Collisions re-suffix
 * deterministically. */
export function preserveSlugs<T extends SlugSurface>(surfaces: T[], prior: readonly SlugSurface[]): void {
  const bySlugLoc = new Map<string, string>();
  const byUrl = new Map<string, string>();
  for (const p of prior) {
    const loc = locatorOf(p);
    if (loc && p.slug) bySlugLoc.set(loc, p.slug);
    const urlKey = urlKeyOf(p);
    if (urlKey && p.slug) byUrl.set(urlKey, p.slug);
  }
  const priorUrlCount = countBy(prior, urlKeyOf);
  const freshUrlCount = countBy(surfaces, urlKeyOf);
  const taken = new Set<string>();
  for (const s of surfaces) {
    const loc = locatorOf(s);
    const urlKey = urlKeyOf(s);
    const unambiguousUrl = urlKey && priorUrlCount.get(urlKey) === 1 && freshUrlCount.get(urlKey) === 1;
    const inherited = (loc ? bySlugLoc.get(loc) : undefined) ?? (unambiguousUrl ? byUrl.get(urlKey) : undefined);
    let slug = inherited ?? s.slug;
    const base = slug || "surface";
    for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
    s.slug = slug;
    taken.add(slug);
  }
}

/** Flatten the engine's DiscoveryResult into the JSON-clean wire shape (v3:
 * versioned; a global credentials registry + a typed, slugged surfaces list). */
export const packDiscovery = (domain: string, detect: unknown, disc: Awaited<ReturnType<typeof discover>>, usedLlm: boolean) =>
  JSON.parse(
    JSON.stringify({
      version: DISCOVERY_VERSION,
      domain,
      detect,
      usedLlm,
      discoveredAt: new Date().toISOString(),
      ...withVerifiedSurfaces(domain, {
        summary: disc?.summary,
        description: disc?.description,
        credentials: coerceCredentials(disc?.credentials),
        surfaces: disc?.surfaces,
      }),
    }),
  );

type Refusal = { status: 400 | 403; reason: string; message: string };

/** A bare host name with a public suffix, and nothing else: no port, path,
 *  credentials or fragment, which would make the host we check differ from the
 *  host we request. */
export function invalidDomain(domain: string): Refusal | null {
  const refusal: Refusal = { status: 400, reason: "not-registrable", message: `${domain} is not a registrable domain` };
  if (/\s/.test(domain) || !registrableDomain(domain)) return refusal;
  try {
    const url = new URL(`https://${domain}`);
    return url.href === `https://${url.hostname}/` && !domain.includes("/") ? null : refusal;
  } catch {
    return refusal;
  }
}

/** Validate the address before mapping: the domain has to exist, and to point
 *  at the public internet. Rejects when DNS could not be asked. */
export async function addressRefusal(domain: string): Promise<Refusal | null> {
  const { exists, addresses } = await resolve(domain);
  if (!exists) return { status: 400, reason: "no-such-domain", message: `${domain} does not exist` };
  if (!addresses.every(isPublicIp)) return { status: 400, reason: "not-public", message: `${domain} is not a public address` };
  return null;
}

/** Why a domain may not become a catalog record, if it may not. A platform host
 *  (`*.vercel.app`, `*.run.app`) is someone's deployment rather than a service,
 *  a denylisted domain was rejected on purpose, and a bare label or an IP
 *  literal is not a domain at all. Every path that runs or stores discovery
 *  asks this first — the discovery button is public. */
export function discoveryRefusal(domain: string): Refusal | null {
  const denied = denylistEntry(domain);
  if (denied) return { status: 403, reason: "denylisted", message: denied.reason };
  const invalid = invalidDomain(domain);
  if (invalid) return invalid;
  if (isPlatformHost(domain)) {
    return {
      status: 400,
      reason: "junk-host",
      message:
        "this host is not a catalog domain \u2014 it is an application-hosting platform, a deployment host, or a test name",
    };
  }
  return null;
}

/** A refused domain still answers in the result shape, with the reason as the
 *  summary and nothing published. */
const packRefusal = (domain: string, message: string) =>
  JSON.parse(
    JSON.stringify({
      version: DISCOVERY_VERSION,
      domain,
      detect: null,
      usedLlm: false,
      discoveredAt: new Date().toISOString(),
      summary: message,
      credentials: {},
      surfaces: [],
    }),
  );

/** Run the agent on a reserved share of the budget, and account for what its
 * model calls really cost, also when it fails. */
async function withinBudget<T>(chat: ChatFn, run: (chat: ChatFn) => Promise<T>): Promise<T> {
  if (!reserve) return run(chat);
  const reservation = await reserve();
  if (!reservation) throw new MappingLimitReached();
  let spent = 0;
  try {
    return await run((messages, tools) => {
      if (spent >= RUN_LIMIT_USD) throw new DiscoveryFailure("model", `the run cost more than $${RUN_LIMIT_USD}`);
      return chat(messages, tools, (usage) => {
        spent += costUsd(usage);
        return spent < RUN_LIMIT_USD;
      });
    });
  } finally {
    // An unsettled reservation only makes the limits stricter.
    await reservation.settle(spent).catch((error) => console.error(`mapping budget not settled: ${error instanceof Error ? error.message : String(error)}`));
  }
}

/** Detection, then the agent. A run that fails throws a DiscoveryFailure: a
 * failure packed as an empty result is indistinguishable from "this service has
 * no integrations", and gets stored and served as one. */
async function mapDomain(domain: string, emit?: (event: DiscoverEvent) => void): Promise<typeof DiscoverResult.Type> {
  const canonical = canonicalDomain(domain);
  emit?.({ kind: "progress", message: "Checking well-known endpoints…" });
  try {
    const refusal = discoveryRefusal(canonical) ?? (await addressRefusal(canonical));
    if (refusal) return packRefusal(canonical, refusal.message);
    const d = await detect(canonical);
    emit?.({ kind: "progress", message: d.found.length ? `Detected: ${d.found.join(", ")}` : "No standard signals — searching" });
    // No model wired at all (the MCP Durable Object, scripts, tests): detection
    // only, which `usedLlm: false` says. The Worker always wires one.
    if (!chatFn) return packDiscovery(d.domain, d, null, false);
    const disc = await withinBudget(chatFn, (chat) => discover(d.domain, d, chat, webBackend ?? naiveWeb(), emit));
    await reportRun?.({ ok: true });
    return packDiscovery(d.domain, d, disc, true);
  } catch (error) {
    if (error instanceof MappingLimitReached) throw error;
    const failure =
      error instanceof DiscoveryFailure
        ? { source: error.source, detail: error.detail, permanent: error.permanent }
        : { source: "internal" as const, detail: error instanceof Error ? error.message : String(error), permanent: false };
    await reportRun?.({ ok: false, ...failure });
    throw error;
  }
}

/** The discover handler, shared by REST and MCP. Detect-first to seed the agent
 * with authoritative signals; the model then drives its own discovery trajectory. */
export const runDiscover = (domain: string): Effect.Effect<typeof DiscoverResult.Type, typeof DiscoveryUnavailable.Type> =>
  Effect.tryPromise({
    try: () => mapDomain(domain),
    catch: (error) => ({ error: error instanceof MappingLimitReached ? error.message : DISCOVERY_UNAVAILABLE_MESSAGE }),
  });

/** Same pipeline as runDiscover, but emits events as it goes — status `progress`
 * plus `credential`/`surface` partials the moment the agent records each. Used by
 * the Worker's SSE stream endpoint; returns the JSON-clean result so the stream
 * can also warm the edge cache. */
export const discoverWithProgress = (domain: string, emit: (event: DiscoverEvent) => void): Promise<typeof DiscoverResult.Type> =>
  mapDomain(domain, emit);
