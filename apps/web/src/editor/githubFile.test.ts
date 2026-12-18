import { describe, expect, it } from "vitest";
import { githubBlockFor, parseFileUrl } from "./githubAddress";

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
