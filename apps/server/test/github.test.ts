import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HttpError } from "../src/http.js";
import { createGithub, parseRepo } from "../src/routes/github.js";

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

describe("GitHub tokens given to a page", () => {
  it("lets the page's readers read with it, until its owner removes it", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-"));
    const gh = createGithub({ dataDir, appSecret: "test-secret-for-github-tokens" });
    const server = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      gh.setToken("alice", "acme", "secret", "tok-a", "page-1");
      expect(gh.tokenFor("alice", "acme", "secret")).toMatchObject({ token: "tok-a", shared: false });
      expect(gh.tokenFor("bob", "acme", "secret", "page-1")).toMatchObject({ token: "tok-a", shared: true });
      // Not in another page, not for another repository, never as bob's own (to push with).
      expect(gh.tokenFor("bob", "acme", "secret", "page-2").token).toBeNull();
      expect(gh.tokenFor("bob", "acme", "other", "page-1").token).toBeNull();
      expect(gh.ownToken("bob", "acme", "secret")).toBeNull();
      // Bob's own token for all repositories comes before the page's.
      gh.setAllToken("bob", "tok-b");
      expect(gh.tokenFor("bob", "acme", "secret", "page-1")).toMatchObject({ token: "tok-b", shared: false });
      expect(gh.tokensOf("bob")).toEqual({ all: true, repos: [] });
      expect(gh.tokensOf("alice")).toEqual({ all: false, repos: ["acme/secret"] });
      gh.setAllToken("bob", null);
      gh.setToken("alice", "acme", "secret", null);
      expect(gh.tokenFor("bob", "acme", "secret", "page-1").token).toBeNull();
    } finally {
      if (server !== undefined) process.env.GITHUB_TOKEN = server;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("GitHub tokens tried in turn", () => {
  it("goes past an old token GitHub refuses, to the next one", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-"));
    const gh = createGithub({ dataDir, appSecret: "test-secret-for-github-tokens" });
    const server = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      gh.setToken("carl", "me", "private", "old-token");
      gh.setAllToken("carl", "new-token");
      const order = gh.tokensFor("carl", "me", "private").map((c) => c.token);
      expect(order).toEqual(["old-token", "new-token", null]);
      const { value, used } = await gh.withTokens(gh.tokensFor("carl", "me", "private"), async ({ token }) => {
        if (token !== "new-token") throw new HttpError(404, "github_not_found", "no");
        return "files";
      });
      expect([value, used.token]).toEqual(["files", "new-token"]);
      // None lets in: the most telling refusal is shown.
      await expect(
        gh.withTokens(gh.tokensFor("carl", "me", "private"), async ({ token }) => {
          throw token === "new-token" ? new HttpError(403, "github_forbidden", "no files") : new HttpError(404, "github_not_found", "no");
        }),
      ).rejects.toMatchObject({ code: "github_forbidden" });
      // Other failures (GitHub unreachable) stop at once.
      let tries = 0;
      await expect(
        gh.withTokens(gh.tokensFor("carl", "me", "private"), async () => {
          tries++;
          throw new HttpError(502, "github_unreachable", "down");
        }),
      ).rejects.toMatchObject({ code: "github_unreachable" });
      expect(tries).toBe(1);
    } finally {
      if (server !== undefined) process.env.GITHUB_TOKEN = server;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
