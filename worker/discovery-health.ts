/**
 * Whether the discovery agent works, kept in KV and shown on /healthz. The
 * nightly sync reads it and fails when discovery does, so a dead model key
 * turns a workflow red the same day.
 */
import type { Env } from "./env.ts";

export type DiscoveryRun = { ok: true } | { ok: false; source: "model" | "web" | "internal"; detail: string; permanent: boolean };

type HealthEnv = Pick<Env, "DISCOVERY">;
/** The current streak of failed runs; `{}` when the last run worked. Times
 * rather than a count: runs overlap, and KV has no atomic increment. */
interface Stored {
  since?: string;
  latest?: string;
  source?: string;
  permanent?: boolean;
}

/** `__` keys are not domains: the catalog sync skips them. */
export const DISCOVERY_HEALTH_KEY = "__discovery_health__";
/** A failed run can be a passing problem. Failing again this much later, with no
 * success in between, is an outage. */
const FAILING_AFTER_MS = 10 * 60_000;

async function read(env: HealthEnv): Promise<Stored> {
  const raw = await env.DISCOVERY.get(DISCOVERY_HEALTH_KEY);
  return raw ? (JSON.parse(raw) as Stored) : {};
}

/** Never throws: bookkeeping must not decide the fate of a run. */
export async function recordRun(env: HealthEnv, run: DiscoveryRun, now = new Date().toISOString()): Promise<void> {
  if (!run.ok) console.error(`discovery run failed: ${run.source}: ${run.detail}`);
  try {
    const before = await read(env);
    if (run.ok && !before.since) return;
    const after: Stored = run.ok
      ? {}
      : { since: before.since ?? now, latest: now, source: run.source, permanent: run.permanent };
    await env.DISCOVERY.put(DISCOVERY_HEALTH_KEY, JSON.stringify(after));
  } catch (error) {
    console.error(`discovery health not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Public, so it names the part that fails and since when, not the error. */
export async function discoveryHealth(env: HealthEnv): Promise<{ status: "ok" | "failing" | "unknown"; source?: string; since?: string }> {
  try {
    const { since, latest, source, permanent } = await read(env);
    const lasting = since && latest && Date.parse(latest) - Date.parse(since) >= FAILING_AFTER_MS;
    return permanent || lasting ? { status: "failing", source, since } : { status: "ok" };
  } catch {
    return { status: "unknown" };
  }
}
