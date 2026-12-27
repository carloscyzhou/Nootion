import { describe, expect, it } from "vitest";
import { externalAddress } from "./externalLinks";

describe("Links to other sites", () => {
  it("tells them from the app's own pages", () => {
    const own = "https://notes.example.com";
    expect(externalAddress("https://github.com/a/b#c", own)).toBe("https://github.com/a/b#c");
    expect(externalAddress("mailto:a@example.com", own)).toBe("mailto:a@example.com");
    expect(externalAddress("/page/1", own)).toBeNull();
    expect(externalAddress("https://notes.example.com/page/1", own)).toBeNull();
    expect(externalAddress("javascript:alert(1)", own)).toBeNull();
    expect(externalAddress("file:///etc/passwd", own)).toBeNull();
  });
});
