/**
 * What mapping may cost per day, across all visitors. The rate limiter caps one
 * address; this caps the bill.
 *
 * One Durable Object instance holds the day's ledger, so runs that start at the
 * same moment see each other. A run first reserves the most it may cost, and
 * swaps that for what it did cost when it ends. A run that never ends keeps its
 * reservation until the day is over.
 */
import type { Env } from "./env.ts";

export interface Usage {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

/** The most one run may cost. No new model call starts beyond it. */
export const RUN_LIMIT_USD = 1;
const DEFAULT_DAILY_USD = 6;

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
/** Null when today's budget has no room for another run. */
export type Reserve = () => Promise<Reservation | null>;

export interface LedgerStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}
interface Ledger {
  day: string;
  usd: number;
}
type LedgerRequest = { reserve: number; limit: number } | { settle: number; reserved: number; day: string };
export type LedgerReply = Ledger & { ok: boolean };

/** The ledger's side, inside the Durable Object, which calls it one at a time. */
export async function applyToLedger(storage: LedgerStorage, request: LedgerRequest, today = new Date().toISOString().slice(0, 10)): Promise<LedgerReply> {
  const stored = await storage.get<Ledger>("ledger");
  const ledger: Ledger = stored?.day === today ? stored : { day: today, usd: 0 };
  let ok = true;
  if ("reserve" in request) {
    ok = ledger.usd + request.reserve <= request.limit;
    if (ok) ledger.usd += request.reserve;
  } else {
    // A reservation from yesterday is no longer in this ledger.
    ledger.usd = Math.max(0, ledger.usd + request.settle - (request.day === today ? request.reserved : 0));
  }
  await storage.put("ledger", ledger);
  return { ...ledger, ok };
}

const LEDGER_URL = "https://mapping-budget/ledger";
export const isLedgerRequest = (request: Request): boolean => new URL(request.url).hostname === "mapping-budget";

export function dailyBudget(env: Pick<Env, "MCP" | "MAPPING_DAILY_USD">): Reserve {
  const configured = Number(env.MAPPING_DAILY_USD ?? DEFAULT_DAILY_USD);
  const limit = Number.isFinite(configured) ? configured : DEFAULT_DAILY_USD;
  const ask = async (body: LedgerRequest): Promise<LedgerReply> => {
    const ledger = env.MCP.get(env.MCP.idFromName("mapping-budget"));
    const res = await ledger.fetch(new Request(LEDGER_URL, { method: "POST", body: JSON.stringify(body) }));
    if (!res.ok) throw new Error(`mapping budget: HTTP ${res.status}`);
    return (await res.json()) as LedgerReply;
  };
  return async () => {
    const reserved = await ask({ reserve: RUN_LIMIT_USD, limit });
    if (!reserved.ok) {
      console.error(`mapping budget: no room, $${reserved.usd.toFixed(2)} of $${limit} used or reserved today`);
      return null;
    }
    return {
      settle: async (spent) => {
        const after = await ask({ settle: spent, reserved: RUN_LIMIT_USD, day: reserved.day });
        console.log(`mapping run cost $${spent.toFixed(4)}, $${after.usd.toFixed(2)} of $${limit} used or reserved today`);
      },
    };
  };
}
