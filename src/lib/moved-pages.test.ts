import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import moved from "../../moved-pages.json";
import { movedPage } from "./moved-pages.ts";

const DOMAINS = new URL("../../domains", import.meta.url).pathname;
const slugsOf = (domain: string): string[] => {
  const file = `${DOMAINS}/${domain}/integrations.json`;
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).surfaces.map((s: { slug: string }) => s.slug) : [];
};
const entries = Object.entries(moved as Record<string, Record<string, string>>).flatMap(([domain, slugs]) => Object.entries(slugs).map(([from, to]) => ({ domain, from, to })));

test("every listed page forwards to a page that exists", () => {
  expect(entries.filter(({ domain, to }) => !slugsOf(domain).includes(to))).toEqual([]);
});

test("no listed old address is a page again", () => {
  expect(entries.filter(({ domain, from }) => slugsOf(domain).includes(from))).toEqual([]);
});

test("forwards only listed addresses, and only to an existing page", () => {
  const all = () => true;
  expect(movedPage("xfeedapi.com", "mcp-server", all)).toBe("xfeedapi-hosted-mcp");
  expect(movedPage("xfeedapi.com", "mcp-server", () => false)).toBeUndefined();
  for (const [domain, slug] of [["xfeedapi.com", "no-such-page"], ["stripe.com", "mcp-server"], ["constructor", "name"], ["xfeedapi.com", "constructor"], ["__proto__", "toString"]]) expect(movedPage(domain, slug, all)).toBeUndefined();
});
