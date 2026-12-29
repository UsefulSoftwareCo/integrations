import { expect, test } from "bun:test";
import { discoveryHealth, recordRun, type DiscoveryRun } from "./discovery-health.ts";

const kv = () => {
  const rows = new Map<string, string>();
  return { DISCOVERY: { get: async (key: string) => rows.get(key) ?? null, put: async (key: string, value: string) => void rows.set(key, value) } };
};
const failed = (permanent: boolean): DiscoveryRun => ({ ok: false, source: "model", detail: "openai 500", permanent });

test("a problem that lasts becomes an outage, and a success ends it", async () => {
  const env = kv();
  expect(await discoveryHealth(env)).toEqual({ status: "ok" });
  await Promise.all([1, 2, 3].map(() => recordRun(env, failed(false), "2026-01-01T00:00:00Z")));
  expect(await discoveryHealth(env)).toEqual({ status: "ok" });
  await recordRun(env, failed(false), "2026-01-01T00:10:00Z");
  expect(await discoveryHealth(env)).toEqual({ status: "failing", source: "model", since: "2026-01-01T00:00:00Z" });
  await recordRun(env, { ok: true });
  expect(await discoveryHealth(env)).toEqual({ status: "ok" });
});

test("a problem that cannot fix itself is an outage at once", async () => {
  const env = kv();
  await recordRun(env, failed(true), "2026-01-01T00:00:00Z");
  expect(await discoveryHealth(env)).toEqual({ status: "failing", source: "model", since: "2026-01-01T00:00:00Z" });
});

test("broken storage does not break the run", async () => {
  const env = { DISCOVERY: { get: async () => Promise.reject(new Error("down")), put: async () => {} } };
  await recordRun(env, { ok: true });
  expect(await discoveryHealth(env)).toEqual({ status: "unknown" });
});
