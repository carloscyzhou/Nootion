import { describe, expect, it } from "vitest";
import { headingAnchors, linkInRepo, githubBlockFor, parseFileUrl } from "./githubAddress";

describe("GitHub addresses pasted in a page", () => {
  it("reads a file's address, with its lines", () => {
    expect(parseFileUrl("https://github.com/o/r/blob/main/src/a%20b.ts#L10-L20")).toEqual({
      owner: "o",
      repo: "r",
      ref: "main",
      path: "src/a b.ts",
      lines: [10, 20],
    });
    expect(parseFileUrl("https://github.com/o/r/blob/dev/README.md#L5")?.lines).toEqual([5, 5]);
    expect(parseFileUrl("https://raw.githubusercontent.com/o/r/main/x.py")?.path).toBe("x.py");
    expect(parseFileUrl("https://github.com/o/r")).toBeNull();
  });
  it("makes a block of a file or a repository, a link of the rest", () => {
    expect(githubBlockFor("https://github.com/o/r/blob/main/a.ts")?.type).toBe("githubFile");
    expect(githubBlockFor("https://github.com/o/r")?.type).toBe("githubRepo");
    expect(githubBlockFor("https://github.com/o/r/issues/1")).toBeNull();
    expect(githubBlockFor("see https://github.com/o/r")).toBeNull();
  });
});

describe("Links inside a repository", () => {
  const r = { owner: "Me", repo: "App", ref: "feature/x" };
  it("are followed there, on the branch shown", () => {
    expect(linkInRepo("https://github.com/me/app/blob/feature/x/docs/a%20b.md#%E5%AE%89%E8%A3%85", r)).toEqual({ path: "docs/a b.md", section: "安装" });
    expect(linkInRepo("https://github.com/me/app/tree/HEAD/docs/", r)).toEqual({ path: "docs", section: "" });
    expect(linkInRepo("https://github.com/me/app#start", r)).toEqual({ path: "", section: "start" });
    expect(linkInRepo("https://github.com/me/app/blob/main/a.md", r)).toBeNull();
    expect(linkInRepo("https://github.com/me/app/issues/1", r)).toBeNull();
    expect(linkInRepo("https://github.com/me/other/blob/feature/x/a.md", r)).toBeNull();
  });
  it("find sections as GitHub names them", () => {
    expect(headingAnchors(["Getting started!", "🚀 启动", "A & B", "Getting started"])).toEqual(["getting-started", "-启动", "a--b", "getting-started-1"]);
  });
});
