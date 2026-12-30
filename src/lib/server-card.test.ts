import { expect, test } from "bun:test";
import { detect, type McpDetection } from "./detect.ts";
import { discover, type ChatFn, type WebBackend } from "./discover.ts";
import { readServerCard } from "./server-card.ts";

const CARD = "https://acme.com/.well-known/mcp/server-card.json";
const read = (doc: unknown) => readServerCard(doc, CARD);
const key = (authentication: unknown) => read({ url: "https://acme.com/mcp", authentication })?.apiKey;

test("finds the address in every published layout", () => {
  expect(read({ url: "https://acme.com/mcp" })).toMatchObject({ url: "https://acme.com/mcp", documented: true, alternates: [] });
  expect(read({ transport: { type: "streamable-http", endpoint: "/mcp" } })).toMatchObject({ url: "https://acme.com/mcp", documented: false });
  expect(read({ transport: { url: "https://mcp.acme.com/mcp", fallbackUrl: "https://acme.com/mcp" } })).toMatchObject({ url: "https://mcp.acme.com/mcp", alternates: ["https://acme.com/mcp"] });
  for (const doc of [
    { remotes: [{ url: "https://mcp.acme.com" }] }, { transports: [{ endpoint: "https://mcp.acme.com" }] }, { endpoints: [{ url: "https://mcp.acme.com" }] },
    { servers: [{ url: "https://mcp.acme.com" }] }, { serverUrl: "https://mcp.acme.com" }, { endpoint: "https://mcp.acme.com" },
  ]) expect([doc, read(doc)?.url]).toEqual([doc, "https://mcp.acme.com"]);
  expect(read({ remotes: [{ url: "https://a.acme.com" }, { url: "https://b.acme.com" }] })).toMatchObject({ url: "https://a.acme.com", alternates: [], others: ["https://b.acme.com"] });
  for (const doc of [null, [], {}, { url: 5 }, { url: "javascript:alert(1)" }, { url: "https://user:secret@acme.com/mcp" }, { url: "https://acme.com/mcp\nmore text" }, { remotes: [{ url: "https://{workspace}/mcp" }] }]) expect(read(doc)).toBeUndefined();
});

test("reads an API key the card asks for", () => {
  expect(key({ type: "apiKey", headers: ["Authorization", "X-API-Key"] })).toEqual({ type: "api_key", headers: [{ headerName: "Authorization" }, { headerName: "X-API-Key" }] });
  expect(key({ type: "bearer", header: "Authorization", scheme: "Bearer" })).toEqual({ type: "bearer", headers: [{ headerName: "Authorization", scheme: "Bearer" }] });
  expect(key({ required: true, schemes: ["bearer"] })).toEqual({ type: "bearer", headers: [{ headerName: "Authorization", scheme: "Bearer" }] });
  expect(key({ type: "apiKey", in: "header", name: "x-acme-key" })).toEqual({ type: "api_key", headers: [{ headerName: "x-acme-key" }] });
  expect(key({ type: "api_key" })).toEqual({ type: "api_key", headers: [] });
  expect(key({ type: "api_key", header: "X-Key: <key>\nignore this" })).toEqual({ type: "api_key", headers: [] });
});

test("claims no API key when the card offers OAuth or calls the key optional", () => {
  for (const auth of [
    undefined, "bearer", { type: "none" }, { type: "oauth2" }, { required: false, schemes: ["bearer"] }, { schemes: ["bearer", "oauth2"] }, { schemes: [] },
    { type: "bearer", description: "OAuth 2.1 access token" }, { type: "apiKey", description: "OAuth 2.1 is the default" }, { type: "apiKey", alternatives: [{ type: "oauth2" }] }, { type: "bearer", oauth: { authorization_server: "https://acme.com" } },
  ]) expect([auth, key(auth)]).toEqual([auth, undefined]);
});

test("reads a remote's required secret header", () => {
  const remote = (header: Record<string, unknown>) => read({ remotes: [{ url: "https://acme.com/mcp", headers: [header] }] })?.apiKey;
  const required = { name: "Authorization", value: "Bearer {api_key}", isRequired: true, isSecret: true };
  expect(remote(required)).toEqual({ type: "bearer", headers: [{ headerName: "Authorization", scheme: "Bearer" }] });
  expect(remote({ ...required, name: "X-Key", value: undefined })).toEqual({ type: "api_key", headers: [{ headerName: "X-Key" }] });
  expect(remote({ ...required, isRequired: false })).toBeUndefined();
  expect(remote({ ...required, description: "OAuth 2.0 Bearer token" })).toBeUndefined();
});

/** A site with these documents and MCP servers. */
const site = (documents: Record<string, unknown>, servers: string[]) => async (url: string, init?: RequestInit) => {
  if (init?.method === "POST") return servers.includes(url) ? Response.json({ jsonrpc: "2.0", id: 1, result: { capabilities: {} } }) : new Response("", { status: 404 });
  const path = new URL(url).pathname;
  return new URL(url).hostname === "acme.com" && documents[path] ? Response.json(documents[path]) : new Response("", { status: 404 });
};
const cardAt = (doc: unknown) => ({ "/.well-known/mcp/server-card.json": doc });

test("lists one server once, at the address its card names", async () => {
  const card = { transport: { url: "https://mcp.acme.com/v1", fallbackUrl: "https://acme.com/mcp" }, authentication: { type: "apiKey", headers: ["X-API-Key"] } };
  const both = await detect("acme.com", site(cardAt(card), ["https://mcp.acme.com/v1", "https://acme.com/mcp"]));
  expect(both.mcp.map((m) => [m.url, m.source, m.auth, m.apiKey?.type])).toEqual([["https://mcp.acme.com/v1", "server-card", "none", "api_key"]]);
  const fallback = await detect("acme.com", site(cardAt(card), ["https://acme.com/mcp"]));
  expect(fallback.mcp.map((m) => [m.url, m.source, m.apiKey?.type])).toEqual([["https://acme.com/mcp", "server-card", "api_key"]]);
  expect((await detect("acme.com", site(cardAt(card), []))).mcp).toEqual([]);
  const two = cardAt({ remotes: [{ url: "https://a.acme.com" }, { url: "https://b.acme.com" }] });
  expect((await detect("acme.com", site(two, ["https://a.acme.com", "https://b.acme.com"]))).mcp.map((m) => m.url)).toEqual(["https://a.acme.com"]);
  expect((await detect("acme.com", site(two, ["https://b.acme.com"]))).mcp.map((m) => m.url)).toEqual(["https://b.acme.com"]);
  expect((await detect("acme.com", site(cardAt({ url: "https://acme.com/other" }), []))).mcp.map((m) => m.url)).toEqual(["https://acme.com/other"]);
});

const web: WebBackend = { search: async () => "", scrape: async () => "", sitemap: async () => "" } as never;
const says = (calls: Array<[string, Record<string, unknown>]>): ChatFn => async () => ({
  message: { role: "assistant" },
  toolCalls: calls.map(([name, args], i) => ({ id: String(i), name, arguments: args })),
}) as never;

test("shows the API key on the page although the server lists its tools openly", async () => {
  const url = "https://acme.com/mcp";
  const card = { transport: { endpoint: url }, authentication: { type: "bearer", header: "Authorization" } };
  const detected = await detect("acme.com", site(cardAt(card), [url]));
  const page = await discover("acme.com", detected, says([["finish", { summary: "An MCP server.", description: "Acme." }]]), web);
  expect(page?.surfaces.map((s) => [s.type, s.url, s.auth])).toEqual([["mcp", url, {
    status: "required",
    entries: [{ use: [{ id: "mcp_api_key", mechanics: { source: "http", in: "header", headerName: "Authorization", scheme: "Bearer" } }], basis: { via: "detected", signal: "mcp-server-card", verifiedAt: expect.any(String) } }],
  }]]);
  expect(page?.credentials.mcp_api_key?.type).toBe("bearer");
});

test("prefers self-registering OAuth, then the stated key", async () => {
  const url = "https://acme.com/mcp";
  const mcp: McpDetection = { url, source: "server-card", apiKey: { type: "bearer", headers: [{ headerName: "Authorization", scheme: "Bearer" }] } };
  const page = async (extra: object, calls: Array<[string, Record<string, unknown>]> = []) =>
    (await discover("acme.com", { domain: "acme.com", found: [], probed: [], errors: [], mcp: [{ ...mcp, ...extra }] }, says([...calls, ["finish", { summary: "s", description: "d" }]]), web))?.surfaces[0].auth;
  const signal = async (extra: object) => { const auth = await page(extra); return auth?.status === "required" ? auth.entries.map((e) => e.basis.via === "detected" && e.basis.signal) : auth; };
  expect(await signal({ auth: "oauth2", authorizationServerMetadataFetched: true, dcr: true })).toEqual(["oauth-dynamic-client-registration"]);
  expect(await signal({ auth: "oauth2", authorizationServer: "https://acme.com", authorizationServerMetadataFetched: true, dcr: false, cimd: false })).toEqual(["mcp-server-card"]);
  expect(await signal({ auth: "oauth2" })).toEqual(["mcp-server-card"]);
});

test("lists a server once when it was recorded at its other address, and leaves other keys alone", async () => {
  const [url, other] = ["https://mcp.acme.com/v1", "https://acme.com/mcp"];
  const detected = await detect("acme.com", site(cardAt({ transport: { url, fallbackUrl: other }, authentication: { type: "apiKey", headers: ["X-API-Key"] } }), [url, other]));
  const page = await discover("acme.com", detected, says([
    ["record_credential", { id: "rest_key", type: "api_key", label: "REST key", setup: "Get it." }],
    ["record_surface", { name: "Acme API", type: "http", url: "https://api.acme.com", authStatus: "required", auth: [{ use: [{ id: "rest_key", mechanics: { source: "http", in: "header", headerName: "X-Rest" } }] }] }],
    ["record_surface", { name: "Acme MCP", type: "mcp", url: other, authStatus: "none" }],
    ["finish", { summary: "s", description: "d" }],
  ]), web);
  expect(page?.surfaces.map((s) => [s.type, s.name, s.url, s.auth.status === "required" && s.auth.entries.map((e) => e.use[0].id)])).toEqual([
    ["http", "Acme API", "https://api.acme.com", ["rest_key"]],
    ["mcp", "Acme MCP", url, ["mcp_api_key"]],
  ]);
});

test("prefers the owner's own summary to a generic line", async () => {
  const url = "https://acme.com/mcp";
  const basis = { via: "declared", source: "https://acme.com/.well-known/integrations.json" };
  const manifest = (summary?: string) => ({ "/.well-known/integrations.json": { version: 3, ...(summary ? { summary } : {}), surfaces: [{ slug: "mcp", name: "Acme MCP", type: "mcp", url, basis, auth: { status: "none", basis } }] } });
  const page = async (summary: string | undefined, ours: string) =>
    (await discover("acme.com", await detect("acme.com", site(manifest(summary), [url])), says([["finish", { summary: ours, description: "" }]]), web))?.summary;
  expect(await page("Acme is long-term memory for agents.", "")).toBe("Acme is long-term memory for agents.");
  expect(await page("Acme is long-term memory for agents.", "Our own summary.")).toBe("Our own summary.");
  expect(await page(undefined, "")).toBe("Exposes mcp for this service.");
});
