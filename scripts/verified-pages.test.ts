import { expect, test } from "bun:test";
import { Schema } from "effect";
import type { Integration } from "../src/lib/types.ts";
import { catalogDiscovery } from "../src/lib/catalog-to-discovery.ts";
import { DiscoveryResult } from "../src/lib/discovery-schema.ts";
import { verifiedDiscovery, withVerifiedSurfaces } from "../src/lib/verified-discovery.ts";

const signIns = (domain: string) =>
  verifiedDiscovery(domain)!.surfaces.map((s) => [s.slug, "url" in s ? s.url : "", s.auth.status === "required" ? s.auth.entries.map((e) => e.use[0].id) : s.auth.status]);

test("curated records show each address with the sign-in it takes", () => {
  expect(signIns("cashfree.com")).toEqual([["cashfree-mcp", "https://mcp.cashfree.com/mcp", ["cashfree_oauth"]]]);
  expect(signIns("thrivedesk.com")).toEqual([["thrivedesk-mcp", "https://mcp.thrivedesk.com", ["thrivedesk_oauth"]]]);
  expect(signIns("awesomerepos.com")).toEqual([["awesomerepos-mcp", "https://awesomerepos.com/mcp", ["awesomerepos_oauth"]]]);
  expect(signIns("blooio.com")).toEqual([
    ["blooio-mcp", "https://mcp.blooio.com/v4", ["blooio_oauth", "blooio_api_key"]],
    ["blooio-api", "https://api.blooio.com/v4", ["blooio_api_key"]],
  ]);
  expect(signIns("datacircle.dev")).toEqual([
    ["datacircle-api", "https://api.datacircle.dev/v1", "none"],
    ["datacircle-mcp", "https://api.datacircle.dev/mcp", "none"],
  ]);
  expect(signIns("webability.io")).toEqual([
    ["webability-mcp", "https://mcp.webability.io/mcp", "none"],
    ["webability-mcp-account", "https://mcp.webability.io/mcp/auth", ["webability_oauth"]],
  ]);
});

test("every verified page is valid and names only credentials it describes", () => {
  for (const domain of ["cashfree.com", "thrivedesk.com", "awesomerepos.com", "blooio.com", "datacircle.dev", "webability.io", "grafana.com"]) {
    const page = Schema.decodeUnknownSync(DiscoveryResult)(verifiedDiscovery(domain));
    for (const surface of page.surfaces)
      if (surface.auth.status === "required")
        for (const entry of surface.auth.entries) for (const use of entry.use) expect(Object.keys(page.credentials)).toContain(use.id);
  }
});

test("Grafana's hosted server joins the saved surfaces", async () => {
  const saved = await Bun.file(new URL("../domains/grafana.com/integrations.json", import.meta.url)).json();
  const page = withVerifiedSurfaces("grafana.com", saved);
  expect(page.surfaces!.map((s) => s.slug)).toEqual(["grafana-cloud-mcp", ...saved.surfaces.map((s: { slug: string }) => s.slug)]);
});

test("an API the catalog knows only by its description is listed once", () => {
  for (const [domain, slug, spec] of [
    ["blooio.com", "blooio-api", "https://api.blooio.com/v4/openapi.json"],
    ["datacircle.dev", "datacircle-api", "https://api.datacircle.dev/v1/openapi.json"],
  ]) {
    const record = (name: string, specUrl: string) => ({ id: name, name, kind: "openapi", openapi: { specUrl } }) as unknown as Integration;
    const page = catalogDiscovery(domain, [record("The same API", spec), record("Another API", `${spec}?v=2`)]);
    expect(page.surfaces.filter((s) => s.type === "http").map((s) => [s.slug, s.spec])).toEqual([[slug, spec], ["another-api", `${spec}?v=2`]]);
  }
});
