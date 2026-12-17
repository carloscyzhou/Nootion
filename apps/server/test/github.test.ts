import { describe, expect, it } from "vitest";
import { parseRepo } from "../src/routes/github.js";

describe("GitHub repository addresses", () => {
  it("reads the usual forms", () => {
    expect(parseRepo("https://github.com/btronquo/Nootion")).toEqual({ owner: "btronquo", repo: "Nootion", ref: null });
    expect(parseRepo("github.com/a/b.git")).toEqual({ owner: "a", repo: "b", ref: null });
    expect(parseRepo("a/b")).toEqual({ owner: "a", repo: "b", ref: null });
    expect(parseRepo("git@github.com:a/b.git")).toEqual({ owner: "a", repo: "b", ref: null });
    expect(parseRepo("https://github.com/a/b/tree/develop/docs")).toEqual({ owner: "a", repo: "b", ref: "develop" });
    expect(parseRepo("https://github.com/a/b?tab=readme")).toEqual({ owner: "a", repo: "b", ref: null });
  });
  it("refuses what isn't one", () => {
    expect(parseRepo("hello")).toBeNull();
    expect(parseRepo("https://github.com/a")).toBeNull();
    expect(parseRepo("https://github.com/a/b c")).toBeNull();
  });
});

import { parseProxy } from "../src/routes/github.js";
describe("GitHub proxy addresses", () => {
  it("takes HTTP and SOCKS proxies, without credentials in the address", () => {
    expect(parseProxy("socks5://127.0.0.1:1080")?.protocol).toBe("socks5:");
    expect(parseProxy("http://proxy.lan:8080")?.hostname).toBe("proxy.lan");
    expect(parseProxy("socks5://u:p@h:1")).toBeNull();
    expect(parseProxy("ftp://h:1")).toBeNull();
    expect(parseProxy("nonsense")).toBeNull();
  });
});

import { readmeHtml } from "../src/routes/github.js";
describe("README HTML", () => {
  it("keeps images, drops layout tags, turns badges into links", () => {
    const out = readmeHtml('<div align="center"><br><img src="logo.svg" width="200"><br></div>\n[![Build](https://x/b.svg)](https://ci)');
    expect(out).toContain("![](logo.svg)");
    expect(out).not.toMatch(/<div|<br/);
    expect(out).toContain("[Build](https://ci)");
  });
});
