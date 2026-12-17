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
