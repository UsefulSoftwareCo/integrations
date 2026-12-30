import { afterEach, expect, test } from "bun:test";
import type { ChatFn } from "../src/lib/discover.ts";
import type { DiscoveryRun } from "./discovery-health.ts";
import type { Env } from "./env.ts";
import { applyToLedger, costUsd, dailyBudget } from "./mapping-budget.ts";
import { McpDurableObject } from "./mcp-do.ts";
import { discoverWithProgress, setBudget, setChat, setResolver, setRunReporter, setWebBackend } from "./operations.ts";

const storage = () => {
  const rows = new Map<string, unknown>();
  return { get: async <T>(key: string) => rows.get(key) as T | undefined, put: async (key: string, value: unknown) => void rows.set(key, value) };
};
const envWith = (limit: string): Pick<Env, "MCP" | "MAPPING_DAILY_USD"> => {
  const ledger = new McpDurableObject({ storage: storage() }, {} as Env);
  return { MAPPING_DAILY_USD: limit, MCP: { idFromName: (name) => name, get: () => ({ fetch: (request) => ledger.fetch(request) }) } };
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
  const reserve = dailyBudget(envWith("2"));
  const first = await reserve();
  expect(first).not.toBeNull();
  expect(await reserve()).not.toBeNull();
  expect(await reserve()).toBeNull();
  await first!.settle(0.2);
  expect(await reserve()).toBeNull();
});

test("runs that start together share the same room, whatever the setting says", async () => {
  for (const [setting, room] of [["2", 2], ["Infinity", 6], ["lots", 6], ["0", 0]] as const) {
    const reserve = dailyBudget(envWith(setting));
    const granted = (await Promise.all(Array.from({ length: 12 }, reserve))).filter(Boolean);
    expect([setting, granted.length]).toEqual([setting, room]);
  }
});

test("room returns once runs cost less than they reserved, and on the next day", async () => {
  const s = storage();
  const reserve = { reserve: 1, limit: 2 };
  expect((await applyToLedger(s, reserve, "2026-01-01")).ok).toBe(true);
  expect((await applyToLedger(s, { settle: 0.3, reserved: 1, day: "2026-01-01" }, "2026-01-01")).usd).toBeCloseTo(0.3);
  expect((await applyToLedger(s, reserve, "2026-01-01")).ok).toBe(true);
  expect((await applyToLedger(s, reserve, "2026-01-01")).ok).toBe(false);
  expect(await applyToLedger(s, { settle: 0.4, reserved: 1, day: "2026-01-01" }, "2026-01-02")).toEqual({ day: "2026-01-02", usd: 0.4, ok: true });
});

test("a run is charged, stops at its own limit, and is refused without room", async () => {
  globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
  setResolver(async () => ({ exists: true, addresses: ["1.1.1.1"] }));
  setWebBackend({ canSearch: true, search: async () => [], scrape: async () => "text", sitemap: async () => [] });
  const runs: DiscoveryRun[] = [];
  setRunReporter(async (run) => void runs.push(run));
  let calls = 0;
  const costly: ChatFn = async () => {
    calls++;
    return { message: {}, toolCalls: [{ id: "1", name: "web_search", arguments: { query: "x" } }], usage: { inputTokens: 200_000, cachedTokens: 0, outputTokens: 0 } };
  };
  setChat(costly);
  setBudget(dailyBudget(envWith("1.9")));
  await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("cost more than $1");
  expect(calls).toBe(2);
  await expect(discoverWithProgress("acme.com", () => {})).rejects.toThrow("today's limit");
  expect(calls).toBe(2);
  expect(runs).toHaveLength(1);
});
