import { describe, expect, test } from "bun:test";
import { DISCOVERY_STALE_MS, buildSections, discoveryFreshness, type DiscoverData } from "./surface-sections.ts";

function fixture(): DiscoverData {
  return {
    surfaces: [
      {
        slug: "vercel-mcp-server",
        name: "Vercel MCP server",
        type: "mcp",
        url: "https://mcp.vercel.com/",
        transports: ["streamable-http"],
      },
      {
        slug: "vercel-cli",
        name: "Vercel CLI",
        type: "cli",
        command: "vercel",
      },
      {
        slug: "vercel-rest-api",
        name: "Vercel REST API",
        type: "http",
        url: "https://api.vercel.com",
      },
    ],
  } as DiscoverData;
}

describe("buildSections", () => {
  test("renders only discovery surfaces for a KV-rich domain", () => {
    const sections = buildSections(fixture(), "vercel.com");
    const entries = sections.flatMap((section) => section.entries);

    expect(sections.map((section) => [section.kind, section.entries.length])).toEqual([
      ["mcp", 1],
      ["openapi", 1],
      ["cli", 1],
    ]);
    expect(entries.map((entry) => entry.name)).toEqual([
      "Vercel MCP server",
      "Vercel REST API",
      "Vercel CLI",
    ]);
    expect(entries).toHaveLength(3);
    expect(new Set(entries.map((entry) => entry.href)).size).toBe(3);
    expect(entries.map((entry) => entry.meta)).not.toContain("7 tools");
    expect(entries.map((entry) => entry.name)).not.toContain("Vercel");
    expect(entries.map((entry) => entry.name)).not.toContain("Vercel API");
  });
});

describe("servers on another domain", () => {
  const runsOn = (url: string | undefined, domain = "acme.com", type = "mcp") =>
    buildSections({ surfaces: [{ slug: "s", name: "S", type, url }] } as DiscoverData, domain)[0]?.entries[0]?.runsOn;

  test("names the host", () => {
    expect(runsOn("https://other.example/mcp")).toBe("other.example");
    expect(runsOn("https://mcp.acme.io/mcp")).toBe("mcp.acme.io");
    expect(runsOn("https://notacme.com/mcp")).toBe("notacme.com");
    expect(runsOn("https://acme.com.other.example/mcp")).toBe("acme.com.other.example");
  });

  test("says nothing about the service's own hosts, templates and other kinds", () => {
    for (const url of ["https://acme.com/mcp", "https://MCP.Acme.com/mcp", "https://www.acme.com:8443/mcp", "https://{workspace}.example.com/mcp", "stdio", undefined]) expect([url, runsOn(url)]).toEqual([url, undefined]);
    expect(runsOn("https://acme.com/mcp", "docs.acme.com")).toBeUndefined();
    for (const domain of ["bücher.example", "xn--bcher-kva.example"]) expect(runsOn("https://mcp.bücher.example/mcp", domain)).toBeUndefined();
    expect(runsOn("https://api.other.example", "acme.com", "http")).toBeUndefined();
  });
});

describe("discoveryFreshness", () => {
  const now = Date.parse("2026-07-02T20:00:00.000Z");

  test("keeps fresh discovery informational", () => {
    const freshness = discoveryFreshness("2026-07-02T17:00:00.000Z", true, now);

    expect(freshness).toMatchObject({
      label: "3h ago",
      title: "2026-07-02T17:00:00.000Z",
      known: true,
      stale: false,
      shouldRegenerate: false,
    });
  });

  test("marks discovery older than twelve hours for regeneration", () => {
    const freshness = discoveryFreshness(new Date(now - DISCOVERY_STALE_MS - 1).toISOString(), true, now);

    expect(freshness.stale).toBe(true);
    expect(freshness.shouldRegenerate).toBe(true);
  });

  test("treats surfaced baselines with no timestamp as unknown age", () => {
    expect(discoveryFreshness(undefined, true, now)).toMatchObject({
      label: "unknown age",
      known: false,
      stale: true,
      shouldRegenerate: true,
    });
    expect(discoveryFreshness(undefined, false, now).shouldRegenerate).toBe(false);
  });
});
