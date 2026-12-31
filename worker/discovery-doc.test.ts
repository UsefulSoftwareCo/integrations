import { describe, expect, test } from "bun:test";
import verdictsJson from "../output/mcp-endpoints.json";
import { denylistEntries } from "../src/lib/catalog-denylist.ts";
import { isUnusableEndpoint } from "../src/lib/endpoint-verdicts.ts";
import { discoveryDoc, discoveryKvGet, pageDiscovery } from "./discovery-doc.ts";
import type { Env } from "./env.ts";

const origin = "https://integrations.sh";
const verdicts = (verdictsJson as { endpoints: Record<string, { status: string }> }).endpoints;

function envWith(options: { kv?: Record<string, string>; baseline?: unknown }): Env {
  return {
    DISCOVERY: {
      get: async (key: string) => options.kv?.[key] ?? null,
      put: async () => {},
    },
    ASSETS: {
      fetch: async () =>
        options.baseline
          ? new Response(JSON.stringify(options.baseline), { headers: { "content-type": "application/json" } })
          : new Response(null, { status: 404 }),
    },
  } as unknown as Env;
}

describe("discoveryDoc", () => {
  test("returns stored zero-surface docs", async () => {
    const discoveredAt = "2026-07-05T19:00:00.000Z";
    const result = { version: 3, domain: "empty.com", summary: "No surfaces found.", credentials: {}, surfaces: [] };
    const doc = await discoveryDoc(
      envWith({ kv: { "empty.com": JSON.stringify({ result, discoveredAt, model: "test" }) } }),
      origin,
      "empty.com",
    );

    expect(doc).toEqual({ ...result, discoveredAt });
  });

  test("returns baseline zero-surface docs", async () => {
    const baseline = { version: 3, domain: "baseline.com", summary: "", credentials: {}, surfaces: [] };
    const doc = await discoveryDoc(envWith({ baseline }), origin, "baseline.com");

    expect(doc).toEqual(baseline);
  });

  test("returns null for genuinely unknown domains", async () => {
    await expect(discoveryDoc(envWith({}), origin, "missing.com")).resolves.toBeNull();
  });

  const storedDoc = (domain: string, surfaces: unknown[]) => ({
    result: { version: 3, domain, summary: "", credentials: {}, surfaces },
    discoveredAt: "2026-07-05T19:00:00.000Z",
    model: "test",
  });

  test("backfills a stored surface's missing spec from a lone baseline candidate", async () => {
    const doc = await discoveryDoc(
      envWith({
        kv: {
          "notionish.com": JSON.stringify(
            storedDoc("notionish.com", [
              { type: "http", url: "https://api.notionish.com", slug: "rest-api" },
              { type: "mcp", url: "https://mcp.notionish.com/mcp", slug: "mcp" },
            ]),
          ),
        },
        baseline: {
          version: 3,
          domain: "notionish.com",
          surfaces: [{ type: "http", spec: "https://spec.example/openapi.json", url: "https://api.notionish.com" }],
        },
      }),
      origin,
      "notionish.com",
    );

    expect(doc?.surfaces).toHaveLength(2);
    expect(doc?.surfaces?.[0]).toMatchObject({ slug: "rest-api", spec: "https://spec.example/openapi.json" });
  });

  test("appends baseline spec surfaces when the stored type has none and the match is ambiguous", async () => {
    const doc = await discoveryDoc(
      envWith({
        kv: {
          "datadogish.com": JSON.stringify(
            storedDoc("datadogish.com", [{ type: "http", url: "https://api.datadogish.com/api/", slug: "http-api" }]),
          ),
        },
        baseline: {
          version: 3,
          domain: "datadogish.com",
          surfaces: [
            { type: "http", spec: "https://spec.example/v2.yaml", slug: "api-v2" },
            { type: "http", spec: "https://spec.example/v1.yaml", slug: "api-v1" },
          ],
        },
      }),
      origin,
      "datadogish.com",
    );

    expect(doc?.surfaces).toHaveLength(3);
    expect(doc?.surfaces?.map((s: { slug?: string }) => s.slug)).toEqual(["http-api", "api-v2", "api-v1"]);
  });

  test("leaves a type alone when a stored surface already carries its locator", async () => {
    const stored = [{ type: "http", spec: "https://stored.example/spec.json", slug: "kept" }];
    const doc = await discoveryDoc(
      envWith({
        kv: { "twilioish.com": JSON.stringify(storedDoc("twilioish.com", stored)) },
        baseline: {
          version: 3,
          domain: "twilioish.com",
          surfaces: [
            { type: "http", spec: "https://other.example/a.json", slug: "a" },
            { type: "http", spec: "https://other.example/b.json", slug: "b" },
          ],
        },
      }),
      origin,
      "twilioish.com",
    );

    expect(doc?.surfaces).toHaveLength(1);
    expect(doc?.surfaces?.[0]).toMatchObject({ slug: "kept", spec: "https://stored.example/spec.json" });
  });
});

// The catalog's trust rules, exercised through the loader every render path
// uses. Verdict URLs come from the probe cache rather than being hardcoded, so
// these stay true as it is re-probed; every domain here is synthetic.
describe("discoveryDoc trust corrections", () => {
  const verdictUrlWith = (status: string): string => {
    const entry = Object.entries(verdicts).find(([url, v]) => v.status === status && !isUnusableEndpoint(url));
    if (!entry) throw new Error(`no ${status} endpoint in the probe cache`);
    return entry[0];
  };

  const discoveredNone = { via: "discovered" as const, evidence: ["https://docs.example.test/mcp"] };

  const storedWith = (domain: string, surfaces: unknown[]) =>
    envWith({
      kv: {
        [domain]: JSON.stringify({
          result: { version: 3, domain, summary: "", credentials: {}, surfaces },
          discoveredAt: "2026-07-05T19:00:00.000Z",
          model: "test",
        }),
      },
    });

  const authOf = (doc: { surfaces?: readonly { auth?: unknown }[] } | null) => doc?.surfaces?.[0]?.auth;
  const slugsOf = (doc: { surfaces?: readonly { slug?: string }[] } | null) => doc?.surfaces?.map((s) => s.slug);

  test("corrects a stored synthetic OAuth binding only for the matching anonymous endpoint", async () => {
    const url = "https://example.test/mcp";
    const basis = { via: "detected", signal: "mcp:initialize" } as const;
    const entry = {
      use: [{ id: "oauth", mechanics: { source: "well-known" } }],
      basis: { via: "detected", signal: "oauth-protected-resource" },
    } as const;
    const server = { type: "mcp", url, slug: "mcp", name: "MCP server", basis, auth: { status: "required", entries: [entry] } } as const;
    const other = { ...server, slug: "other", url: "https://other.example.test/mcp" };
    const credentials = { oauth: {
      type: "oauth2", label: "OAuth 2.0",
      setup: "## OAuth 2.0\nAuthorize/token endpoints are published in the service's well-known metadata.",
    } } as const;
    const detect = { mcp: [{ url, auth: "none" }, { url: other.url, auth: "oauth2" }] };
    const result = { detect, credentials, surfaces: [server] };
    const kv = { "example.test": JSON.stringify({ result }) };
    const doc = await discoveryDoc(envWith({ kv }), origin, "example.test");
    expect(authOf(doc)).toEqual({ status: "unknown" });
    expect(doc?.credentials).toEqual({});

    // The HTML pages read the stored result directly to avoid another asset
    // request on a KV hit. A baseline document has the same render shape.
    const page = pageDiscovery(JSON.parse(kv["example.test"]).result);
    expect(page?.surfaces).toEqual(doc?.surfaces);
    expect(page?.credentials).toEqual(doc?.credentials);
    expect(pageDiscovery({})).toBeNull();
    expect(pageDiscovery({ surfaces: [] })?.surfaces).toEqual([]);

    const declared = { ...server, auth: { status: "required", entries: [{ ...entry, basis: { via: "declared", source: url } }] } } as const;
    const baseline = { ...result, surfaces: [server, other, declared] };
    const shared = await discoveryDoc(envWith({ baseline }), origin, "example.test");
    expect(shared?.surfaces).toEqual([{ ...server, auth: { status: "unknown" } }, other, declared]);
    expect(shared?.credentials).toEqual(credentials);
  });

  test("a denylisted domain has no document, whatever KV holds", async () => {
    const denied = denylistEntries()[0];
    expect(denied).toBeDefined();
    const domain = denied!.domain;
    const env = storedWith(domain, [
      { type: "mcp", url: "https://mcp.example.test/mcp", slug: "mcp", name: "MCP", auth: { status: "unknown" } },
    ]);

    await expect(discoveryDoc(env, origin, domain)).resolves.toBeNull();
    await expect(discoveryKvGet(env, domain)).resolves.toBeNull();
  });

  test("an MCP surface whose endpoint probed dead is dropped", async () => {
    const doc = await discoveryDoc(
      storedWith("deadmcp.test", [
        { type: "mcp", url: verdictUrlWith("dead"), slug: "mcp", name: "MCP", auth: { status: "unknown" } },
        { type: "http", spec: "https://spec.example.test/v1.json", slug: "rest", name: "REST", auth: { status: "unknown" } },
      ]),
      origin,
      "deadmcp.test",
    );

    expect(slugsOf(doc)).toEqual(["rest"]);
  });

  test("a server people host themselves is shown with its docs and sign-in, but no address", async () => {
    const auth = { status: "required", entries: [] };
    const docs = "https://docs.selfhosted.test/mcp";
    const addresses = [
      "https://{workspace}.example.test/mcp",
      "https://<your-domain>/mcp",
      "http://127.0.0.1:8080/mcp",
      "http://localhost:3000/mcp",
      "stdio",
    ];
    const doc = await discoveryDoc(
      storedWith("selfhosted.test", addresses.map((url, i) => ({ type: "mcp", url, slug: `mcp-${i}`, name: "MCP", docs, auth, basis: { via: "detected", signal: "mcp:initialize" } }))),
      origin,
      "selfhosted.test",
    );

    expect(doc?.surfaces).toEqual(addresses.map((_, i) => ({ type: "mcp", slug: `mcp-${i}`, name: "MCP", docs, auth, basis: { via: "discovered", evidence: [docs] } })) as never);
  });

  test("without an address, a sign-in is shown as detected only where the server itself asked for one", async () => {
    const asked = Object.entries(verdicts).find(([url, v]) => v.status === "auth" && isUnusableEndpoint(url));
    expect(asked).toBeDefined();
    const documented = { use: [{ id: "key", mechanics: { source: "unknown" } }], basis: discoveredNone };
    const detected = { use: [{ id: "oauth", mechanics: { source: "well-known" } }], basis: { via: "detected", signal: "oauth-protected-resource" } };
    const required = (...entries: object[]) => ({ status: "required", entries });
    const server = (slug: string, url: string, auth: object) => ({ type: "mcp", url, slug, name: "MCP", docs: "https://docs.hosts.test", auth });
    const doc = await discoveryDoc(
      storedWith("hosts.test", [
        server("asked", asked![0], required(detected)),
        server("silent", "https://mcp.hosts.test/{project}", required(detected)),
        server("local", "http://127.0.0.1:8080/mcp", required(detected)),
        server("local-documented", "http://localhost:8080/mcp", required(documented, detected)),
        server("placeholder-open", "https://{tenant}.hosts.test/mcp", { status: "none", basis: detected.basis }),
        server("command", "stdio", { status: "none", basis: discoveredNone }),
      ]),
      origin,
      "hosts.test",
    );

    expect(doc?.surfaces?.map((s) => [s.slug, s.url, s.auth])).toEqual([
      ["asked", undefined, required(detected)],
      ["silent", undefined, { status: "unknown" }],
      ["local", undefined, { status: "unknown" }],
      ["local-documented", undefined, required(documented)],
      ["placeholder-open", undefined, { status: "unknown" }],
      ["command", undefined, { status: "none", basis: discoveredNone }],
    ] as never);
  });

  test("a server with neither an address, docs nor a known sign-in is dropped", async () => {
    const doc = await discoveryDoc(
      storedWith("nothing.test", [
        { type: "mcp", url: "/.well-known/mcp/server-card.json", slug: "mcp", name: "MCP server", auth: { status: "unknown" } },
      ]),
      origin,
      "nothing.test",
    );

    expect(doc?.surfaces).toEqual([]);
  });

  test("a documented public claim the probe contradicts becomes unknown", async () => {
    const doc = await discoveryDoc(
      storedWith("wrongdocs.test", [
        { type: "mcp", url: verdictUrlWith("auth"), slug: "mcp", name: "MCP", auth: { status: "none", basis: discoveredNone } },
      ]),
      origin,
      "wrongdocs.test",
    );

    expect(authOf(doc)).toEqual({ status: "unknown" });
  });

  test("a documented public claim with no probe verdict stays documented, not verified", async () => {
    const doc = await discoveryDoc(
      storedWith("unprobed.test", [
        { type: "mcp", url: "https://mcp.unprobed.test/mcp", slug: "mcp", name: "MCP", auth: { status: "none", basis: discoveredNone } },
      ]),
      origin,
      "unprobed.test",
    );

    expect(authOf(doc)).toEqual({ status: "none", basis: discoveredNone });
  });

  test("the baseline document is corrected too", async () => {
    const doc = await discoveryDoc(
      envWith({
        baseline: {
          version: 3,
          domain: "baselinemcp.test",
          summary: "",
          credentials: {},
          surfaces: [
            { type: "mcp", url: verdictUrlWith("dead"), slug: "mcp", name: "MCP", auth: { status: "unknown" } },
            { type: "cli", command: "example", slug: "cli", name: "CLI", auth: { status: "unknown" } },
          ],
        },
      }),
      origin,
      "baselinemcp.test",
    );

    expect(slugsOf(doc)).toEqual(["cli"]);
  });
});
