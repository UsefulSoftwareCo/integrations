import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { detect } from "../src/lib/detect.ts";
import { mergeDeclared, type DiscoveryResult } from "../src/lib/discover.ts";
import { publicFetch, setOwnSite } from "../src/lib/public-fetch.ts";
import type { Env } from "./env.ts";
import { McpDurableObject } from "./mcp-do.ts";
import { wireOwnSite } from "./own-site.ts";

const PUBLIC = new URL("../public", import.meta.url).pathname;
const assets: Env["ASSETS"] = {
  fetch: async (input) => {
    const path = PUBLIC + new URL(typeof input === "string" ? input : input.url).pathname;
    return existsSync(path) && !path.endsWith("/") ? new Response(Bun.file(path)) : new Response("missing", { status: 404 });
  },
};
function site(): Env {
  const env = { ASSETS: assets } as Env;
  const mcp = new McpDurableObject({ storage: { get: async () => undefined, put: async () => {} } }, env);
  env.MCP = { idFromName: (name) => name, get: () => ({ fetch: (request) => mcp.fetch(request) }) };
  return env;
}

const originalFetch = globalThis.fetch;
const network: string[] = [];
const offline = () => {
  network.length = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "cloudflare-dns.com") return Response.json({ Status: 0, Answer: [{ type: 1, data: "1.1.1.1" }] });
    network.push(url.href);
    return new Response("unreachable", { status: 522 });
  }) as typeof fetch;
};
afterEach(() => {
  globalThis.fetch = originalFetch;
  setOwnSite(null);
});

test("this site detects what it publishes", async () => {
  offline();
  wireOwnSite(site());
  const detected = await detect("integrations.sh");
  expect(detected.found).toEqual(expect.arrayContaining(["integrations.json", "api-catalog", "openapi-schema", "mcp-server-card", "mcp"]));
  expect(detected.errors).toEqual([]);
  expect(detected.mcp.map((server) => [server.url, server.auth])).toEqual([["https://integrations.sh/mcp", "none"]]);
  expect(network).toEqual([]);

  const result: DiscoveryResult = { domain: "integrations.sh", credentials: {}, surfaces: [] } as never;
  mergeDeclared(result, detected);
  expect(result.surfaces.map((s) => [s.type, s.slug, s.auth.status])).toEqual([
    ["mcp", "integrations-mcp-server", "none"],
    ["http", "integrations-api", "none"],
    ["cli", "integrations-cli", "none"],
  ]);
});

test("www leads to the same documents, and other hosts still go over the network", async () => {
  offline();
  wireOwnSite(site());
  expect((await publicFetch("https://www.integrations.sh/llms.txt")).status).toBe(200);
  expect(network).toEqual([]);
  expect((await publicFetch("https://example.com/llms.txt")).status).toBe(522);
  expect(network).toEqual(["https://example.com/llms.txt"]);
});

test("catalog routes are not part of what this site publishes", async () => {
  offline();
  wireOwnSite(site());
  for (const path of ["/api/example.com/detect", "/api/example.com/discover", "/api/example.com/discover/stream", "/_i/static/array.js"]) {
    expect([path, (await publicFetch(`https://integrations.sh${path}`)).status]).toEqual([path, 404]);
  }
  expect((await publicFetch("https://integrations.sh/api/search", { method: "POST", body: "{}" })).status).toBe(405);
  expect(network).toEqual([]);
});
