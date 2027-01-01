import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentChatContext, AgentChatInfo, AgentInfo } from "@nootion/shared";
import { inviteUser, makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let alice: Client;
let bob: Client;
let charlie: Client;
let spaceS: string;
let spaceT: string;
let base: string;

beforeEach(async () => {
  app = await makeApp();
  alice = await setupAdmin(app);
  spaceS = (await alice.post("/api/workspaces", { name: "Space S" })).json().workspace.id as string;
  spaceT = (await alice.post("/api/workspaces", { name: "Space T" })).json().workspace.id as string;

  bob = await inviteUser(app, alice, { name: "Bob", email: "bob@example.com", password: "a-long-password-1" });
  const bobId = (await bob.get("/api/auth/me")).json().user.id as string;
  await alice.put(`/api/workspaces/${spaceS}/members`, { userId: bobId, role: "editor" });

  charlie = await inviteUser(app, alice, { name: "Charlie", email: "charlie@example.com", password: "a-long-password-2" });
  const charlieId = (await charlie.get("/api/auth/me")).json().user.id as string;
  await alice.put(`/api/workspaces/${spaceT}/members`, { userId: charlieId, role: "editor" });

  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  await app.close();
});

const url = (spaceId: string, rest: string) => `/api/spaces/${spaceId}/agents${rest}`;

async function makeAgent(client: Client, spaceId: string, name: string, kind = "claude-code") {
  const { token, agent } = (await client.post(url(spaceId, "/tokens"), { name, kind })).json() as { token: string; agent: AgentInfo };
  const api = async (method: "GET" | "POST" | "PATCH", path: string, payload?: object) => {
    const res = await app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, ...(res.json() as Record<string, unknown>) } as { status: number; [k: string]: any };
  };
  await api("POST", "/api/agents/heartbeat", { status: "idle" });
  return { id: agent.id, name: agent.name, token, api };
}

async function makePersonalToken(client: Client, workspaceIds: string[], name = "McpAgent") {
  return (await client.post("/api/tokens", { name, workspaceIds, readOnly: false, expiresInDays: null })).json().token as string;
}

async function connectMcp(bearer: string, query = "") {
  const client = new McpClient({ name: "chat-mcp-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp${query}`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  return client;
}

async function callTool(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = res.content[0]?.text ?? "";
  return { error: res.isError ?? false, text, json: () => JSON.parse(text) };
}

describe("referenced project conversation context injection & permissions", () => {
  it("injects summaries and recent turns of same-project own/archived/shared chats while blocking private or cross-project/space chats", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-private-runner", "claude-code");
    const bobAgent = await makeAgent(bob, spaceS, "bob-secret-runner", "antigravity");
    const charlieAgent = await makeAgent(charlie, spaceT, "charlie-runner", "claude-code");

    const projP = (await alice.post(url(spaceS, "/projects"), { name: "Project P" })).json().project.id as string;
    const projQ = (await alice.post(url(spaceS, "/projects"), { name: "Project Q" })).json().project.id as string;

    // 1. Alice's own archived chat in Project P (with summary + messages)
    const aliceArchived = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP, title: "Auth Architecture" })).json().chat as AgentChatInfo;
    const a1 = (await alice.post(url(spaceS, `/chats/${aliceArchived.id}/messages`), { body: "We decided on JWT cookies." })).json().message as { id: string; seq: number };
    await aliceAgent.api("POST", url(spaceS, "/messages"), { replyToId: a1.id, body: "Confirmed: HttpOnly JWT cookies with refresh rotation." });
    await aliceAgent.api("POST", url(spaceS, `/chats/${aliceArchived.id}/summary`), { summary: "Decision: use HttpOnly JWT cookies with refresh rotation.", seq: a1.seq });
    await alice.patch(url(spaceS, `/chats/${aliceArchived.id}`), { archived: true });

    // 2. Bob's shared chat in Project P (with peer agent name and a secret token that must be sanitized)
    const bobShared = (await bob.post(url(spaceS, "/chats"), { agentId: bobAgent.id, projectId: projP, title: "Billing Sync with bob-secret-runner" })).json().chat as AgentChatInfo;
    const b1 = (await bob.post(url(spaceS, `/chats/${bobShared.id}/messages`), { body: "Check webhook retries, token ghp_1234567890abcdefghijklmnop1234567890" })).json().message as { id: string };
    await bobAgent.api("POST", url(spaceS, "/messages"), { replyToId: b1.id, body: "bob-secret-runner verified exponential backoff on retries." });

    // 3. Unauthorized targets: Bob's private (non-project) chat, Alice's Project Q chat, Charlie's Space T chat
    const bobPrivate = (await bob.post(url(spaceS, "/chats"), { agentId: bobAgent.id, projectId: null, title: "Bob Private Diary" })).json().chat as AgentChatInfo;
    await bob.post(url(spaceS, `/chats/${bobPrivate.id}/messages`), { body: "TOP_SECRET_BOB_PRIVATE" });

    const aliceOtherProj = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projQ, title: "Project Q Secret" })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${aliceOtherProj.id}/messages`), { body: "OTHER_PROJECT_DATA" });

    const charlieChat = (await charlie.post(url(spaceT, "/chats"), { agentId: charlieAgent.id, projectId: null, title: "Space T Chat" })).json().chat as AgentChatInfo;
    await charlie.post(url(spaceT, `/chats/${charlieChat.id}/messages`), { body: "SPACE_T_DATA" });

    // 4. Alice's current chat in Project P referencing all 5 conversations
    const current = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP, title: "Follow up" })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${current.id}/messages`), {
      body: [
        `Continue from [Auth Architecture](/agents?space=${spaceS}&project=${projP}&task=chat&chat=${aliceArchived.id})`,
        `and [Billing Sync](/agents?space=${spaceS}&project=${projP}&task=chat&chat=${bobShared.id})`,
        `ignore [Private](/agents?space=${spaceS}&chat=${bobPrivate.id})`,
        `ignore [OtherProj](/agents?space=${spaceS}&project=${projQ}&task=chat&chat=${aliceOtherProj.id})`,
        `ignore [OtherSpace](/agents?space=${spaceT}&task=chat&chat=${charlieChat.id})`,
      ].join(" "),
    });

    const ctxRes = await aliceAgent.api("GET", url(spaceS, `/chats/${current.id}/context`));
    expect(ctxRes.status).toBe(200);
    const ctx = ctxRes.context as AgentChatContext;

    expect(ctx.referencedChats?.map((r) => r.id).sort()).toEqual([aliceArchived.id, bobShared.id].sort());

    const ownRef = ctx.referencedChats!.find((r) => r.id === aliceArchived.id)!;
    expect(ownRef.archived).toBe(true);
    expect(ownRef.readOnly).toBe(false);
    expect(ownRef.agents).toEqual(["alice-private-runner"]);
    expect(ownRef.summary).toContain("HttpOnly JWT cookies");
    expect(ownRef.recentTurns.some((t) => t.body.includes("refresh rotation"))).toBe(true);

    const peerRef = ctx.referencedChats!.find((r) => r.id === bobShared.id)!;
    expect(peerRef.readOnly).toBe(true);
    expect(peerRef.agents).toEqual(["antigravity"]);
    expect(peerRef.title).not.toContain("bob-secret-runner");
    const peerSerialized = JSON.stringify(peerRef);
    expect(peerSerialized).not.toContain("bob-secret-runner");
    expect(peerSerialized).not.toContain("ghp_1234567890");
    expect(peerSerialized).toContain("exponential backoff");
  });

  it("caps recent turns and total character length per referenced conversation to save tokens", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-cap", "claude-code");
    const projP = (await alice.post(url(spaceS, "/projects"), { name: "Cap Project" })).json().project.id as string;

    const longChat = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP, title: "Long Thread" })).json().chat as AgentChatInfo;
    for (let i = 1; i <= 10; i++) {
      const m = (await alice.post(url(spaceS, `/chats/${longChat.id}/messages`), { body: `Turn ${i}: ${"detail ".repeat(120)}` })).json().message as { id: string };
      await aliceAgent.api("POST", url(spaceS, "/messages"), { replyToId: m.id, body: `Reply ${i}: ${"answer ".repeat(120)}` });
    }

    const current = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${current.id}/messages`), {
      body: `Resume [Long Thread](/agents?project=${projP}&task=chat&chat=${longChat.id})`,
    });

    const ctx = (await aliceAgent.api("GET", url(spaceS, `/chats/${current.id}/context`))).context as AgentChatContext;
    expect(ctx.referencedChats).toHaveLength(1);
    const ref = ctx.referencedChats![0]!;
    expect(ref.recentTurns.length).toBeLessThanOrEqual(6);
    const chars = ref.summary.length + ref.recentTurns.reduce((n, t) => n + t.body.length, 0);
    expect(chars).toBeLessThanOrEqual(2500);
    expect(ref.recentTurns.at(-1)!.body).toContain("Reply 10:");
  });

  it("supports partial reference modes (summary only, recent N rounds, selected messages) and blocks cross-chat message ID leaks", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-partial", "claude-code");
    const bobAgent = await makeAgent(bob, spaceS, "bob-partial-secret", "antigravity");
    const projP = (await alice.post(url(spaceS, "/projects"), { name: "Partial Project" })).json().project.id as string;

    const history = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP, title: "API Migration" })).json().chat as AgentChatInfo;
    const msgIds: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const hm = (await alice.post(url(spaceS, `/chats/${history.id}/messages`), { body: `Question ${i}: payload-${i}` })).json().message as { id: string; seq: number };
      const am = (await aliceAgent.api("POST", url(spaceS, "/messages"), { replyToId: hm.id, body: `Answer ${i}: decision-${i}` })).message as { id: string; seq: number };
      msgIds.push(hm.id, am.id);
    }
    await aliceAgent.api("POST", url(spaceS, `/chats/${history.id}/summary`), { summary: "Compact summary of API Migration.", seq: 4 });

    // Bob's private chat message that MUST NEVER be leaked via crafted &msgs= on history chat
    const bobPrivate = (await bob.post(url(spaceS, "/chats"), { agentId: bobAgent.id, projectId: null, title: "Bob Secret" })).json().chat as AgentChatInfo;
    const secretMsg = (await bob.post(url(spaceS, `/chats/${bobPrivate.id}/messages`), { body: "FORBIDDEN_PRIVATE_MSG" })).json().message as { id: string };

    // Bob's shared project chat with a secret token to verify sanitization in messages mode
    const bobShared = (await bob.post(url(spaceS, "/chats"), { agentId: bobAgent.id, projectId: projP, title: "Bob Shared" })).json().chat as AgentChatInfo;
    const bobSharedMsg = (await bob.post(url(spaceS, `/chats/${bobShared.id}/messages`), { body: "Use token ghp_1234567890abcdefghijklmnop1234567890 with bob-partial-secret" })).json().message as { id: string };

    // 1. Summary-only mode
    const cSummary = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${cSummary.id}/messages`), {
      body: `See [API Migration · 仅摘要](/agents?space=${spaceS}&project=${projP}&task=chat&chat=${history.id}&ref=summary)`,
    });
    const ctxSummary = (await aliceAgent.api("GET", url(spaceS, `/chats/${cSummary.id}/context`))).context as AgentChatContext;
    expect(ctxSummary.referencedChats).toHaveLength(1);
    expect(ctxSummary.referencedChats![0]!.mode).toBe("summary");
    expect(ctxSummary.referencedChats![0]!.summary).toBe("Compact summary of API Migration.");
    expect(ctxSummary.referencedChats![0]!.recentTurns).toEqual([]);

    // 2. Recent 1 round mode (2 messages)
    const cRecent = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${cRecent.id}/messages`), {
      body: `See [API Migration · 最近 1 轮](/agents?space=${spaceS}&project=${projP}&task=chat&chat=${history.id}&ref=recent&turns=1)`,
    });
    const ctxRecent = (await aliceAgent.api("GET", url(spaceS, `/chats/${cRecent.id}/context`))).context as AgentChatContext;
    expect(ctxRecent.referencedChats![0]!.mode).toBe("recent");
    expect(ctxRecent.referencedChats![0]!.summary).toContain("Compact summary");
    expect(ctxRecent.referencedChats![0]!.recentTurns).toHaveLength(2);
    expect(ctxRecent.referencedChats![0]!.recentTurns.map((t) => t.body)).toEqual(["Question 4: payload-4", "Answer 4: decision-4"]);

    // 3. Selected messages mode: merges two links to the same chat, omits summary & unselected turns, blocks cross-chat private msg ID, sanitizes peer chat
    const cMsgs = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${cMsgs.id}/messages`), {
      body: [
        `Quote [API Migration · 1 条消息](/agents?space=${spaceS}&project=${projP}&task=chat&chat=${history.id}&ref=messages&msgs=${msgIds[0]},${secretMsg.id})`,
        `and [API Migration · 1 条消息](/agents?space=${spaceS}&project=${projP}&task=chat&chat=${history.id}&ref=messages&msgs=${msgIds[3]})`,
        `plus [Bob Shared · 1 条消息](/agents?space=${spaceS}&project=${projP}&task=chat&chat=${bobShared.id}&ref=messages&msgs=${bobSharedMsg.id})`,
      ].join(" "),
    });
    const ctxMsgs = (await aliceAgent.api("GET", url(spaceS, `/chats/${cMsgs.id}/context`))).context as AgentChatContext;
    expect(ctxMsgs.referencedChats).toHaveLength(2);
    const histRef = ctxMsgs.referencedChats!.find((r) => r.id === history.id)!;
    expect(histRef.mode).toBe("messages");
    expect(histRef.summary).toBe("");
    expect(histRef.selectedMessageIds).toEqual([msgIds[0], msgIds[3]]);
    expect(histRef.recentTurns.map((t) => t.body)).toEqual(["Question 1: payload-1", "Answer 2: decision-2"]);
    expect(JSON.stringify(histRef)).not.toContain("FORBIDDEN_PRIVATE_MSG");
    expect(JSON.stringify(histRef)).not.toContain("Question 3");

    const peerMsgRef = ctxMsgs.referencedChats!.find((r) => r.id === bobShared.id)!;
    expect(peerMsgRef.mode).toBe("messages");
    expect(peerMsgRef.readOnly).toBe(true);
    expect(JSON.stringify(peerMsgRef)).not.toContain("ghp_1234567890");
    expect(JSON.stringify(peerMsgRef)).not.toContain("bob-partial-secret");
  });

  it("injects a non-project quote-from-here range into a new or existing private chat and lets the owner read it back", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-private-quote", "claude-code");
    const bobAgent = await makeAgent(bob, spaceS, "bob-private-quote", "antigravity");
    const projP = (await alice.post(url(spaceS, "/projects"), { name: "Quote Project" })).json().project.id as string;

    const source = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: null, title: "Private Source" })).json().chat as AgentChatInfo;
    const ids: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const hm = (await alice.post(url(spaceS, `/chats/${source.id}/messages`), { body: `Private question ${i}` })).json().message as { id: string };
      ids.push(hm.id);
      await aliceAgent.api("POST", url(spaceS, "/messages"), { replyToId: hm.id, body: `Private answer ${i}` });
    }
    const processing = (await alice.post(url(spaceS, `/chats/${source.id}/messages`), { body: "Private question 9" })).json().message as { id: string };
    const queued = (await alice.post(url(spaceS, `/chats/${source.id}/messages`), { body: "QUEUED_SHOULD_HIDE" })).json().message as { id: string };
    const quoteIds = ids.slice(2); // last 6 of the 8 visible questions, matching quote-from-here
    const mention = `[Private Source · 6 messages](/agents?space=${spaceS}&task=chat&chat=${source.id}&ref=messages&msgs=${[...quoteIds, queued.id].join(",")})`;

    const existing = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: null, title: "Private Existing" })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${existing.id}/messages`), { body: `Continue ${mention}` });
    const existingCtx = (await aliceAgent.api("GET", url(spaceS, `/chats/${existing.id}/context`))).context as AgentChatContext;
    const existingRef = existingCtx.referencedChats?.find((r) => r.id === source.id);
    expect(existingRef?.mode).toBe("messages");
    expect(existingRef?.selectedMessageIds).toEqual(quoteIds);
    expect(existingRef?.recentTurns.map((t) => t.body)).toEqual(quoteIds.map((_, i) => `Private question ${i + 3}`));
    expect(JSON.stringify(existingRef)).not.toContain("Private question 1");
    expect(JSON.stringify(existingRef)).not.toContain("Private question 2");
    expect(JSON.stringify(existingRef)).not.toContain("QUEUED_SHOULD_HIDE");

    const forked = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: null, title: "Private Fork" })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${forked.id}/messages`), { body: mention });
    const forkCtx = (await aliceAgent.api("GET", url(spaceS, `/chats/${forked.id}/context`))).context as AgentChatContext;
    expect(forkCtx.referencedChats?.[0]?.selectedMessageIds).toEqual(quoteIds);

    const projectTarget = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP, title: "Project Target" })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${projectTarget.id}/messages`), { body: mention });
    const projectCtx = (await aliceAgent.api("GET", url(spaceS, `/chats/${projectTarget.id}/context`))).context as AgentChatContext;
    expect(projectCtx.referencedChats ?? []).toEqual([]);

    const bobPrivate = (await bob.post(url(spaceS, "/chats"), { agentId: bobAgent.id, projectId: null, title: "Bob Private" })).json().chat as AgentChatInfo;
    const bobMsg = (await bob.post(url(spaceS, `/chats/${bobPrivate.id}/messages`), { body: "BOB_PRIVATE_QUOTE" })).json().message as { id: string };
    const leakTarget = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: null, title: "Private Leak Check" })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${leakTarget.id}/messages`), {
      body: `[Bob](/agents?space=${spaceS}&task=chat&chat=${bobPrivate.id}&ref=messages&msgs=${bobMsg.id})`,
    });
    const leaked = (await aliceAgent.api("GET", url(spaceS, `/chats/${leakTarget.id}/context`))).context as AgentChatContext;
    expect(JSON.stringify(leaked.referencedChats ?? [])).not.toContain("BOB_PRIVATE_QUOTE");
    expect((leaked.referencedChats ?? []).some((r) => r.id === bobPrivate.id)).toBe(false);

    const aliceToken = await makePersonalToken(alice, [spaceS], "AliceQuoteMcp");
    const bobToken = await makePersonalToken(bob, [spaceS], "BobQuoteMcp");
    const aliceMcp = await connectMcp(aliceToken);
    const bobMcp = await connectMcp(bobToken);
    try {
      const listed = (await callTool(aliceMcp, "chat_list", { space_id: spaceS, query: "Private Source" })).json();
      expect(listed.chats.map((c: { id: string }) => c.id)).toContain(source.id);
      const readBack = (await callTool(aliceMcp, "chat_read", { chat_id: source.id, ref: "messages", message_ids: quoteIds })).json();
      expect(readBack.messages.map((m: { id: string }) => m.id)).toEqual(quoteIds);
      expect(readBack.messages.map((m: { body: string }) => m.body)).toEqual(quoteIds.map((_, i) => `Private question ${i + 3}`));
      expect(processing.id).toBeTruthy();
      expect(queued.id).toBeTruthy();
      expect((await callTool(bobMcp, "chat_read", { chat_id: source.id, ref: "messages", message_ids: quoteIds })).error).toBe(true);
      const bobList = (await callTool(bobMcp, "chat_list", { space_id: spaceS, query: "Private Source" })).json();
      expect(bobList.chats.map((c: { id: string }) => c.id)).not.toContain(source.id);
    } finally {
      await aliceMcp.close();
      await bobMcp.close();
    }
  });
});

describe("MCP project chats (list/search/paginated read) & project memory/progress tools", () => {
  it("supports chat_list, chat_read pagination, project_memory progress card, mcp_batch, and strict permission boundaries", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-mcp-runner", "claude-code");
    const bobAgent = await makeAgent(bob, spaceS, "bob-mcp-runner", "antigravity");

    const projP = (await alice.post(url(spaceS, "/projects"), { name: "Shared Project" })).json().project.id as string;

    // Seed chats in Space S
    const aliceActive = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP, title: "Design Tokens Discussion" })).json().chat as AgentChatInfo;
    for (let i = 1; i <= 4; i++) {
      const hm = (await alice.post(url(spaceS, `/chats/${aliceActive.id}/messages`), { body: `Round ${i} question about tokens with secret ghp_000011112222333344445555666677778888` })).json().message as { id: string };
      await aliceAgent.api("POST", url(spaceS, "/messages"), { replyToId: hm.id, body: `Round ${i} answer from alice-mcp-runner on token system` });
    }
    await aliceAgent.api("POST", url(spaceS, `/chats/${aliceActive.id}/summary`), { summary: "Design tokens stay semantic.", seq: 8 });

    const aliceArchived = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: projP, title: "Archived Migration Plan" })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${aliceArchived.id}/messages`), { body: "Database schema migration checklist" });
    await alice.patch(url(spaceS, `/chats/${aliceArchived.id}`), { archived: true });

    const alicePrivate = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: null, title: "Alice Personal Notes" })).json().chat as AgentChatInfo;
    await alice.post(url(spaceS, `/chats/${alicePrivate.id}/messages`), { body: "PRIVATE_ONLY_FOR_ALICE" });

    const bobProjectChat = (await bob.post(url(spaceS, "/chats"), { agentId: bobAgent.id, projectId: projP, title: "Bob Frontend Audit" })).json().chat as AgentChatInfo;
    await bob.post(url(spaceS, `/chats/${bobProjectChat.id}/messages`), { body: "Checking CLS stability" });

    // Seed project memory including the single "当前进度与待办" progress card
    await alice.post("/api/memory", {
      scope: "project",
      projectId: projP,
      kind: "progress",
      title: "当前进度与待办",
      body: "- 已完成：共享项目对话历史\n- 待办：补齐 MCP 对话与进度读取",
      confidence: "confirmed",
    });
    await alice.post("/api/memory", {
      scope: "project",
      projectId: projP,
      kind: "decision",
      title: "扁平克制设计规范",
      body: "所有界面严格遵守仓库根 DESIGN.md。",
      confidence: "confirmed",
    });
    await bob.post("/api/memory", {
      scope: "project",
      projectId: projP,
      kind: "habit",
      title: "测试分级执行",
      body: "默认只跑相关单测，不跑全量。",
      confidence: "inferred",
    });

    const bobToken = await makePersonalToken(bob, [spaceS], "BobMcp");
    const charlieToken = await makePersonalToken(charlie, [spaceT], "CharlieMcp");
    const aliceSpaceTOnlyToken = await makePersonalToken(alice, [spaceT], "AliceSpaceTOnly");

    const bobMcp = await connectMcp(bobToken, "?tools=chats,memory,collab,mcp_batch");
    const charlieMcp = await connectMcp(charlieToken);
    const aliceScopedMcp = await connectMcp(aliceSpaceTOnlyToken);

    try {
      // Scoped tool group check
      const bobTools = await bobMcp.listTools();
      expect(bobTools.tools.some((t) => t.name === "chat_list")).toBe(true);
      expect(bobTools.tools.some((t) => t.name === "chat_read")).toBe(true);
      expect(bobTools.tools.some((t) => t.name === "project_memory")).toBe(true);

      // 1. chat_list: Bob sees all 3 Project P chats (own + Alice's active & archived), NOT Alice's private chat
      const allRes = await callTool(bobMcp, "chat_list", { project_id: projP, limit: 2, offset: 0 });
      expect(allRes.error, allRes.text).toBe(false);
      const page1 = allRes.json();
      expect(page1.total).toBe(3);
      expect(page1.chats).toHaveLength(2);
      expect(page1.nextOffset).toBe(2);

      const page2 = (await callTool(bobMcp, "chat_list", { project_id: projP, limit: 2, offset: 2 })).json();
      expect(page2.chats).toHaveLength(1);
      expect(page2.nextOffset).toBeUndefined(); // leanJson omits null

      const allIds = [...page1.chats, ...page2.chats].map((c: { id: string }) => c.id);
      expect(allIds.sort()).toEqual([aliceActive.id, aliceArchived.id, bobProjectChat.id].sort());
      expect(allIds).not.toContain(alicePrivate.id);

      // Archived filter is per-user: Alice archiving aliceArchived does NOT archive it for Bob until Bob archives it himself
      const archBeforeBob = (await callTool(bobMcp, "chat_list", { project_id: projP, archived: "archived" })).json();
      expect(archBeforeBob.chats).toEqual([]);
      await bob.patch(url(spaceS, `/chats/${aliceArchived.id}`), { archived: true });
      const archOnly = (await callTool(bobMcp, "chat_list", { project_id: projP, archived: "archived" })).json();
      expect(archOnly.chats.map((c: { id: string }) => c.id)).toEqual([aliceArchived.id]);
      expect(archOnly.chats[0].readOnly).toBe(true);
      expect(archOnly.chats[0].archived).toBe(true);

      // Search by message content (matches "schema migration"), does NOT match hidden peer agent name or secret
      const searchHit = (await callTool(bobMcp, "chat_list", { project_id: projP, query: "schema migration" })).json();
      expect(searchHit.chats.map((c: { id: string }) => c.id)).toEqual([aliceArchived.id]);
      const searchSecret = (await callTool(bobMcp, "chat_list", { project_id: projP, query: "ghp_00001111" })).json();
      expect(searchSecret.chats).toEqual([]);
      const searchPeerAgent = (await callTool(bobMcp, "chat_list", { project_id: projP, query: "alice-mcp-runner" })).json();
      expect(searchPeerAgent.chats).toEqual([]);

      // 2. chat_read: paginated reading of Alice's 8-message Project P chat as Bob (sanitized + readOnly)
      const read1 = (await callTool(bobMcp, "chat_read", { chat_id: aliceActive.id, limit: 3 })).json();
      expect(read1.total).toBe(8);
      expect(read1.messages).toHaveLength(3);
      expect(read1.hasMore).toBe(true);
      expect(read1.chat.readOnly).toBe(true);
      expect(read1.chat.agents).toEqual(["claude-code"]);
      expect(JSON.stringify(read1)).not.toContain("alice-mcp-runner");
      expect(JSON.stringify(read1)).not.toContain("ghp_00001111");

      const read2 = (await callTool(bobMcp, "chat_read", { chat_id: aliceActive.id, limit: 3, before_seq: read1.nextBeforeSeq })).json();
      expect(read2.messages).toHaveLength(3);
      expect(read2.hasMore).toBe(true);
      expect(read2.latestSeq).toBeLessThan(read1.oldestSeq);

      const read3 = (await callTool(bobMcp, "chat_read", { chat_id: aliceActive.id, limit: 3, before_seq: read2.nextBeforeSeq })).json();
      expect(read3.messages).toHaveLength(2);
      expect(read3.hasMore).toBe(false);
      expect(read3.nextBeforeSeq).toBeUndefined();

      // Forward pagination via after_seq
      const forward = (await callTool(bobMcp, "chat_read", { chat_id: aliceActive.id, limit: 3, after_seq: read3.latestSeq })).json();
      expect(forward.messages.map((m: { seq: number }) => m.seq)).toEqual(read2.messages.map((m: { seq: number }) => m.seq));

      const summaryOnly = (await callTool(bobMcp, "chat_read", { chat_id: aliceActive.id, ref: "summary" })).json();
      expect(summaryOnly.ref).toBe("summary");
      expect(summaryOnly.messages).toEqual([]);
      expect(summaryOnly.chat.summary).toBeTruthy();
      const recent = (await callTool(bobMcp, "chat_read", { chat_id: aliceActive.id, ref: "recent", turns: 2 })).json();
      expect(recent.ref).toBe("recent");
      expect(recent.messages).toHaveLength(2);
      const pickedId = read1.messages[0].id as string;
      const picked = (await callTool(bobMcp, "chat_read", { chat_id: aliceActive.id, ref: "messages", message_ids: [pickedId] })).json();
      expect(picked.messages.map((m: { id: string }) => m.id)).toEqual([pickedId]);
      expect(JSON.stringify(picked)).not.toContain("ghp_00001111");
      const bobMsg = (await bob.post(url(spaceS, `/chats/${bobProjectChat.id}/messages`), { body: "FOREIGN_CHAT_MESSAGE" })).json().message as { id: string };
      const leaked = (await callTool(bobMcp, "chat_read", { chat_id: aliceActive.id, ref: "messages", message_ids: [bobMsg.id] })).json();
      expect(leaked.messages).toEqual([]);
      expect(JSON.stringify(leaked)).not.toContain("FOREIGN_CHAT_MESSAGE");

      // Bob can read Alice's archived Project P chat
      const readArchived = await callTool(bobMcp, "chat_read", { chat_id: aliceArchived.id });
      expect(readArchived.error).toBe(false);
      expect(readArchived.json().chat.archived).toBe(true);
      expect(readArchived.json().messages[0].body).toContain("schema migration");

      // Permission denied: Bob CANNOT read Alice's private non-project chat
      const readPrivate = await callTool(bobMcp, "chat_read", { chat_id: alicePrivate.id });
      expect(readPrivate.error).toBe(true);

      // Permission denied: Charlie (different space) and Alice's Space-T-only token CANNOT read Space S chats or Project P memory
      expect((await callTool(charlieMcp, "chat_list", { project_id: projP })).error).toBe(true);
      expect((await callTool(charlieMcp, "chat_read", { chat_id: aliceActive.id })).error).toBe(true);
      expect((await callTool(charlieMcp, "project_memory", { project_id: projP })).error).toBe(true);

      expect((await callTool(aliceScopedMcp, "chat_list", { space_id: spaceS })).error).toBe(true);
      expect((await callTool(aliceScopedMcp, "chat_read", { chat_id: aliceActive.id })).error).toBe(true);
      expect((await callTool(aliceScopedMcp, "project_memory", { project_id: projP })).error).toBe(true);

      // 3. project_memory: returns both "当前进度与待办" progressCard and paginated memory entries
      const memRes = await callTool(bobMcp, "project_memory", { project_id: projP, limit: 2, offset: 0 });
      expect(memRes.error).toBe(false);
      const memData = memRes.json();
      expect(memData.project).toMatchObject({ id: projP, name: "Shared Project" });
      expect(memData.progressCard).toMatchObject({ kind: "progress", title: "当前进度与待办" });
      expect(memData.progressCard.body).toContain("补齐 MCP 对话与进度读取");
      expect(memData.total).toBe(3);
      expect(memData.memory).toHaveLength(2);
      expect(memData.nextOffset).toBe(2);

      // Filtered project_memory still returns progressCard
      const memFiltered = (await callTool(bobMcp, "project_memory", { project_id: projP, kind: "decision" })).json();
      expect(memFiltered.progressCard?.title).toBe("当前进度与待办");
      expect(memFiltered.memory.map((e: { title: string }) => e.title)).toEqual(["扁平克制设计规范"]);

      // 4. mcp_batch can execute chat_list + project_memory in parallel
      const batch = (
        await callTool(bobMcp, "mcp_batch", {
          calls: [
            { tool: "chat_list", args: { project_id: projP } },
            { tool: "project_memory", args: { project_id: projP } },
          ],
        })
      ).json();
      expect(batch.count).toBe(2);
      expect(batch.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
    } finally {
      await bobMcp.close();
      await charlieMcp.close();
      await aliceScopedMcp.close();
    }
  });
});
