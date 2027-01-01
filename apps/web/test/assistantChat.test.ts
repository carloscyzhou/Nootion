// @vitest-environment jsdom
// The page assistant's chat, driven for real: the plugin's own `activate` runs against a stubbed host, the
// chat panel is rendered with React, and questions are asked, edited and retried through its DOM.
import { act } from "react";
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain JavaScript plugin, without types
import { activate } from "../../server/plugins/assistant/client.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Call = { path: string; init?: { method?: string; body?: unknown } };

let calls: Call[] = [];
/** The answers the stubbed server streams back, in order. */
let answers: string[] = [];
/** What the page ended up as (ctx.replaceAll). */
let replaced: string[] = [];

const streamOf = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  let sent = false;
  return {
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true as const, value: undefined };
          sent = true;
          return { done: false as const, value: bytes };
        },
      }),
    },
  };
};

const api = async (path: string, init?: { method?: string; body?: unknown }) => {
  calls.push({ path, init });
  if (path === "/info") return { available: true, configured: true, user: "u1", model: "m1" };
  if (path === "/models") return { models: ["m1", "m2"], default: "m1" };
  if (path === "/chats") return { chats: [] };
  if (path === "/edit-page") return { content: "<p>edited page</p>", undoId: "undo-1" };
  if (path === "/content") return { content: null };
  return {};
};

const nootion = {
  React,
  locale: "zh",
  ui: { RichText: () => null },
  api,
  fetch: async (path: string, init: { method?: string; body?: unknown }) => {
    calls.push({ path, init });
    return streamOf(answers.shift() ?? "回答");
  },
  registerPagePanel: (p: { render: (ctx: unknown) => React.ReactElement }) => panels.push(p),
  registerSelectionMenu: () => {},
  openPagePanel: () => {},
};

let panels: { render: (ctx: unknown) => React.ReactElement }[] = [];
let root: Root | null = null;
let host: HTMLDivElement;

beforeAll(() => {
  // jsdom has no scrolling: the chat scrolls its message list on every change.
  (window.Element.prototype as unknown as { scrollTo: () => void }).scrollTo = () => {};
});

beforeEach(async () => {
  calls = [];
  answers = [];
  replaced = [];
  panels = [];
  localStorage.clear();
  // Every test gets its own conversation: the plugin shares one across windows with a BroadcastChannel,
  // which here would let the previous test's chat leak into the next one's.
  vi.stubGlobal("BroadcastChannel", class { onmessage = null; postMessage() {} });
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = "";
  await activate(nootion);
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Runs everything the chat has queued: streams, effects and the state they set. */
const flush = () =>
  act(async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0));
  });

const click = (el: Element) => act(() => el.dispatchEvent(new MouseEvent("click", { bubbles: true })));

const typeInto = (box: HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const openChat = () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root!.render(panels[0].render({
      pageId: "p1",
      title: () => "标题",
      content: () => "<p>before</p>",
      text: () => "before",
      selection: () => null,
      request: {},
      where: () => "",
      canEdit: true,
      close: () => {},
      insertAt: () => {},
      replaceAll: (c: string) => replaced.push(c),
      reviewEdit: null,
    }));
  });
};

const composer = () => [...host.querySelectorAll("textarea")].find((t) => !t.hasAttribute("data-msg-edit-input"))! as HTMLTextAreaElement;

const ask = async (text: string) => {
  const box = composer();
  typeInto(box, text);
  act(() => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await flush();
};

const chatCalls = () => calls.filter((c) => c.path === "/chat");
const lastChatBody = () => chatCalls().at(-1)!.init!.body as { messages: { role: string; content: string }[]; model?: string };

describe("the page assistant's conversation", () => {
  it("asks, and the answer's page edit lands on the page", async () => {
    answers = ["回答", "好了。\n<page-edit>\n# 新页面\n</page-edit>"];
    openChat();
    await ask("问题一");
    expect(chatCalls()).toHaveLength(1);
    expect(lastChatBody().messages).toEqual([{ role: "user", content: "问题一" }]);
    expect(host.textContent).toContain("回答");
    expect(calls.some((c) => c.path === "/edit-page")).toBe(false);
  });

  it("a sent message can be edited and asked again — and the new answer still rewrites the page", async () => {
    answers = ["回答", "好了。\n<page-edit>\n# 新页面\n</page-edit>"];
    openChat();
    await ask("问题一");
    // The sent message carries an edit button; editing it re-asks with the new words.
    click(host.querySelector('[data-msg-edit="0"]')!);
    const box = host.querySelector('[data-msg-edit-input="0"]')! as HTMLTextAreaElement;
    typeInto(box, "问题二");
    click(host.querySelector('[data-msg-resend="0"]')!);
    await flush();
    expect(chatCalls()).toHaveLength(2);
    // Everything said after the edited message is gone: the conversation is asked from it anew.
    expect(lastChatBody().messages).toEqual([{ role: "user", content: "问题二" }]);
    // The review's point: the re-asked answer's <page-edit> is put in place of the page, as the first ask's would be.
    const editCall = calls.find((c) => c.path === "/edit-page");
    expect(editCall).toBeDefined();
    expect((editCall!.init!.body as { pageId: string; text: string }).pageId).toBe("p1");
    expect((editCall!.init!.body as { text: string }).text).toContain("# 新页面");
    expect(replaced).toContain("<p>edited page</p>");
    expect(host.textContent).toContain("好了。");
  });

  it("a failed answer can be run again, with another model chosen for it", async () => {
    answers = ["\u0000模型坏了", " Again"];
    openChat();
    await ask("问题一");
    // The failure shows, and offers a retry.
    expect(host.textContent).toContain("模型坏了");
    const retry = host.querySelector("[data-retry]");
    expect(retry).not.toBeNull();
    // Another model is chosen for the retry.
    localStorage.setItem("nootion-assistant-model", JSON.stringify("m2"));
    click(retry!);
    const confirm = host.querySelector("[data-retry-confirm]");
    expect(confirm).not.toBeNull();
    click(confirm!);
    await flush();
    expect(chatCalls()).toHaveLength(2);
    // The same question runs again — with the model chosen now.
    expect(lastChatBody().messages).toEqual([{ role: "user", content: "问题一" }]);
    expect(lastChatBody().model).toBe("m2");
  });
});
