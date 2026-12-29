import { describe, expect, test } from "bun:test";
import { AddressRefused, createPublicFetch, isPublicIp, validateAddress, type Resolve } from "./public-fetch.ts";

const dns = (records: Record<string, string[]>): Resolve => async (host) => ({ exists: host in records, addresses: records[host] ?? [] });

describe("isPublicIp", () => {
  test("accepts ordinary addresses", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2001:4860:4860::8888"]) expect([ip, isPublicIp(ip)]).toEqual([ip, true]);
  });

  test("rejects addresses that are not publicly routable", () => {
    for (const ip of [
      "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "168.63.129.16", "169.254.169.254", "172.16.0.1", "172.31.255.255",
      "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::", "::1", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1",
      "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "999.1.1.1", "not-an-ip", "1::2::3",
    ]) expect([ip, isPublicIp(ip)]).toEqual([ip, false]);
  });
});

describe("validateAddress", () => {
  const resolve = dns({ "good.com": ["1.1.1.1"], "inside.com": ["10.0.0.5"], "mixed.com": ["1.1.1.1", "192.168.0.1"], "v6.com": ["fe80::1"], "empty.com": [] });

  test("accepts a public host", async () => {
    expect((await validateAddress("https://good.com/mcp", resolve)).addresses).toEqual(["1.1.1.1"]);
  });

  test("rejects unsupported addresses in every spelling", async () => {
    for (const url of [
      "https://inside.com/", "https://mixed.com/", "https://v6.com/", "https://empty.com/", "https://missing.com/",
      "http://localhost/", "http://127.0.0.1/", "http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/", "http://[::1]/",
      "http://[::ffff:169.254.169.254]/", "http://service.internal/", "ftp://good.com/", "file:///etc/hosts", "https://user:pw@good.com/", "nope",
    ]) await expect(validateAddress(url, resolve)).rejects.toBeInstanceOf(AddressRefused);
  });
});

describe("createPublicFetch", () => {
  const resolve = dns({ "good.com": ["1.1.1.1"], "other.com": ["8.8.8.8"], "inside.com": ["10.0.0.5"] });
  const site = (routes: Record<string, Response>) => {
    const seen: Array<{ url: string; method: string; body: unknown; auth: string | null; addresses: readonly string[] }> = [];
    const fetchIt = createPublicFetch(async (url, init, addresses) => {
      seen.push({ url: url.toString(), method: init.method ?? "GET", body: init.body, auth: new Headers(init.headers).get("authorization"), addresses });
      return routes[url.toString()] ?? new Response("missing", { status: 404 });
    }, resolve);
    return { seen, fetchIt };
  };
  const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });

  test("follows a redirect to another public host, without credentials", async () => {
    const { seen, fetchIt } = site({ "https://good.com/a": redirect("https://other.com/b", 307), "https://other.com/b": new Response("ok") });
    const res = await fetchIt("https://good.com/a", { method: "POST", body: "x", headers: { authorization: "secret" } });
    expect(await res.text()).toBe("ok");
    expect(seen.map((s) => [s.url, s.method, s.body, s.auth, s.addresses])).toEqual([
      ["https://good.com/a", "POST", "x", "secret", ["1.1.1.1"]],
      ["https://other.com/b", "POST", "x", null, ["8.8.8.8"]],
    ]);
  });

  test("validates the address of every redirect before requesting it", async () => {
    for (const location of ["http://169.254.169.254/", "https://inside.com/", "http://localhost:8080/", "//10.0.0.1/", "file:///etc/hosts"]) {
      const { seen, fetchIt } = site({ "https://good.com/a": redirect(location) });
      await expect(fetchIt("https://good.com/a")).rejects.toBeInstanceOf(AddressRefused);
      expect(seen).toHaveLength(1);
    }
  });

  test("stops after a bounded number of redirects", async () => {
    const { seen, fetchIt } = site({ "https://good.com/loop": redirect("/loop") });
    await expect(fetchIt("https://good.com/loop")).rejects.toThrow("too many redirects");
    expect(seen).toHaveLength(6);
  });
});
