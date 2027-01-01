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
  first.keep("chat:1:files", [], () => [chosen(picture)]);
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

it("restores pictures still uploading after reload, keeps chats apart, and rebuilds the file for send", async () => {
  const data: Record<string, string> = {};
  vi.stubGlobal("sessionStorage", {
    get length() { return Object.keys(data).length; },
    key: (i: number) => Object.keys(data)[i] ?? null,
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => { data[key] = value; },
    removeItem: (key: string) => { delete data[key]; },
  });
  const pending = (key: string, name: string, bytes: number[]) => ({
    key, name, mimeType: "image/png", size: bytes.length, url: `blob:${key}`, file: null, error: null,
    source: new File([Uint8Array.from(bytes)], name, { type: "image/png" }),
  });
  const first = await import("../src/lib/kept");
  first.claimDrafts("a");
  first.keep("chat:1:text", "", () => "还在上传");
  first.keep("chat:1:files", [], () => [pending("blob:wait-1", "wait.png", [1, 2, 3, 4])]);
  first.keep("chat:2:text", "", () => "另一对话上传");
  first.keep("chat:2:files", [], () => [pending("blob:wait-2", "other.png", [9, 8, 7])]);
  await vi.waitFor(() => {
    expect(data["nootion:draft:a:chat:1:files"]).toContain("data:image/png");
    expect(data["nootion:draft:a:chat:2:files"]).toContain("data:image/png");
  });
  vi.resetModules();
  const next = await import("../src/lib/kept");
  next.claimDrafts("a");
  expect(next.takeKept("chat:1:text", "")).toBe("还在上传");
  const restored = next.takeKept<{ key: string; name: string; mimeType: string; url: string; file: null }[]>("chat:1:files", []);
  expect(restored).toHaveLength(1);
  expect(restored[0]?.file).toBeNull();
  expect(restored[0]?.url.startsWith("data:image/png")).toBe(true);
  const file = await next.loadDraftFile("chat:1:files", restored[0]!);
  expect(file?.name).toBe("wait.png");
  expect([...(new Uint8Array(await file!.arrayBuffer()))]).toEqual([1, 2, 3, 4]);
  const other = next.takeKept<{ name: string; url: string; file: null }[]>("chat:2:files", []);
  expect(other.map((item) => item.name)).toEqual(["other.png"]);
  expect(other[0]?.url.startsWith("data:image/png")).toBe(true);
  expect(next.takeKept("chat:1:files", [])).toEqual([]);
});
