import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { DiscoveryFailure, type ChatFn, type WebBackend } from "../src/lib/discover.ts";
import type { DiscoveryRun } from "./discovery-health.ts";
import { DISCOVERY_UNAVAILABLE_MESSAGE, discoverWithProgress, discoveryRefusal, runDetect, runDiscover, setChat, setResolver, setRunReporter, setWebBackend } from "./operations.ts";

const web: WebBackend = { canSearch: true, search: async () => [], scrape: async () => "", sitemap: async () => [] };
const finish: ChatFn = async () => ({
  message: { role: "assistant", content: null },
  toolCalls: [{ id: "f", name: "finish", arguments: { summary: "No public developer surfaces.", description: "Acme makes anvils." } }],
});
const calling = (name: string, args: Record<string, unknown>): ChatFn => {
  let turn = 0;
  return async (...input) => (turn++ ? finish(...input) : { message: {}, toolCalls: [{ id: "t", name, arguments: args }] });
};

const originalFetch = globalThis.fetch;
let runs: DiscoveryRun[] = [];
beforeEach(() => {
  runs = [];
  globalThis.fetch = (async (input: string | URL | Request) =>
    String(input).startsWith("https://cloudflare-dns.com/")
      ? Response.json({ Status: 0, Answer: [{ type: 1, data: "1.1.1.1" }] })
      : new Response("not found", { status: 404 })) as typeof fetch;
  setResolver(async () => ({ exists: true, addresses: ["1.1.1.1"] }));
  setRunReporter(async (run) => void runs.push(run));
  setWebBackend(web);
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  setChat(null);
  setResolver(null);
  setRunReporter(null);
});

describe("a failed run", () => {
  test("is an error everywhere, and is reported", async () => {
    setChat(async () => { throw new DiscoveryFailure("model", "openai 401 invalid_api_key", true); });
    await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("openai 401 invalid_api_key");
    expect(await Effect.runPromise(Effect.flip(runDiscover("acme.com")))).toEqual({ error: DISCOVERY_UNAVAILABLE_MESSAGE });
    expect(runs).toEqual(Array(2).fill({ ok: false, source: "model", detail: "openai 401 invalid_api_key", permanent: true }));
  });

  test("includes one whose web backend never answered", async () => {
    setWebBackend({ ...web, search: async () => { throw new DiscoveryFailure("web", "context.dev search 401"); } });
    setChat(calling("web_search", { query: "acme" }));
    await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("context.dev search 401");
  });

  test("includes one where no page could be read", async () => {
    setWebBackend({ ...web, canSearch: false, scrape: async () => { throw new Error("timeout"); } });
    setChat(calling("scrape_page", { url: "https://acme.com/docs" }));
    await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("no search or page answered");
  });

  test("includes one where the sitemap failed and nothing else was tried", async () => {
    setWebBackend({ ...web, sitemap: async () => { throw new DiscoveryFailure("web", "context.dev sitemap 500"); } });
    setChat(calling("scrape_sitemap", { domain: "acme.com" }));
    await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("context.dev sitemap 500");
  });

  test("includes one where the model never finishes and records nothing", async () => {
    setChat(async () => ({ message: { role: "assistant", content: "" }, toolCalls: [] }));
    await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("recorded nothing");
  });
});

test("a completed run that finds nothing is a result", async () => {
  setChat(calling("web_search", { query: "acme" }));
  const result = await discoverWithProgress("acme.com", () => {});
  expect([result.usedLlm, result.surfaces, result.description]).toEqual([true, [], "Acme makes anvils."]);
  expect(runs).toEqual([{ ok: true }]);
});

describe("the address is validated before mapping", () => {
  test("only a bare public domain is accepted", () => {
    for (const domain of ["127.0.0.1", "localhost", "acme.com:8080", "acme.com#@127.0.0.1", "acme.com/../x", "user@acme.com", "acme.com?x", "a b.com", "acme.internal", "10.0.0.1.nip.io", "x.trycloudflare.com"]) {
      expect([domain, discoveryRefusal(domain)?.status]).toEqual([domain, 400]);
    }
    for (const domain of ["acme.com", "docs.acme.co.uk", "acme.dev"]) expect([domain, discoveryRefusal(domain)]).toEqual([domain, null]);
  });

  test("a domain that does not exist, or is not on the public internet, is never requested", async () => {
    globalThis.fetch = (() => { throw new Error("must not be called"); }) as unknown as typeof fetch;
    setChat(finish);
    for (const [answer, message] of [
      [{ exists: false, addresses: [] }, "acme.com does not exist"],
      [{ exists: true, addresses: ["1.1.1.1", "169.254.169.254"] }, "acme.com is not a public address"],
    ] as const) {
      setResolver(async () => ({ ...answer, addresses: [...answer.addresses] }));
      expect(await Effect.runPromise(runDetect("acme.com"))).toEqual({ domain: "acme.com", found: [], mcp: [], errors: [message] });
      const result = await Effect.runPromise(runDiscover("acme.com"));
      expect([result.summary, result.surfaces, result.usedLlm]).toEqual([message, [], false]);
    }
    expect(runs).toEqual([]);
  });
});
