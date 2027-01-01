/**
 * Custom Worker entry. Owns the non-page transports — the MCP Durable Object
 * route, the first-party analytics proxy, the Effect HttpApi (detect/discover +
 * /openapi.json) with its edge cache, and the discovery SSE stream — then hands
 * everything else to Astro. Every HTML page, prerendered or on-demand, renders
 * through the Astro app (src/pages/*), so there is exactly one page pipeline.
 *
 * The Astro Cloudflare adapter calls `createExports(manifest)` and re-exports
 * what it returns — `default` (the fetch handler) plus the names listed in
 * astro.config.mjs `workerEntryPoint.namedExports` (the Durable Object class).
 */
import type { SSRManifest } from "astro";
import { App } from "astro/app";
import { handle } from "@astrojs/cloudflare/handler";
import resvgWasmModule from "@resvg/resvg-wasm/index_bg.wasm?module";
import yogaWasmModule from "satori/yoga.wasm?module";
import { apiContext, apiHandler } from "./api.ts";
import { canonicalRedirect } from "./canonical.ts";
import { correctSurfaces, discoveryDoc, discoveryKvGet } from "./discovery-doc.ts";
import { apiJsonWithLiveIndex, domainsJsonWithLiveIndex, upsertLiveIndex } from "./live-index.ts";
import {
  addressRefusal,
  DISCOVERY_UNAVAILABLE_MESSAGE,
  discoverWithProgress,
  discoveryRefusal,
  invalidDomain,
  MappingLimitReached,
  preserveSlugs,
  setBudget,
  setChat,
  setRunReporter,
  setWebBackend,
} from "./operations.ts";
import { discoveryHealth, recordRun } from "./discovery-health.ts";
import { mappingBudget } from "./mapping-budget.ts";
import { openAiChat } from "./openai.ts";
import { mcpServer, wellKnownDocument, wireOwnSite } from "./own-site.ts";
import { contextWeb, naiveWeb } from "../src/lib/contextdev.ts";
import { isDenylisted } from "../src/lib/catalog-denylist.ts";
import { DOMAIN_ALIASES, canonicalDomain } from "../src/lib/domain-aliases.ts";
import { isJunkDomain, logoHost, registrableDomain } from "../src/lib/favicon.ts";
import { renderOgPng, type OgFonts, type OgImageData, type OgInput } from "../src/lib/og.tsx";
import { domainFromUrlPath, pageWithoutWww } from "../src/lib/domain-input.ts";
import type { Surface } from "../src/lib/surface-view.ts";
import type { Credential } from "../src/lib/surface-view.ts";
import { DiscoveryFailure } from "../src/lib/discover.ts";
import type { EdgeCaches, Env, ExecutionContext } from "./env.ts";
import { McpDurableObject } from "./mcp-do.ts";

// Bump when detect/discover output shape or logic changes, so the edge Cache API
// (which survives deploys) stops serving results produced by the old code.
const CACHE_VERSION = "25"; // 25: server cards are read in every published layout
const API_JSON_CACHE_VERSION = "1";

// The discovery-loop model. gpt-5.4 drives the agentic tool-calling loop
// (search/sitemap/scrape/report). (Note: gpt-5.x rejects `reasoning_effort`
// alongside function tools here, so we don't set it.)
const OPENAI_MODEL = "gpt-5.4";

// Spend cap: worker/mapping-budget.ts bounds a day and the total; the limit on the
// OpenAI project bounds a month. Change the prices there with the model here.
// To route through Cloudflare AI Gateway instead, point this at the gateway's
// OpenAI endpoint (needs "Authenticated Gateway" off, or a cf-aig-authorization token):
//   `https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/openai/chat/completions`
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const ogRuntime = { yoga: yogaWasmModule, resvg: resvgWasmModule };

/** Wire the discovery loop's chat model + web backend to env bindings. `env` is
 * stable per isolate, so setting these each request is idempotent. */
function wireAi(env: Env): void {
  setRunReporter((run) => recordRun(env, run));
  setBudget(mappingBudget(env));
  setWebBackend(env.CONTEXT_DEV_API_KEY ? contextWeb(env.CONTEXT_DEV_API_KEY) : naiveWeb());
  setChat(
    env.OPENAI_API_KEY
      ? openAiChat(env.OPENAI_API_KEY, OPENAI_MODEL, OPENAI_URL)
      : async () => {
          throw new DiscoveryFailure("model", "no OPENAI_API_KEY configured", true);
        },
  );
}

async function persistDiscovery(env: Env, result: { domain?: string; surfaces?: readonly unknown[]; summary?: unknown; discoveredAt?: string; usedLlm?: boolean }, model: string): Promise<void> {
  if (!result.domain) return;
  // Detection without the agent is not a mapped service.
  if (!result.usedLlm) return;
  // Defense in depth: the stream route already refuses these, but nothing that
  // writes a durable record may take a host on trust.
  if (discoveryRefusal(canonicalDomain(result.domain))) return;
  // Keep the result's own generation timestamp: the cache-hit backfill also
  // lands here, and stamping `now` would relabel a day-old cached result as
  // fresh — hiding the regenerate affordance for another staleness window.
  const discoveredAt = result.discoveredAt ?? new Date().toISOString();
  await Promise.all([
    env.DISCOVERY.put(canonicalDomain(result.domain), JSON.stringify({ result, discoveredAt, model })),
    upsertLiveIndex(env, result, discoveredAt),
  ]);
}

let ogFontsPromise: Promise<OgFonts> | null = null;
const assetBuffer = async (env: Env, origin: string, path: string): Promise<ArrayBuffer> => {
  const res = await env.ASSETS.fetch(`${origin}${path}`);
  if (!res.ok) throw new Error(`missing asset: ${path}`);
  return res.arrayBuffer();
};

function ogFonts(env: Env, origin: string): Promise<OgFonts> {
  ogFontsPromise ??= Promise.all([
    assetBuffer(env, origin, "/fonts/geist-400.woff"),
    assetBuffer(env, origin, "/fonts/geist-500.woff"),
    assetBuffer(env, origin, "/fonts/geist-600.woff"),
    assetBuffer(env, origin, "/fonts/geist-mono-400.woff"),
    assetBuffer(env, origin, "/fonts/geist-mono-500.woff"),
    assetBuffer(env, origin, "/fonts/geist-mono-600.woff"),
  ]).then(([geist400, geist500, geist600, mono400, mono500, mono600]) => ({
    geist400,
    geist500,
    geist600,
    mono400,
    mono500,
    mono600,
  }));
  return ogFontsPromise;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const LOGO_TIMEOUT_MS = 5000;

/** A domain's logo from context.dev Logo Link, falling back to Google's favicon
 * service when the client id is missing or the upstream errors. Null when
 * neither has one. */
async function fetchLogo(env: Env, domain: string, size: number, theme: string | null = null): Promise<Response | null> {
  const isImage = (r: Response | null): r is Response =>
    !!r?.ok && (r.headers.get("content-type") ?? "").toLowerCase().startsWith("image/");
  if (env.CONTEXT_DEV_LOGO_CLIENT_ID) {
    const logoLink = new URL("https://logos.context.dev/");
    logoLink.searchParams.set("publicClientId", env.CONTEXT_DEV_LOGO_CLIENT_ID);
    logoLink.searchParams.set("domain", domain);
    if (theme === "light" || theme === "dark") logoLink.searchParams.set("theme", theme);
    const logo = await fetch(logoLink, {
      // Access to the client id is referrer-restricted; identify as the site.
      headers: { referer: "https://integrations.sh/" },
      // Logo Link serves originals (2048px PNGs for some brands) — have
      // Cloudflare downscale to the requested size. Ignored (originals pass
      // through) when the zone doesn't have Image Resizing.
      cf: { image: { width: size, height: size, fit: "scale-down" } },
      signal: AbortSignal.timeout(LOGO_TIMEOUT_MS),
    } as RequestInit).catch(() => null);
    if (isImage(logo)) return logo;
  }
  const favicon = await fetch(`https://www.google.com/s2/favicons?domain=${domain}&sz=${size}`, {
    signal: AbortSignal.timeout(LOGO_TIMEOUT_MS),
  }).catch(() => null);
  return isImage(favicon) ? favicon : null;
}

async function faviconData(env: Env, domain: string): Promise<OgImageData | null> {
  const res = await fetchLogo(env, domain, 128);
  if (!res) return null;
  const contentType = res.headers.get("content-type")!;
  const bytes = await res.arrayBuffer().then((buffer) => new Uint8Array(buffer), () => null);
  if (!bytes) return null;
  return { contentType, dataUri: `data:${contentType};base64,${bytesToBase64(bytes)}` };
}

async function ogResponse(request: Request, env: Env, ctx: ExecutionContext, cacheVersion: string): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  const meta = ogMeta(url);
  if (!meta) return null;
  const started = Date.now();
  const cache = (caches as unknown as EdgeCaches).default;
  const keyUrl = new URL(url.origin + url.pathname);
  keyUrl.searchParams.set("__cv", cacheVersion);
  const cacheKey = new Request(keyUrl.toString(), { method: "GET" });
  const cached = await cache.match(cacheKey);
  if (cached) {
    track(env, ctx, request, "og_render", {
      kind: meta.kind,
      ...(meta.domain && { domain: meta.domain }),
      status: cached.status,
      duration_ms: Date.now() - started,
      cache_hit: true,
    });
    return cached;
  }

  const png = async () => {
    const fonts = await ogFonts(env, url.origin);
    if (url.pathname === "/og.png") {
      return renderOgPng({ kind: "home" }, fonts, ogRuntime);
    }

    const match = /^\/og\/([^/]+)(?:\/([^/]+))?\.png$/.exec(url.pathname);
    if (!match) return null;
    const domain = registrableDomain(decodeURIComponent(match[1]).trim().toLowerCase());
    if (!domain) return null;
    const doc = await discoveryDoc(env, url.origin, domain);
    if (!doc || !Array.isArray(doc.surfaces)) return null;

    // A logo the renderer can't read must not cost the whole card.
    const render = (card: (favicon: OgImageData | null) => OgInput) =>
      faviconData(env, domain).then((favicon) =>
        renderOgPng(card(favicon), fonts, ogRuntime).catch((error) => {
          if (!favicon) throw error;
          return renderOgPng(card(null), fonts, ogRuntime);
        }),
      );
    const slug = match[2] ? decodeURIComponent(match[2]) : "";
    if (!slug) {
      return render((favicon) => ({ kind: "domain", domain, doc, favicon }));
    }

    const surface = doc.surfaces.find((s) => s.slug === slug);
    if (!surface) return null;
    return render((favicon) => ({
      kind: "surface",
      domain,
      surface,
      credentials: (doc.credentials ?? {}) as Record<string, Credential>,
      favicon,
    }));
  };

  const body = await png();
  if (!body) {
    track(env, ctx, request, "og_render", {
      kind: meta.kind,
      ...(meta.domain && { domain: meta.domain }),
      status: 404,
      duration_ms: Date.now() - started,
      cache_hit: false,
    });
    return new Response(null, { status: 404 });
  }
  const bodyBuffer = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
  const cacheable = new Response(bodyBuffer, {
    headers: {
      "content-type": "image/png",
      "cache-control": "public, max-age=86400",
    },
  });
  ctx.waitUntil(cache.put(cacheKey, cacheable.clone()));
  track(env, ctx, request, "og_render", {
    kind: meta.kind,
    ...(meta.domain && { domain: meta.domain }),
    status: 200,
    duration_ms: Date.now() - started,
    cache_hit: false,
  });
  if (request.method === "HEAD") {
    return new Response(null, { headers: cacheable.headers });
  }
  return cacheable;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", ...headers },
  });

const truncate = (s: string, max: number) => (s.length <= max ? s : s.slice(0, max));

function apiEndpoint(pathname: string): string | undefined {
  if (pathname === "/openapi.json") return "openapi";
  const m = /^\/api\/[^/]+\/(detect|discover|surface)\/?$/.exec(pathname);
  return m?.[1];
}

async function mcpRequestMeta(request: Request): Promise<{ method?: string; tool?: string }> {
  if (request.method !== "POST") return {};
  try {
    const body = (await request.clone().json()) as { method?: string; params?: { name?: string } };
    const method = typeof body.method === "string" ? body.method : undefined;
    const tool = method === "tools/call" && typeof body.params?.name === "string" ? body.params.name : undefined;
    return { ...(method && { method }), ...(tool && { tool }) };
  } catch {
    return {};
  }
}

function ogMeta(url: URL): { kind: "home" | "domain" | "surface"; domain?: string } | null {
  if (url.pathname === "/og.png") return { kind: "home" };
  const match = /^\/og\/([^/]+)(?:\/([^/]+))?\.png$/.exec(url.pathname);
  if (!match) return null;
  const domain = registrableDomain(decodeURIComponent(match[1]).trim().toLowerCase());
  if (!domain) return null;
  return match[2] ? { kind: "surface", domain } : { kind: "domain", domain };
}

function discoveryCounts(result: {
  surfaces?: readonly unknown[] | unknown[];
  credentials?: Readonly<Record<string, unknown>> | Record<string, unknown>;
  usedLlm?: boolean;
}) {
  return {
    surfaces_count: Array.isArray(result.surfaces) ? result.surfaces.length : 0,
    credentials_count: result.credentials ? Object.keys(result.credentials).length : 0,
    used_llm: !!result.usedLlm,
  };
}

/** Drop SDK-as-`cli` surfaces from a stored-discovery KV envelope's JSON string,
 * so the /api/{domain}/discovery endpoint matches the rendered pages. Serves the
 * value unchanged if it doesn't parse into the expected shape. */
/** The stored-discovery JSON, corrected the way the pages correct it: client
 *  SDKs mis-typed as `cli` dropped, and the MCP probe verdicts applied (dead
 *  endpoints dropped, unverified `none` claims downgraded). Without this the
 *  API and the rendered page disagree about the same record. */
function correctStored(raw: string): string {
  try {
    const envelope = JSON.parse(raw) as { result?: { surfaces?: Surface[] } };
    if (envelope.result?.surfaces?.length) {
      envelope.result = correctSurfaces({ ...envelope.result, surfaces: envelope.result.surfaces });
      return JSON.stringify(envelope);
    }
  } catch {
    /* malformed — serve as-is */
  }
  return raw;
}

async function healthz(env: Env): Promise<Response> {
  const kv = await Promise.race([
    env.DISCOVERY.get("stripe.com"),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 2000)),
  ])
    .then(() => "ok" as const)
    .catch(() => "slow" as const);
  const body: Record<string, unknown> = { ok: true, version: CACHE_VERSION };
  if (kv === "slow") body.kv = "slow";
  else body.discovery = await discoveryHealth(env);
  return json(body, 200, { "cache-control": "no-store" });
}

const TRAILING_SLASH_SKIP_PREFIXES = ["/api/", "/og/", "/_i/", "/logo/"];

async function trailingSlashRedirect(request: Request, url: URL, env: Env): Promise<Response | null> {
  if (request.method !== "GET" || url.pathname.endsWith("/")) return null;
  if (TRAILING_SLASH_SKIP_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 1 || segments.length > 2) return null;
  // Page paths here are /{domain} and /{domain}/{slug} — the first segment is
  // dotted (gitlab.com), so "dot = file" is wrong. A path is page-like when
  // its first segment parses as a registrable domain and its last segment
  // isn't a file (no dot, or the whole segment IS the domain).
  const first = segments[0];
  const last = segments[segments.length - 1];
  if (!registrableDomain(first)) return null;
  if (last !== first && last.includes(".")) return null;
  // A prerendered file can still look like a domain page — /skill.md parses
  // as a registrable .md domain. If the exact path is a built asset, let the
  // normal asset flow serve it instead of redirecting into a 404. redirect:
  // "manual" so the binding's own trailing-slash redirect for directory-style
  // pages (/gitlab.com → /gitlab.com/) isn't followed and counted as a hit.
  const asset = await env.ASSETS.fetch(new Request(url.origin + url.pathname, { redirect: "manual" }));
  if (asset.ok) return null;
  const target = new URL(url);
  target.pathname = `${url.pathname}/`;
  return Response.redirect(target.toString(), 301);
}

function aliasDomainRedirect(request: Request, url: URL): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  const discMatch = /^\/disc\/([^/]+)\.json$/.exec(url.pathname);
  if (discMatch) {
    const alias = decodeURIComponent(discMatch[1]).trim().toLowerCase();
    const canonical = canonicalDomain(alias);
    if (DOMAIN_ALIASES[alias] && canonical !== alias) {
      const target = new URL(url);
      target.pathname = `/disc/${encodeURIComponent(canonical)}.json`;
      return Response.redirect(target.toString(), 301);
    }
  }

  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const first = decodeURIComponent(segments[0]).trim().toLowerCase();
  const canonical = canonicalDomain(first);
  if (!DOMAIN_ALIASES[first] || canonical === first) return null;

  const rest = segments.slice(1).join("/");
  const trailing = url.pathname.endsWith("/") ? "/" : "";
  const target = new URL(url);
  target.pathname = `/${encodeURIComponent(canonical)}${rest ? `/${rest}${trailing}` : trailing}`;
  return Response.redirect(target.toString(), 301);
}

/** Fire-and-forget server-side PostHog capture. Browser pageviews come from
 * posthog-js (src/lib/analytics.ts); this covers the callers that never run
 * JS — agents fetching data files, MCP clients, and direct API users.
 * `apiKeys` routes the event to one or more projects (executor heartbeat is
 * dual-sent: the executor project owns the DAU series, the integrations
 * project keeps the site-traffic view). */
function track(env: Env, ctx: ExecutionContext, request: Request, event: string, properties: Record<string, unknown> = {}, apiKeys?: Array<string | undefined>): void {
  const keys = [...new Set((apiKeys ?? [env.POSTHOG_KEY]).filter((k): k is string => !!k))];
  if (keys.length === 0) return;
  const body = {
    event,
    distinct_id: request.headers.get("cf-connecting-ip") || "unknown",
    properties: {
      $process_person_profile: false,
      user_agent: request.headers.get("user-agent") || "unknown",
      country: request.headers.get("cf-ipcountry") || "unknown",
      path: new URL(request.url).pathname,
      ...properties,
    },
  };
  for (const api_key of keys) {
    ctx.waitUntil(
      fetch("https://us.i.posthog.com/i/v0/e/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key, ...body }),
      }).catch(() => {}),
    );
  }
}

export function createExports(manifest: SSRManifest) {
  const app = new App(manifest);

  const fetchHandler = async (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => {
    try {
      const response = await handleRequest(request, env, ctx, manifest, app);
      if (response.status !== 404 || (request.method !== "GET" && request.method !== "HEAD")) return response;
      const target = new URL(request.url);
      const path = pageWithoutWww(target.pathname);
      if (!path) return response;
      target.pathname = path;
      return Response.redirect(target.toString(), 302);
    } catch (err) {
      const message = truncate(err instanceof Error ? err.message : String(err), 200);
      const stack = truncate(err instanceof Error ? (err.stack ?? "") : "", 300);
      track(env, ctx, request, "worker_exception", { message, stack });
      throw err;
    }
  };

  return { default: { fetch: fetchHandler }, McpDurableObject };
}

async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  manifest: SSRManifest,
  app: App,
): Promise<Response> {
    const url = new URL(request.url);
    // Host canonicalization: www / workers.dev serve 301s to the apex
    // (except /healthz, which monitors may hit on any host).
    const canonical = canonicalRedirect(request);
    if (canonical) return canonical;
    const urlDomain = domainFromUrlPath(url.pathname);
    if (urlDomain && (request.method === "GET" || request.method === "HEAD")) {
      const target = new URL(url);
      target.pathname = `/${encodeURIComponent(canonicalDomain(urlDomain))}/`;
      return Response.redirect(target.toString(), 301);
    }
    const aliasRedirect = aliasDomainRedirect(request, url);
    if (aliasRedirect) return aliasRedirect;
    wireAi(env);
    wireOwnSite(env);

    // First-party analytics proxy — posthog-js points api_host here (see
    // src/lib/analytics.ts), so ingestion is same-origin and survives tracker
    // blocklists. Static assets (array.js) come from the assets host;
    // everything else goes to ingestion. Pass the client IP through so PostHog
    // geolocates the visitor rather than the Cloudflare edge.
    if (url.pathname.startsWith("/_i/")) {
      const upstream = url.pathname.startsWith("/_i/static/")
        ? "https://us-assets.i.posthog.com"
        : "https://us.i.posthog.com";
      const target = new URL(url.pathname.slice(3) + url.search, upstream);
      const headers = new Headers(request.headers);
      headers.delete("cookie");
      const ip = request.headers.get("cf-connecting-ip");
      if (ip) headers.set("x-forwarded-for", ip);
      return fetch(new Request(target, { method: request.method, headers, body: request.body, redirect: "follow" }));
    }

    // MCP server — point Claude/Cursor at /mcp.
    if (url.pathname === "/mcp") {
      const mcpMeta = await mcpRequestMeta(request);
      track(env, ctx, request, "mcp_request", mcpMeta);
      return mcpServer(request, env);
    }

    if (url.pathname === "/healthz" && request.method === "GET") {
      return healthz(env);
    }

    // A neutral mark for a domain with no logo on file: its first letter on a
    // tinted square, deterministic per domain so the same service always looks
    // the same. Served with the same cache headers as a real logo.
    const letterLogo = (domain: string, size: number): Response => {
      const letter = (domain.replace(/^www\./, "")[0] ?? "?").toUpperCase();
      // A stable hue per domain — recognisable at a glance, never garish.
      let hash = 0;
      for (const char of domain) hash = (hash * 31 + char.charCodeAt(0)) % 360;
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">` +
        `<rect width="64" height="64" rx="12" fill="hsl(${hash} 12% 88%)"/>` +
        `<text x="32" y="33" fill="hsl(${hash} 14% 34%)" font-family="ui-sans-serif,system-ui,sans-serif" ` +
        `font-size="34" font-weight="600" text-anchor="middle" dominant-baseline="central">${letter}</text>` +
        `</svg>`;
      return new Response(svg, {
        headers: {
          "content-type": "image/svg+xml; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=86400",
        },
      });
    };

    // Logo proxy — the single logo source for executor clients (and anything
    // else): /logo/{domain}?theme=light|dark&sz=64. Logo Link's
    // terms forbid persisting images in our own storage but explicitly allow
    // header-driven browser/CDN caching, so this uses the edge Cache API with a
    // TTL matching the upstream's own 24h Cache-Control — no KV/R2.
    const logoMatch = /^\/logo\/([^/]+)\/?$/.exec(url.pathname);
    if (logoMatch) {
      const domain = logoHost(decodeURIComponent(logoMatch[1]).trim().toLowerCase());
      // Only a host that could never carry a logo is refused. Everything else
      // gets an image — see letterLogo below for why an error is the wrong
      // answer here.
      if (!domain) return json({ error: "not a usable logo host" }, 400);
      const theme = url.searchParams.get("theme");
      const size = Math.min(Math.max(Number(url.searchParams.get("sz")) || 64, 16), 256);

      // Normalized cache key: validated domain + the params that affect bytes.
      const cache = (caches as unknown as EdgeCaches).default;
      const keyUrl = new URL(`${url.origin}/logo/${domain}`);
      if (theme === "light" || theme === "dark") keyUrl.searchParams.set("theme", theme);
      keyUrl.searchParams.set("sz", String(size));
      keyUrl.searchParams.set("__cv", CACHE_VERSION);
      const cacheKey = new Request(keyUrl.toString(), { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      const upstream = await fetchLogo(env, domain, size, theme);
      // A LOGO ENDPOINT MUST RETURN A LOGO. Clients put this URL in an <img>;
      // a JSON 404 renders as a broken image, and since the failure is silent
      // to onError-less callers it reads as "the icon system is broken" rather
      // than "this brand has no mark on file". A letter placeholder is a
      // truthful answer to "show me something for this domain".
      if (!upstream) {
        const placeholder = letterLogo(domain, size);
        ctx.waitUntil(cache.put(cacheKey, placeholder.clone()));
        return placeholder;
      }

      const res = new Response(upstream.body, {
        headers: {
          "content-type": upstream.headers.get("content-type") ?? "image/png",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=86400",
        },
      });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    }

    if (url.pathname === "/og.png" || url.pathname.startsWith("/og/")) {
      try {
        const res = await ogResponse(request, env, ctx, CACHE_VERSION);
        if (res) return res;
      } catch (err) {
        track(env, ctx, request, "og_error", {
          path: url.pathname,
          message: truncate(err instanceof Error ? err.message : String(err), 200),
        });
      }
      return new Response(null, { status: 404 });
    }

    // Self-describe via the same discovery format the catalog indexes: point at
    // our own OpenAPI + MCP endpoint.
    // Renamed docs page — the old path may be linked/indexed.
    if (url.pathname === "/own-your-page" || url.pathname === "/own-your-page/") {
      return Response.redirect(new URL("/publishing/", url.origin).toString(), 301);
    }
    const wellKnown = await wellKnownDocument(url, env);
    if (wellKnown) return wellKnown;

    // Stored discovery — the durable KV result for a domain, written on the
    // last completion. The domain page reads this at render/mount and uses it
    // as the only render source. 404 when nothing has been discovered yet.
    const storedMatch = /^\/api\/([^/]+)\/discovery\/?$/.exec(url.pathname);
    if (storedMatch) {
      const domain = canonicalDomain(decodeURIComponent(storedMatch[1]));
      // `discoveryKvGet` returns null for a denylisted domain, so a rejected
      // record 404s here exactly as it does on the pages.
      const raw = await discoveryKvGet(env, domain);
      // Correct the stored surfaces so this API agrees with what the pages
      // render. Falls back to raw if the value doesn't parse.
      const body = raw ? correctStored(raw) : JSON.stringify({ stored: false });
      return new Response(body, {
        status: raw ? 200 : 404,
        headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "public, max-age=60" },
      });
    }

    // Discover with live progress — Server-Sent Events for the UI. Emits a
    // `progress` event per pipeline phase, then a `done` event with the full
    // result. Shares the discover edge cache: a warm result streams `done`
    // instantly; a cold run streams real progress and warms the cache.
    const streamMatch = /^\/api\/([^/]+)\/discover\/stream\/?$/.exec(url.pathname);
    if (streamMatch) {
      const domain = canonicalDomain(decodeURIComponent(streamMatch[1]));
      // Who may become a catalog record is decided BEFORE the rate limiter and
      // before any LLM spend: the button is public, so the refusal has to be
      // the cheapest path, and it has to explain itself to the island.
      const refusal = discoveryRefusal(domain) ?? (await addressRefusal(domain).catch(() => null));
      if (refusal) {
        track(env, ctx, request, "discovery_refused", { domain, reason: refusal.reason });
        return json({ error: refusal.message }, refusal.status);
      }
      // `force=1` (the regenerate button) skips the cached result and re-runs
      // discovery; the fresh run then overwrites the cache entry below.
      const force = url.searchParams.get("force") === "1";
      const cache = (caches as unknown as EdgeCaches).default;
      const keyUrl = new URL(url.origin + `/api/${encodeURIComponent(domain)}/discover`);
      keyUrl.searchParams.set("__cv", CACHE_VERSION);
      const cacheKey = new Request(keyUrl.toString(), { method: "GET" });

      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const enc = new TextEncoder();
      // A visitor who leaves mid-run closes the stream. That is not a failure of
      // the run, whose result is still worth keeping.
      const send = (event: string, data: unknown) =>
        writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)).catch(() => {});

      // Cached results are free to serve; an uncached run costs an LLM loop —
      // cap those per client IP. 429 before the stream starts.
      const cached = force ? undefined : await cache.match(cacheKey);
      if (!cached && env.DISCOVER_LIMITER) {
        const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
        const { success } = await env.DISCOVER_LIMITER.limit({ key: ip });
        if (!success) {
          track(env, ctx, request, "discovery_ratelimited", { domain });
          return json({ error: "rate limited — try again in a minute" }, 429, { "retry-after": "60" });
        }
      }
      const producer = (async () => {
        const started = Date.now();
        try {
          const result = cached
            ? await cached.json() as Awaited<ReturnType<typeof discoverWithProgress>>
            : await discoverWithProgress(domain, (ev) => {
                if (ev.kind === "progress") void send("progress", { message: ev.message });
                else if (ev.kind === "credential") void send("credential", { id: ev.id, credential: ev.credential });
                else if (ev.kind === "surface") void send("surface", ev.surface);
              });

          // Both forced refresh and the JSON route's cache backfill can return
          // nothing. Keep the last usable document and its original timestamp.
          const prior = cached && result.surfaces?.length ? null : await discoveryDoc(env, url.origin, domain);
          const keepPrior = !result.surfaces?.length && Boolean(prior?.surfaces?.length);
          if (!cached && Array.isArray(result.surfaces)) preserveSlugs(result.surfaces as Surface[], prior?.surfaces ?? []);
          await send("done", keepPrior ? prior : result);
          track(env, ctx, request, "discovery_run", {
            domain,
            outcome: keepPrior ? "retained" : cached ? "cached" : "done",
            duration_ms: Date.now() - started,
            ...discoveryCounts(result),
          });
          if (keepPrior) return;
          // The JSON route caches without storing, so a cached result may still
          // need a row. One that has since been stored or corrected is newer.
          if (cached && (await env.DISCOVERY.get(domain))) return;
          if (!cached) {
            const toCache = new Response(JSON.stringify(result), {
              headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "public, max-age=86400" },
            });
            ctx.waitUntil(cache.put(cacheKey, toCache));
          }
          ctx.waitUntil(persistDiscovery(env, result, OPENAI_MODEL));
        } catch (err) {
          track(env, ctx, request, "discovery_error", {
            domain,
            message: truncate(err instanceof Error ? err.message : String(err), 200),
            source: err instanceof DiscoveryFailure ? err.source : err instanceof MappingLimitReached ? "limit" : "internal",
            duration_ms: Date.now() - started,
          });
          await send("error", { message: err instanceof MappingLimitReached ? err.message : DISCOVERY_UNAVAILABLE_MESSAGE });
        } finally {
          await writer.close().catch(() => {});
        }
      })();
      ctx.waitUntil(producer);

      return new Response(readable, {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          "access-control-allow-origin": "*",
          "x-accel-buffering": "no",
        },
      });
    }

    // Dynamic API (the Effect HttpApi) — catalog search, surface docs, detect,
    // discover + the OpenAPI doc.
    // Other /api/* paths (e.g. the static /api/domains.json) fall through to Astro.
    if (
      url.pathname === "/openapi.json" ||
      url.pathname === "/api/search" ||
      /^\/api\/[^/]+\/(?:detect|discover|surface)\/?$/.test(url.pathname)
    ) {
      const endpoint = apiEndpoint(url.pathname);
      // Browser callers (e.g. the executor console's catalog search) hit these
      // endpoints cross-origin; the static JSON routes are already CORS-open.
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, HEAD, OPTIONS",
            "access-control-allow-headers": "content-type",
            "access-control-max-age": "86400",
          },
        });
      }
      // The JSON `/api/{domain}/discover` runs the same loop as the stream and
      // writes the same KV row, so it refuses the same hosts, and before the
      // cache so a warm rejected result cannot be served either.
      // `/detect` stores nothing, so it takes any domain that is a public one.
      const apiDomainMatch = /^\/api\/([^/]+)\/(discover|detect)\/?$/.exec(url.pathname);
      if (apiDomainMatch && request.method === "GET") {
        const target = canonicalDomain(decodeURIComponent(apiDomainMatch[1]));
        const refusal =
          (apiDomainMatch[2] === "discover" ? discoveryRefusal(target) : invalidDomain(target)) ??
          (await addressRefusal(target).catch(() => null));
        if (refusal) {
          track(env, ctx, request, "discovery_refused", { domain: target, reason: refusal.reason });
          return json({ error: refusal.message }, refusal.status);
        }
      }
      const cache = (caches as unknown as EdgeCaches).default;
      // Version the cache key so a deploy that bumps CACHE_VERSION orphans stale
      // entries (the Cache API otherwise survives deploys).
      const keyUrl = new URL(request.url);
      keyUrl.searchParams.set("__cv", CACHE_VERSION);
      const cacheKey = new Request(keyUrl.toString(), { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) {
        track(env, ctx, request, "api_request", { ...(endpoint && { endpoint }), cache_hit: true, status: cached.status });
        return cached;
      }
      // Uncached /discover runs the LLM loop — same per-IP cap as the stream.
      if (url.pathname.includes("/discover") && env.DISCOVER_LIMITER) {
        const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
        const { success } = await env.DISCOVER_LIMITER.limit({ key: ip });
        if (!success) {
          track(env, ctx, request, "discovery_ratelimited", { path: url.pathname });
          track(env, ctx, request, "api_request", { ...(endpoint && { endpoint }), cache_hit: false, status: 429 });
          return json({ error: "rate limited — try again in a minute" }, 429, { "retry-after": "60" });
        }
      }
      // The Host header, not url.origin: wrangler dev emulates the custom
      // domain in request.url, so url.origin claims to be integrations.sh
      // while the server actually answers on 127.0.0.1. Self-hosted asset
      // URLs in API responses must point where the caller can reach.
      const requestHost = request.headers.get("host");
      const requestOrigin = requestHost ? `${url.protocol}//${requestHost}` : url.origin;
      const res = await apiHandler(request, apiContext(env, requestOrigin));
      track(env, ctx, request, "api_request", { ...(endpoint && { endpoint }), cache_hit: false, status: res.status });
      const maxAge = url.pathname.includes("/discover") ? 86400 : url.pathname.includes("/surface") || url.pathname === "/api/search" ? 60 : 3600;
      if (request.method === "GET" && (res.status === 200 || (url.pathname.includes("/surface") && res.status === 404))) {
        const out = new Response(res.clone().body, res);
        // discover runs the LLM agent — cache a day; live-indexed search and
        // surface reads stay fresh within a minute; the rest are cheap — an hour.
        out.headers.set("cache-control", `public, max-age=${maxAge}`);
        out.headers.set("access-control-allow-origin", "*");
        if (res.status === 200) ctx.waitUntil(cache.put(cacheKey, out.clone()));
        return out;
      }
      const passthrough = new Response(res.body, res);
      passthrough.headers.set("access-control-allow-origin", "*");
      return passthrough;
    }

    // Analytics on fallthrough: `hit` for executor agents, `data_fetch` for
    // any other non-browser caller pulling the machine-readable files.
    // Browser pageviews are client-side. The `hit` heartbeat doubles as the
    // executor DAU signal, so it dual-sends: executor project (canonical DAU
    // series, queried by the executor dashboards) + integrations project
    // (integrations.sh's own traffic view).
    const agent = request.headers.get("user-agent") || "unknown";
    if (agent.includes("executor")) {
      track(env, ctx, request, "hit", {}, [env.POSTHOG_EXECUTOR_KEY, env.POSTHOG_KEY]);
    } else if (!agent.includes("Mozilla") && (/\.json$/.test(url.pathname) || url.pathname.startsWith("/.well-known/"))) {
      // Browsers (the homepage fetches /api/domains.json) identify as Mozilla;
      // what's left is curl, scripts, and agents pulling the data files.
      track(env, ctx, request, "data_fetch");
    }

    if (request.method === "GET" && url.pathname === "/api/domains.json") {
      return domainsJsonWithLiveIndex(env, url.origin);
    }

    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/api.json") {
      const cache = (caches as unknown as EdgeCaches).default;
      const keyUrl = new URL(`${url.origin}/api.json`);
      keyUrl.searchParams.set("__cv", API_JSON_CACHE_VERSION);
      const cacheKey = new Request(keyUrl.toString(), { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return request.method === "HEAD" ? new Response(null, cached) : cached;

      const response = await apiJsonWithLiveIndex(env, url.origin);
      if (response.ok) ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return request.method === "HEAD" ? new Response(null, response) : response;
    }

    // /ssr/{domain}/ is the INTERNAL render target below — never a public URL.
    // Direct hits redirect to the one canonical path.
    const ssrLeak = /^\/ssr\/([^/]+)\/?$/.exec(url.pathname);
    if (ssrLeak) {
      return Response.redirect(new URL(`/${ssrLeak[1]}/`, url.origin).toString(), 301);
    }

    const slashRedirect = await trailingSlashRedirect(request, url, env);
    if (slashRedirect) return slashRedirect;

    // Domain page with a STORED discovery → SSR it with the map baked in
    // (src/pages/ssr/[domain].astro) instead of the prerendered asset, so
    // returning visitors don't get the idle-button flash while the island
    // fetches. One KV read per page view; a miss falls through to the asset.
    const domainMatch = /^\/([^/]+)\/?$/.exec(url.pathname);
    if (request.method === "GET" && domainMatch && domainMatch[1].includes(".")) {
      const domain = canonicalDomain(decodeURIComponent(domainMatch[1]));
      if (!isJunkDomain(domain) && !isDenylisted(domain) && await discoveryKvGet(env, domain)) {
        const ssrUrl = new URL(`/ssr/${encodeURIComponent(domain)}/`, url.origin);
        return handle(manifest, app, new Request(ssrUrl, request) as never, env as never, ctx as never);
      }
    }

    // Everything else is Astro: prerendered pages/data served from ASSETS, and
    // the on-demand routes (surface detail pages) rendered in this Worker.
    return handle(manifest, app, request as never, env as never, ctx as never);
}

export { McpDurableObject };
