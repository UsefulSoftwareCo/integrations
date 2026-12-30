import { describe, expect, test } from "bun:test";
import { domainFromUrlPath, pageWithoutWww } from "../domain-input.ts";

describe("domain URL route input", () => {
  test("extracts hostnames from HTTP and HTTPS URLs", () => {
    expect(domainFromUrlPath("/https://example.com/")).toBe("example.com");
    expect(domainFromUrlPath("/http://example.com/")).toBe("example.com");
  });

  test("uses only the hostname from a full URL", () => {
    expect(domainFromUrlPath("/https://example.com/docs/page")).toBe("example.com");
  });

  test("does not interpret bare domains or malformed URLs as URL routes", () => {
    expect(domainFromUrlPath("/example.com/")).toBeNull();
    expect(domainFromUrlPath("/https:///")).toBeNull();
  });
});

describe("www addresses without a page", () => {
  test("lead to the page without www.", () => {
    expect(pageWithoutWww("/www.example.com")).toBe("/example.com/");
    expect(pageWithoutWww("/WWW.Example.com/")).toBe("/example.com/");
  });

  test("leave everything else alone", () => {
    for (const path of ["/", "/www.example.com/some-server/", "/www.example.com/logo.png", "/example.com/", "/www.com/", "/www./example.com/", "/api/www.example.com/discovery", "//www.example.com/", "/www.example.com@other.example/", "/www.%2F%2Fother.example/", "/www.example.com\\other.example/"]) {
      expect(pageWithoutWww(path)).toBeNull();
    }
  });
});
