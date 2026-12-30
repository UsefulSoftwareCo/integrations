/**
 * What this site publishes about itself: its documents and its MCP server.
 * Catalog routes are not part of that.
 */
import { setOwnSite } from "../src/lib/public-fetch.ts";
import { apiContext, apiHandler } from "./api.ts";
import { canonicalRedirect, OWN_HOSTS } from "./canonical.ts";
import type { Env } from "./env.ts";

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", ...headers },
  });

/** Our own well-known documents — served from the Worker because the assets
 *  layer skips dotfile paths. Content lives in public/.well-known/ for
 *  provenance; these routes mirror it. Null for any other path. */
export async function wellKnownDocument(url: URL, env: Env): Promise<Response | null> {
  if (url.pathname === "/.well-known/integrations.json" || url.pathname === "/.well-known/mcp/server-card.json") {
    const res = await env.ASSETS.fetch(url.origin + url.pathname);
    return res.ok ? res : json({ error: "not found" }, 404);
  }
  if (url.pathname === "/.well-known/api-catalog") {
    return json(
      {
        linkset: [{
          anchor: "https://integrations.sh",
          "service-desc": [{ href: "https://integrations.sh/openapi.json", type: "application/openapi+json" }],
          "service-doc": [{ href: "https://integrations.sh" }],
          item: [{ href: "https://integrations.sh/mcp", type: "application/json" }],
        }],
      },
      200,
      { "cache-control": "public, max-age=86400" },
    );
  }
  return null;
}

/** The MCP server lives in a single Durable Object, so that the session map
 *  persists across stateless Worker requests. */
export const mcpServer = (request: Request, env: Env): Promise<Response> => env.MCP.get(env.MCP.idFromName("mcp")).fetch(request);

export async function answerOwnSite(request: Request, env: Env): Promise<Response> {
  const redirect = canonicalRedirect(request);
  if (redirect) return redirect;
  const url = new URL(request.url);
  if (url.pathname === "/mcp") return mcpServer(request, env);
  if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method not allowed" }, 405);
  if (url.pathname === "/openapi.json") return apiHandler(request, apiContext(env, url.origin));
  return (await wellKnownDocument(url, env)) ?? env.ASSETS.fetch(new Request(url, { method: request.method, redirect: "manual" }));
}

/** `env` is stable per isolate, so setting this on each request is idempotent. */
export const wireOwnSite = (env: Env): void => setOwnSite({ hosts: OWN_HOSTS, answer: (request) => answerOwnSite(request, env) });
