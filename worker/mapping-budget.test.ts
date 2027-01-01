import { afterEach, expect, test } from "bun:test";
import type { ChatFn } from "../src/lib/discover.ts";
import type { DiscoveryRun } from "./discovery-health.ts";
import type { Env } from "./env.ts";
import { applyToLedger, costUsd, mappingBudget } from "./mapping-budget.ts";
import { McpDurableObject } from "./mcp-do.ts";
import { openAiChat } from "./openai.ts";
import { discoverWithProgress, setBudget, setChat, setResolver, setRunReporter, setWebBackend } from "./operations.ts";

const storage = () => {
  const rows = new Map<string, unknown>();
  return { get: async <T>(key: string) => rows.get(key) as T | undefined, put: async (key: string, value: unknown) => void rows.set(key, value) };
};
const envWith = (limit: string, total = "100"): Pick<Env, "MCP" | "MAPPING_DAILY_USD" | "MAPPING_TOTAL_USD"> => {
  const ledger = new McpDurableObject({ storage: storage() }, {} as Env);
  return { MAPPING_DAILY_USD: limit, MAPPING_TOTAL_USD: total, MCP: { idFromName: (name) => name, get: () => ({ fetch: (request) => ledger.fetch(request) }) } };
};
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setBudget(null);
  setChat(null);
  setResolver(null);
  setRunReporter(null);
});

test("prices a call, and never treats an unknown one as free", () => {
  expect(costUsd({ inputTokens: 100_000, cachedTokens: 80_000, outputTokens: 1000 })).toBeCloseTo(0.085);
  expect(costUsd({ inputTokens: 300_000, cachedTokens: 0, outputTokens: 0 })).toBeCloseTo(1.5);
  expect(costUsd(undefined)).toBeGreaterThan(0);
});

test("a reservation holds its full amount until the run settles", async () => {
  const reserve = mappingBudget(envWith("2"));
  const first = await reserve();
  expect(first).not.toBeNull();
  expect(await reserve()).not.toBeNull();
  expect(await reserve()).toBeNull();
  await first!.settle(0.2);
  expect(await reserve()).toBeNull();
});

test("runs that start together share the same room, whatever the setting says", async () => {
  for (const [setting, room] of [["2", 2], ["Infinity", 6], ["lots", 6], ["0", 0]] as const) {
    const reserve = mappingBudget(envWith(setting));
    const granted = (await Promise.all(Array.from({ length: 12 }, reserve))).filter(Boolean);
    expect([setting, granted.length]).toEqual([setting, room]);
  }
});

test("room returns once runs cost less than they reserved, and on the next day", async () => {
  const s = storage();
  const reserve = { reserve: 1, limit: 2, totalLimit: 100 };
  expect((await applyToLedger(s, reserve, "2026-01-01")).ok).toBe(true);
  expect((await applyToLedger(s, { settle: 0.3, reserved: 1, day: "2026-01-01", inTotal: true }, "2026-01-01")).usd).toBeCloseTo(0.3);
  expect((await applyToLedger(s, reserve, "2026-01-01")).ok).toBe(true);
  expect((await applyToLedger(s, reserve, "2026-01-01")).ok).toBe(false);
  expect(await applyToLedger(s, { settle: 0.4, reserved: 1, day: "2026-01-01", inTotal: true }, "2026-01-02")).toMatchObject({ day: "2026-01-02", usd: 0.4, ok: true });
});

test("the total outlasts the day, and nothing runs beyond it", async () => {
  const s = storage();
  const reserve = { reserve: 1, limit: 6, totalLimit: 2.5 };
  for (const day of ["2026-01-01", "2026-01-02"]) {
    expect((await applyToLedger(s, reserve, day)).ok).toBe(true);
    await applyToLedger(s, { settle: 0.8, reserved: 1, day, inTotal: true }, day);
  }
  const refused = await applyToLedger(s, reserve, "2026-01-03");
  expect(refused).toMatchObject({ day: "2026-01-03", usd: 0, ok: false });
  expect(refused.total).toBeCloseTo(1.6);
  // Raising the setting is enough to go on.
  expect((await applyToLedger(s, { ...reserve, totalLimit: 3 }, "2026-01-03")).ok).toBe(true);
  // A run that ends after midnight still gives its reservation back to the total.
  expect((await applyToLedger(s, { settle: 0.1, reserved: 1, day: "2026-01-03", inTotal: true }, "2026-01-04")).total).toBeCloseTo(1.7);
});

test("the total starts with the day on which it was introduced, not with an older one", async () => {
  const reserve = { reserve: 1, limit: 6, totalLimit: 3 };
  for (const [day, total] of [["2026-01-02", 2.5], ["2026-01-01", 1]] as const) {
    const s = storage();
    await s.put("ledger", { day, usd: 1.5 });
    expect((await applyToLedger(s, reserve, "2026-01-02")).total).toBe(total);
  }
});

test("versions that overlap during a deploy or a rollback don't lower the total", async () => {
  const s = storage();
  await s.put("total", 3);
  // Reserved by an older version, which neither sent a total limit nor says so now.
  await applyToLedger(s, { settle: 0.1, reserved: 1, day: "2026-01-01" } as never, "2026-01-01");
  expect(await s.get<number>("total")).toBeCloseTo(3.1);
  expect((await applyToLedger(s, { reserve: 1, limit: 6 } as never, "2026-01-01")).ok).toBe(false);
  // An older ledger grants a run without knowing the total.
  const older = { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({ day: "2026-01-01", usd: 1, ok: true }) }) };
  expect(await mappingBudget({ MAPPING_TOTAL_USD: "3", MCP: older })()).toBeNull();
});

test("the total setting bounds runs that start together, and a broken one falls back", async () => {
  for (const [setting, room] of [["3", 3], ["0", 0], ["Infinity", 30], ["lots", 30]] as const) {
    const reserve = mappingBudget(envWith("50", setting));
    const granted = (await Promise.all(Array.from({ length: 40 }, reserve))).filter(Boolean);
    expect([setting, granted.length]).toEqual([setting, room]);
  }
});

test("a run is charged, stops at its own limit, and is refused without room", async () => {
  globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
  setResolver(async () => ({ exists: true, addresses: ["1.1.1.1"] }));
  setWebBackend({ canSearch: true, search: async () => [], scrape: async () => "text", sitemap: async () => [] });
  const runs: DiscoveryRun[] = [];
  setRunReporter(async (run) => void runs.push(run));
  let calls = 0;
  const costly: ChatFn = async (_messages, _tools, charge) => {
    calls++;
    charge!({ inputTokens: 200_000, cachedTokens: 0, outputTokens: 0 });
    return { message: {}, toolCalls: [{ id: "1", name: "web_search", arguments: { query: "x" } }] };
  };
  setChat(costly);
  setBudget(mappingBudget(envWith("1.9")));
  await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("cost more than $1");
  expect(calls).toBe(2);
  await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("reached its limit");
  expect(calls).toBe(2);
  expect(runs).toHaveLength(1);
});

test("a run that fails on useless replies is charged for them", async () => {
  globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
  setResolver(async () => ({ exists: true, addresses: ["1.1.1.1"] }));
  setWebBackend({ canSearch: true, search: async () => [], scrape: async () => "text", sitemap: async () => [] });
  setChat(openAiChat("sk", "m", "https://api.test", async () => Response.json({ usage: { prompt_tokens: 100_000, completion_tokens: 0 } }), async () => {}));
  const env = envWith("10", "1.5");
  setBudget(mappingBudget(env));
  await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("no message in the reply");
  // Three attempts at $0.25 leave no room for another reservation.
  await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("reached its limit");
});

test("a run stops retrying once it has used up its own limit", async () => {
  globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
  setResolver(async () => ({ exists: true, addresses: ["1.1.1.1"] }));
  setWebBackend({ canSearch: true, search: async () => [], scrape: async () => "text", sitemap: async () => [] });
  let calls = 0;
  setChat(openAiChat("sk", "m", "https://api.test", async () => {
    calls++;
    return Response.json({ usage: { prompt_tokens: 220_000, completion_tokens: 0 } });
  }, async () => {}));
  setBudget(mappingBudget(envWith("10")));
  await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("no message in the reply");
  expect(calls).toBe(2);
});
