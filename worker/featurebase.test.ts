import { expect, test } from "bun:test";
import { Schema } from "effect";
import { catalogDiscovery } from "../src/lib/catalog-to-discovery.ts";
import { DiscoveryResult } from "../src/lib/discovery-schema.ts";
import { buildCurated } from "../scripts/normalize.ts";
import { catalogDomainFromLooseStored, mergeCatalogs } from "../scripts/batch/discovered-catalog.ts";
import record from "../domains/featurebase.app/integrations.json";
import { discoveryDoc, discoveryKvGet } from "./discovery-doc.ts";
import type { Env } from "./env.ts";
import { packDiscovery } from "./operations.ts";

const domain = "featurebase.app";
const empty = { summary: "", credentials: {}, surfaces: [] };
const detect = { domain, found: ["llms.txt"], mcp: [] };

function checkFeaturebase(value: unknown) {
  const doc = Schema.decodeUnknownSync(DiscoveryResult)(value);
  expect(doc.surfaces.map((s) => s.slug)).toEqual(["featurebase-rest-api", "featurebase-mcp-server"]);
  expect(doc.surfaces[0]).toMatchObject({ type: "http", url: "https://do.featurebase.app/v2" });
  expect(doc.surfaces[1]).toMatchObject({ type: "mcp", url: "https://mcp.featurebase.app", transports: ["streamable-http"] });
  const uses = doc.surfaces.map((s) => {
    if (s.auth.status !== "required") throw new Error("missing auth");
    return s.auth.entries[0]!.use[0]!;
  });
  expect(uses.map((u) => doc.credentials[u.id]?.type)).toEqual(["api_key", "oauth2"]);
  expect(uses.map((u) => u.mechanics)).toEqual([
    { source: "http", in: "header", headerName: "Authorization", scheme: "Bearer" },
    { source: "well-known" },
  ]);
}

test("the static catalog and a previously emptied KV record both serve the original links", async () => {
  const records = buildCurated().filter((r) => r.raw.curated && r.name === "Featurebase");
  expect(records.map((r) => r.kind).sort()).toEqual(["mcp", "openapi"]);
  const baseline = catalogDiscovery(domain, records);
  checkFeaturebase(baseline);
  const env = {
    DISCOVERY: { get: async () => JSON.stringify({ result: { version: 3, domain, detect, ...empty } }) },
    ASSETS: { fetch: async () => Response.json(baseline) },
  } as unknown as Env;
  checkFeaturebase(JSON.parse((await discoveryKvGet(env, domain))!).result);
  checkFeaturebase(await discoveryDoc(env, "https://integrations.sh", domain));
});

test("empty, failed and partial refreshes retain verified credentials and do not duplicate endpoints", () => {
  checkFeaturebase(packDiscovery(domain, detect, empty, true));
  checkFeaturebase(packDiscovery(domain, detect, null, false));
  const partial = {
    ...empty,
    surfaces: [{
      type: "mcp", name: "Renamed server", slug: "renamed", url: "https://mcp.featurebase.app/",
      auth: { status: "unknown" as const }, basis: { via: "discovered" as const, evidence: [] },
    }],
  };
  checkFeaturebase(packDiscovery(domain, detect, partial, true));
  partial.surfaces[0]!.url = "https://mcp.featurebase.app/mcp";
  checkFeaturebase(packDiscovery(domain, detect, partial, true));
  expect(packDiscovery("example.com", {}, empty, true).surfaces).toEqual([]);
});

test("nightly sync retains both URLs after a newer empty or incomplete discovery", () => {
  const current = catalogDomainFromLooseStored(record)!;
  for (const surfaces of [[], [{ type: "mcp", slug: "server", name: "Server" }]]) {
    const row = catalogDomainFromLooseStored({
      result: { domain, surfaces }, discoveredAt: "2099-01-01T00:00:00Z",
    })!;
    const merged = mergeCatalogs({ domains: [current] }, [row]);
    expect(merged.stats.updated).toBe(1);
    expect(merged.catalog.domains[0]?.surfaces).toEqual(current.surfaces);
  }
});
