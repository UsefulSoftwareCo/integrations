import { expect, test } from "bun:test";
import { contextWeb, naiveWeb } from "./contextdev.ts";
import { DiscoveryFailure } from "./discover.ts";
import { AddressRefused } from "./public-fetch.ts";

test("a page address is validated before it is handed to the reader", async () => {
  const web = contextWeb("key", async () => { throw new Error("must not be called"); });
  await expect(web.scrape("http://169.254.169.254/latest")).rejects.toBeInstanceOf(AddressRefused);
  await expect(web.sitemap("169.254.169.254")).rejects.toBeInstanceOf(AddressRefused);
});

test("a refused account is a failure, not an empty answer", async () => {
  const web = contextWeb("key", async () => new Response("", { status: 401 }));
  await expect(web.search("acme docs")).rejects.toBeInstanceOf(DiscoveryFailure);
  await expect(web.scrape("https://1.1.1.1/")).rejects.toBeInstanceOf(DiscoveryFailure);
  await expect(web.sitemap("1.1.1.1")).rejects.toBeInstanceOf(DiscoveryFailure);
});

test("a page without content was not read", async () => {
  await expect(contextWeb("key", async () => Response.json({})).scrape("https://1.1.1.1/")).rejects.toThrow("no readable content");
  await expect(naiveWeb(async () => new Response("")).scrape("https://1.1.1.1/")).rejects.toThrow("no readable content");
});
