/**
 * What mapping may cost per day and in total, across all visitors. The rate
 * limiter caps one address; this caps the bill.
 *
 * One Durable Object instance holds the ledger, so runs that start at the same
 * moment see each other. A run first reserves the most it may cost, and swaps
 * that for what it did cost when it ends. A run that never ends keeps its
 * reservation until the day is over, and in the total for good.
 */
import type { Usage } from "../src/lib/discover.ts";
import type { Env } from "./env.ts";

/** The most one run may cost. No new model call starts beyond it. */
export const RUN_LIMIT_USD = 1;
const DEFAULT_DAILY_USD = 6;
const DEFAULT_TOTAL_USD = 30;

/** gpt-5.4 list prices per million tokens, and those for a long context. */
const PRICE = { input: 2.5, cached: 0.25, output: 15 };
const LONG_CONTEXT_TOKENS = 272_000;
const LONG_PRICE = { input: 5, cached: 0.5, output: 22.5 };
/** Charged when a reply doesn't say what it used, so it can't count as free. */
const UNKNOWN_USAGE_USD = 0.25;

export function costUsd(usage: Usage | undefined): number {
  if (!usage) return UNKNOWN_USAGE_USD;
  const price = usage.inputTokens > LONG_CONTEXT_TOKENS ? LONG_PRICE : PRICE;
  return ((usage.inputTokens - usage.cachedTokens) * price.input + usage.cachedTokens * price.cached + usage.outputTokens * price.output) / 1e6;
}

export interface Reservation {
  settle(spentUsd: number): Promise<void>;
}
/** Null when the day's or the total budget has no room for another run. */
export type Reserve = () => Promise<Reservation | null>;

export interface LedgerStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}
interface Ledger {
  day: string;
  usd: number;
}
type LedgerRequest = { reserve: number; limit: number; totalLimit: number } | { settle: number; reserved: number; day: string; inTotal: boolean };
/** `total` is everything spent since the ledger began to count it. */
export type LedgerReply = Ledger & { total: number; ok: boolean };

/** The ledger's side, inside the Durable Object, which calls it one at a time. */
export async function applyToLedger(storage: LedgerStorage, request: LedgerRequest, today = new Date().toISOString().slice(0, 10)): Promise<LedgerReply> {
  const stored = await storage.get<Ledger>("ledger");
  const ledger: Ledger = stored?.day === today ? stored : { day: today, usd: 0 };
  // The total starts with the day on which it was introduced.
  let total = (await storage.get<number>("total")) ?? ledger.usd;
  let ok = true;
  if ("reserve" in request) {
    ok = ledger.usd + request.reserve <= request.limit && total + request.reserve <= request.totalLimit;
    if (ok) {
      ledger.usd += request.reserve;
      total += request.reserve;
    }
  } else {
    // A reservation from yesterday is no longer in this day, but still in the total.
    ledger.usd = Math.max(0, ledger.usd + request.settle - (request.day === today ? request.reserved : 0));
    // One that an older version made, before a deploy, never was in the total.
    total = Math.max(0, total + request.settle - (request.inTotal ? request.reserved : 0));
  }
  await Promise.all([storage.put("ledger", ledger), storage.put("total", total)]);
  return { ...ledger, total, ok };
}

const LEDGER_URL = "https://mapping-budget/ledger";
export const isLedgerRequest = (request: Request): boolean => new URL(request.url).hostname === "mapping-budget";

const usdSetting = (value: string | undefined, fallback: number): number => {
  const configured = Number(value ?? fallback);
  return Number.isFinite(configured) ? configured : fallback;
};

export function mappingBudget(env: Pick<Env, "MCP" | "MAPPING_DAILY_USD" | "MAPPING_TOTAL_USD">): Reserve {
  const limit = usdSetting(env.MAPPING_DAILY_USD, DEFAULT_DAILY_USD);
  const totalLimit = usdSetting(env.MAPPING_TOTAL_USD, DEFAULT_TOTAL_USD);
  const used = (ledger: LedgerReply): string =>
    `$${ledger.usd.toFixed(2)} of $${limit} used or reserved today, $${ledger.total.toFixed(2)} of $${totalLimit} in total`;
  const ask = async (body: LedgerRequest): Promise<LedgerReply> => {
    const ledger = env.MCP.get(env.MCP.idFromName("mapping-budget"));
    const res = await ledger.fetch(new Request(LEDGER_URL, { method: "POST", body: JSON.stringify(body) }));
    if (!res.ok) throw new Error(`mapping budget: HTTP ${res.status}`);
    return (await res.json()) as LedgerReply;
  };
  return async () => {
    const reserved = await ask({ reserve: RUN_LIMIT_USD, limit, totalLimit });
    // During a deploy an older ledger can answer, which doesn't know the total.
    if (reserved.total === undefined) return null;
    if (!reserved.ok) {
      console.error(`mapping budget: no room, ${used(reserved)}`);
      return null;
    }
    return {
      settle: async (spent) => {
        const after = await ask({ settle: spent, reserved: RUN_LIMIT_USD, day: reserved.day, inTotal: true });
        console.log(`mapping run cost $${spent.toFixed(4)}, ${used(after)}`);
      },
    };
  };
}
