// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChatInfo, AgentInfo, AgentMessageInfo, AgentProject } from "@nootion/shared";
import { ChatView } from "../src/agents/ChatView";
import { AgentSpaceProvider, type AgentSpace } from "../src/agents/data";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = "2026-12-30T00:00:00.000Z";
const agent = {
  id: "a1",
  name: "claude",
  kind: "claude-code",
  status: "online",
  scope: "global",
  paused: false,
  quota: null,
  runningTaskIds: [],
  tasksAtOnce: 2,
} as unknown as AgentInfo;
const project = {
  id: "p1",
  spaceId: "s1",
  name: "Nootion",
  pageIds: [],
  rules: "",
  repository: "",
  ownerUserId: null,
  skipReview: false,
  assigneeAgentIds: [],
  reviewerAgentId: null,
  memberAgentIds: [],
  removedAgentIds: [],
  archivedAt: null,
  createdAt: at,
  updatedAt: at,
} as AgentProject;
const chat = {
  id: "c1",
  spaceId: "s1",
  projectId: "p1",
  title: "race",
  agentId: "a1",
  model: "",
  effort: "",
  summary: "",
  summarizedSeq: 0,
  waiting: true,
  updatedAt: at,
} as AgentChatInfo;
const human = (id: string, seq: number, body: string): AgentMessageInfo =>
  ({
    id,
    seq,
    cursor: String(seq),
    spaceId: "s1",
    taskId: null,
    projectId: "p1",
    threadId: "t1",
    fromType: "human",
    fromAgentId: null,
    fromUserId: "u1",
    senderName: "Carlos",
    toAgentId: "a1",
    recipientName: "claude",
    kind: "message",
    body,
    files: [],
    attachmentUrl: null,
    replyToId: null,
    mentions: [],
    round: 1,
    pageId: null,
    commentThreadId: null,
    answeredAt: null,
    question: null,
    answerTo: null,
    readBy: [],
    createdAt: at,
  }) as AgentMessageInfo;

const first = human("q1", 1, "first");
const second = human("q2", 2, "second waiting");
const queuedRead = {
  chat,
  messages: [first, second],
  tasks: {},
  liveActivity: { at, tools: [], replyToId: "q1" },
};
const processingRead = {
  chat,
  messages: [first, second],
  tasks: {},
  liveActivity: { at, tools: [], replyToId: "q2" },
};
const later = human("q3", 3, "kept later message");
const sseDuringRetract = {
  chat,
  messages: [first, second, later],
  tasks: {},
  liveActivity: { at, tools: [{ id: "t1", at, name: "Read", what: "ChatView.tsx", status: "running" as const }], replyToId: "q2" },
};

const space = {
  spaceId: "s1",
  name: "Space",
  agents: [agent],
  others: [],
  showOthers: false,
  allAgents: [agent],
  tasks: [],
  projects: [project],
  settings: {},
  userId: "u1",
  isOwner: true,
  personal: false,
  canEdit: true,
  canComment: true,
  openTask: () => {},
  openChat: () => {},
  openAgent: () => {},
} as unknown as AgentSpace;

let root: Root | null = null;
let host: HTMLDivElement;
let releaseRead: (() => void) | null = null;
let releaseQueue: (() => void) | null = null;
let holdQueue = false;
let reads = 0;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const flush = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  });

beforeEach(() => {
  reads = 0;
  releaseRead = null;
  releaseQueue = null;
  holdQueue = false;
  (window.Element.prototype as unknown as { scrollTo: () => void }).scrollTo = () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/chats/c1/queue") && method === "POST") {
        if (holdQueue) {
          await new Promise<void>((resolve) => {
            releaseQueue = resolve;
          });
        }
        return json({ error: "already_processing", message: "This message has started processing and cannot be recalled." }, 409);
      }
      if (url.includes("/chats/c1?") || url.endsWith("/chats/c1")) {
        reads += 1;
        if (reads === 1) return json(queuedRead);
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
        return json(processingRead);
      }
      if (url.includes("/chats/archived")) return json({ chats: [] });
      if (url.includes("/chats") && method === "GET") return json({ chats: [chat] });
      if (url.includes("/files?summary=1")) return json({ files: [] });
      if (url.includes("/tree")) return json({ available: false, files: [] });
      if (url.includes("/pages")) return json({ pages: [] });
      return json({});
    }),
  );
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("a queued retract that lost the race", () => {
  it("restores the message as processing before the delayed reread, and prefers the localized notice", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/agents?chat=c1"] },
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(AgentSpaceProvider, {
              value: space,
              children: createElement(ChatView, { spaces: [space], project }),
            }),
          ),
        ),
      );
    });
    await flush();
    expect(host.textContent).toContain("second waiting");
    const retract = host.querySelector("[data-queue-edit='q2']") as HTMLButtonElement | null;
    expect(retract).toBeTruthy();
    await act(async () => {
      retract!.click();
    });
    await flush();
    expect(host.textContent).toContain("second waiting");
    expect(host.querySelector("[data-queue-edit='q2']")).toBeNull();
    expect(host.querySelector("[data-chat-processing]")).toBeTruthy();
    expect(host.querySelector("[data-chat-recall-processing]")).toBeNull();
    expect(host.textContent).toContain("This message has started processing and cannot be recalled");
    expect(host.textContent).not.toContain("This message has started processing and cannot be recalled.");
    expect(releaseRead).toBeTruthy();
    await act(async () => {
      releaseRead!();
    });
    await flush();
    expect(host.textContent).toContain("second waiting");
    expect(host.querySelector("[data-queue-edit='q2']")).toBeNull();
    expect(host.querySelector("[data-chat-processing]")).toBeTruthy();
  });

  it("keeps messages and live activity that arrived before the retract conflict", async () => {
    holdQueue = true;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/agents?chat=c1"] },
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(AgentSpaceProvider, {
              value: space,
              children: createElement(ChatView, { spaces: [space], project }),
            }),
          ),
        ),
      );
    });
    await flush();
    const retract = host.querySelector("[data-queue-edit='q2']") as HTMLButtonElement | null;
    expect(retract).toBeTruthy();
    await act(async () => {
      retract!.click();
    });
    await flush();
    expect(releaseQueue).toBeTruthy();
    await act(async () => {
      qc.setQueryData(["agents", "s1", "chat", "c1"], sseDuringRetract);
    });
    await flush();
    expect(host.textContent).toContain("kept later message");
    await act(async () => {
      releaseQueue!();
    });
    await flush();
    expect(host.textContent).toContain("kept later message");
    expect(host.textContent).toContain("second waiting");
    expect(host.querySelector("[data-queue-edit='q2']")).toBeNull();
    expect(host.querySelector("[data-chat-processing]")).toBeTruthy();
    expect(host.textContent).toContain("This message has started processing and cannot be recalled");
    expect(qc.getQueryData<{ messages: { id: string }[]; liveActivity?: { replyToId?: string; tools?: unknown[] } }>(["agents", "s1", "chat", "c1"])?.messages.map((m) => m.id)).toEqual([
      "q1",
      "q2",
      "q3",
    ]);
    expect(qc.getQueryData<{ liveActivity?: { replyToId?: string; tools?: unknown[] } }>(["agents", "s1", "chat", "c1"])?.liveActivity?.tools).toHaveLength(1);
  });
});

describe("a queued promote that failed after a live update", () => {
  it("rolls back only the interrupt flags and keeps fields the server already wrote", async () => {
    holdQueue = true;
    const liveUpdated = {
      chat,
      messages: [first, { ...second, interrupt: true, interruptAfterSeq: 1, body: "second updated live" }, later],
      tasks: {},
      liveActivity: { at, tools: [{ id: "t1", at, name: "Read", what: "ChatView.tsx", status: "running" as const }], replyToId: "q1" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.includes("/chats/c1/queue") && method === "POST") {
          if (holdQueue) {
            await new Promise<void>((resolve) => {
              releaseQueue = resolve;
            });
          }
          return json({ error: "unavailable", message: "Could not promote this message." }, 503);
        }
        if (url.includes("/chats/c1?") || url.endsWith("/chats/c1")) {
          reads += 1;
          if (reads === 1) return json(queuedRead);
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
          return json(queuedRead);
        }
        if (url.includes("/chats/archived")) return json({ chats: [] });
        if (url.includes("/chats") && method === "GET") return json({ chats: [chat] });
        if (url.includes("/files?summary=1")) return json({ files: [] });
        if (url.includes("/tree")) return json({ available: false, files: [] });
        if (url.includes("/pages")) return json({ pages: [] });
        return json({});
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/agents?chat=c1"] },
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(AgentSpaceProvider, {
              value: space,
              children: createElement(ChatView, { spaces: [space], project }),
            }),
          ),
        ),
      );
    });
    await flush();
    const promote = host.querySelector("[data-queue-promote='q2']") as HTMLButtonElement | null;
    expect(promote).toBeTruthy();
    await act(async () => {
      promote!.click();
    });
    await flush();
    expect(releaseQueue).toBeTruthy();
    await act(async () => {
      qc.setQueryData(["agents", "s1", "chat", "c1"], liveUpdated);
    });
    await flush();
    expect(host.textContent).toContain("second updated live");
    await act(async () => {
      releaseQueue!();
    });
    await flush();
    const cached = qc.getQueryData<{
      messages: { id: string; body?: string; interrupt?: boolean; interruptAfterSeq?: number | null }[];
      liveActivity?: { replyToId?: string; tools?: unknown[] };
    }>(["agents", "s1", "chat", "c1"]);
    expect(cached?.messages.map((m) => m.id)).toEqual(["q1", "q2", "q3"]);
    expect(cached?.messages.find((m) => m.id === "q2")).toMatchObject({
      body: "second updated live",
      interrupt: undefined,
    });
    expect(cached?.messages.find((m) => m.id === "q2")?.interrupt).toBeFalsy();
    expect(cached?.liveActivity?.tools).toHaveLength(1);
    expect(host.textContent).toContain("second updated live");
    expect(host.textContent).toContain("kept later message");
    expect(host.querySelector("[data-queue-promote='q2']")).toBeTruthy();
  });
});

describe("a message sent while the conversation is being read", () => {
  it("stays on screen when that older answer arrives after it", async () => {
    const sent = human("q9", 3, "sent just now");
    const idle = { ...queuedRead, chat: { ...chat, waiting: false }, liveActivity: null, messages: [first] };
    let posted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "POST" && url.includes("/messages")) {
          posted = true;
          return json({ message: sent, chat });
        }
        if (url.includes("/chats/c1?") || url.endsWith("/chats/c1")) {
          reads += 1;
          if (reads === 1) return json(idle);
          // Every later read hangs; the one under way while sending answers without the message.
          await new Promise<void>((resolve) => {
            if (!posted) releaseRead = resolve;
          });
          return json(idle);
        }
        if (url.includes("/chats/archived")) return json({ chats: [] });
        if (url.includes("/files?summary=1")) return json({ files: [] });
        if (url.includes("/tree")) return json({ available: false, files: [] });
        if (url.includes("/pages")) return json({ pages: [] });
        if (url.includes("/chats")) return json({ chats: [chat] });
        return json({});
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(
          MemoryRouter,
          { initialEntries: ["/agents?chat=c1"] },
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(AgentSpaceProvider, { value: space, children: createElement(ChatView, { spaces: [space], project }) }),
          ),
        ),
      );
    });
    await flush();
    void qc.invalidateQueries({ queryKey: ["agents", "s1", "chat", "c1"], exact: true });
    await flush();
    expect(releaseRead).toBeTruthy();
    const box = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "sent just now");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      (host.querySelector("[data-chat-send]") as HTMLButtonElement).click();
    });
    await flush();
    expect(posted).toBe(true);
    await act(async () => {
      releaseRead!();
    });
    await flush();
    const shown = [...host.querySelectorAll("[data-chat-message-body]")].filter((el) => el.textContent?.includes("sent just now"));
    expect(shown).toHaveLength(1);
  });
});
