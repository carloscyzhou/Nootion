import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("restores text after reload and consumes it once when moving drafts", async () => {
  const data: Record<string, string> = {};
  vi.stubGlobal("sessionStorage", {
    get length() { return Object.keys(data).length; },
    key: (i: number) => Object.keys(data)[i] ?? null,
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => { data[key] = value; },
    removeItem: (key: string) => { delete data[key]; },
  });
  const first = await import("../src/lib/kept");
  first.claimDrafts("a");
  first.keep("chat:1:text", "", () => "长草稿\n@你");
  first.keep("chat:1:files", [], () => []);
  expect(Object.values(data)).toEqual(["长草稿\n@你"]);
  const failed = {
    status: "failed", body: "> 引用\n消息", tempId: "opt-1", createdAt: new Date().toISOString(),
    files: [{ id: "file" }], mode: "queue",
  };
  first.keep("chat:1:sending", [failed], () => [failed, { ...failed, status: "sending" }]);
  vi.resetModules();
  const next = await import("../src/lib/kept");
  next.claimDrafts("b");
  expect(next.takeKept("chat:1:text", "")).toBe("");
  expect(next.takeKept("chat:1:sending", [])).toEqual([]);
  next.claimDrafts("a");
  expect(next.takeKept("chat:1:sending", [])).toEqual([failed]);
  expect(next.takeKept("chat:1:sending", [])).toEqual([]);
  expect(next.takeKept("chat:1:text", "")).toBe("长草稿\n@你");
  expect(next.takeKept("chat:1:text", "")).toBe("");
  expect(data).toEqual({});
  next.keep("chat:2:text", "", () => "draft");
  next.keep("chat:2:text", "", () => "");
  expect(data).toEqual({});
  next.keep("chat:3:text", "", () => "draft");
  data.unrelated = "keep";
  next.forgetKept();
  expect(data).toEqual({ unrelated: "keep" });
});

it("still edits text when storage is blocked", async () => {
  vi.stubGlobal("sessionStorage", null);
  const state = await import("../src/lib/kept");
  state.claimDrafts("a");
  state.keep("chat:1:text", "", () => "draft");
  expect(state.takeKept("chat:1:text", "")).toBe("draft");
});

it("restores uploaded draft pictures per chat after reload so they can still be sent", async () => {
  const data: Record<string, string> = {};
  vi.stubGlobal("sessionStorage", {
    get length() { return Object.keys(data).length; },
    key: (i: number) => Object.keys(data)[i] ?? null,
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => { data[key] = value; },
    removeItem: (key: string) => { delete data[key]; },
  });
  const picture = { id: "pic-1", name: "shot.png", mimeType: "image/png", size: 1200, url: "/api/attachments/pic-1" };
  const other = { id: "pic-2", name: "other.png", mimeType: "image/png", size: 800, url: "/api/attachments/pic-2" };
  const chosen = (file: typeof picture) => ({ key: file.id, name: file.name, mimeType: file.mimeType, size: file.size, url: file.url, file, error: null });
  const first = await import("../src/lib/kept");
  first.claimDrafts("a");
  first.keep("chat:1:text", "", () => "看这张图");
  first.keep("chat:1:files", [], () => [chosen(picture), { key: "blob:pending", name: "wait.png", mimeType: "image/png", size: 10, url: "blob:pending", file: null, error: null }]);
  first.keep("chat:2:text", "", () => "另一对话");
  first.keep("chat:2:files", [], () => [chosen(other)]);
  vi.resetModules();
  const next = await import("../src/lib/kept");
  next.claimDrafts("a");
  expect(next.takeKept("chat:1:text", "")).toBe("看这张图");
  const restored = next.takeKept<{ file: typeof picture | null; url: string }[]>("chat:1:files", []);
  expect(restored.map((item) => item.file?.id)).toEqual(["pic-1"]);
  expect(restored[0]?.url).toBe("/api/attachments/pic-1");
  expect(restored.flatMap((item) => (item.file ? [item.file.id] : []))).toEqual(["pic-1"]);
  expect(next.takeKept("chat:2:text", "")).toBe("另一对话");
  expect(next.takeKept<{ file: typeof other | null }[]>("chat:2:files", []).map((item) => item.file?.id)).toEqual(["pic-2"]);
  expect(next.takeKept("chat:1:files", [])).toEqual([]);
});
