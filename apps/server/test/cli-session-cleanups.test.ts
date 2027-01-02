import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentChatContext, AgentChatInfo, AgentInfo, CliSessionCleanupInfo } from "@nootion/shared";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let space: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  space = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
});

afterEach(async () => {
  await app.close();
});

const url = (rest: string) => `/api/spaces/${space}/agents${rest}`;

async function makeAgent(name: string, kind = "claude-code") {
  const { token, agent } = (await admin.post(url("/tokens"), { name, kind })).json() as { token: string; agent: AgentInfo };
  const api = async (method: "GET" | "POST", path: string, payload?: object) => {
    const res = await app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, ...(res.json() as Record<string, unknown>) } as { status: number; [k: string]: any };
  };
  await api("POST", "/api/agents/heartbeat", { status: "idle" });
  return { id: agent.id, token, api };
}

async function bindRunner(machine: string) {
  const create = await admin.post("/api/runner-control/bind-codes", { name: "Mac" });
  const code = (create.json().binding.command as string).match(/\/api\/runner\/bind\/([A-Z2-9]{20})\b/)![1]!;
  const redeem = await app.inject({
    method: "POST",
    url: "/api/runner/bind",
    payload: { code, machine, platform: "darwin", arch: "arm64", runnerVersion: "abc12345" },
  });
  expect(redeem.statusCode).toBe(200);
  return redeem.json() as { runnerId: string; runnerToken: string };
}

describe("CLI session cleanup queue and same-kind handoff context", () => {
  it("queues cleanup on single and batch delete, delivers it on heartbeat/poll, and acks idempotently", async () => {
    const runner = await bindRunner("mac-mini");
    const agent = await makeAgent("claude-a");
    const sync = await agent.api("POST", "/api/agents/runner-accounts/sync", {
      accountId: "claude-a",
      label: "Claude A",
      kind: "claude-code",
      machine: "mac-mini",
      agentId: agent.id,
      enabled: true,
      state: "online",
      fingerprint: "fp-aaaa",
    });
    expect(sync.status).toBe(200);

    const chatA = (await admin.post(url("/chats"), { agentId: agent.id })).json().chat as AgentChatInfo;
    const chatB = (await admin.post(url("/chats"), { agentId: agent.id })).json().chat as AgentChatInfo;
    expect((await agent.api("POST", "/api/agents/heartbeat", { status: "idle", chatId: chatA.id, cliSessionId: "sess-aaaa-1111" })).status).toBe(200);
    expect((await agent.api("POST", "/api/agents/heartbeat", { status: "idle", chatId: chatB.id, cliSessionId: "sess-bbbb-2222" })).status).toBe(200);

    expect((await admin.delete(url(`/chats/${chatA.id}`))).statusCode).toBe(200);
    const hb = await app.inject({
      method: "POST",
      url: "/api/runner/heartbeat",
      headers: { authorization: `Bearer ${runner.runnerToken}` },
      payload: { machine: "mac-mini", platform: "darwin", arch: "arm64", runnerVersion: "abc12345" },
    });
    expect(hb.statusCode).toBe(200);
    const pending = hb.json().cliSessionCleanups as CliSessionCleanupInfo[];
    expect(pending).toEqual(expect.arrayContaining([expect.objectContaining({ chatId: chatA.id, cliSessionId: "sess-aaaa-1111", kind: "claude-code" })]));

    const cleanupId = pending.find((row) => row.chatId === chatA.id)!.id;
    const ack = await app.inject({
      method: "POST",
      url: `/api/runner/cli-session-cleanups/${cleanupId}/ack`,
      headers: { authorization: `Bearer ${runner.runnerToken}` },
    });
    expect(ack.statusCode).toBe(200);
    const ackAgain = await app.inject({
      method: "POST",
      url: `/api/runner/cli-session-cleanups/${cleanupId}/ack`,
      headers: { authorization: `Bearer ${runner.runnerToken}` },
    });
    expect(ackAgain.statusCode).toBe(200);

    expect((await admin.post(url("/chats/archived/delete"), { ids: [chatB.id] })).statusCode).toBe(200);
    const poll = await app.inject({
      method: "POST",
      url: "/api/runner/poll",
      headers: { authorization: `Bearer ${runner.runnerToken}` },
      payload: { timeoutMs: 0 },
    });
    expect(poll.statusCode).toBe(200);
    const leftover = poll.json().cliSessionCleanups as CliSessionCleanupInfo[];
    expect(leftover.some((row) => row.chatId === chatA.id)).toBe(false);
    expect(leftover).toEqual(expect.arrayContaining([expect.objectContaining({ chatId: chatB.id, cliSessionId: "sess-bbbb-2222" })]));

    const agentHb = await agent.api("POST", "/api/agents/heartbeat", { status: "idle" });
    expect(agentHb.cliSessionCleanups).toEqual(expect.arrayContaining([expect.objectContaining({ chatId: chatB.id })]));
    const agentAck = await agent.api("POST", `/api/agents/cli-session-cleanups/${leftover.find((row) => row.chatId === chatB.id)!.id}/ack`, {});
    expect(agentAck.status).toBe(200);
  });

  it("exposes the prior same-kind CLI session for same-machine handoff and hides a cross-kind one", async () => {
    await bindRunner("mac-mini");
    const first = await makeAgent("claude-a", "claude-code");
    const second = await makeAgent("claude-b", "claude-code");
    const other = await makeAgent("codex-a", "codex");
    for (const [agent, accountId, fingerprint] of [
      [first, "claude-a", "fp-aaaa"],
      [second, "claude-b", "fp-bbbb"],
      [other, "codex-a", "fp-cccc"],
    ] as const) {
      expect(
        (
          await agent.api("POST", "/api/agents/runner-accounts/sync", {
            accountId,
            label: accountId,
            kind: agent === other ? "codex" : "claude-code",
            machine: "mac-mini",
            agentId: agent.id,
            enabled: true,
            state: "online",
            fingerprint,
          })
        ).status,
      ).toBe(200);
    }

    const chat = (await admin.post(url("/chats"), { agentId: first.id })).json().chat as AgentChatInfo;
    expect((await first.api("POST", "/api/agents/heartbeat", { status: "idle", chatId: chat.id, cliSessionId: "sess-handoff-01" })).status).toBe(200);

    expect((await admin.patch(url(`/chats/${chat.id}`), { agentId: second.id })).statusCode).toBe(200);
    const same = (await second.api("GET", url(`/chats/${chat.id}/context`))).context as AgentChatContext;
    expect(same.priorCliSession).toEqual({ sessionId: "sess-handoff-01", sourceFingerprint: "fp-aaaa", sourceKind: "claude-code" });

    expect((await admin.patch(url(`/chats/${chat.id}`), { agentId: other.id })).statusCode).toBe(200);
    const cross = (await other.api("GET", url(`/chats/${chat.id}/context`))).context as AgentChatContext;
    expect(cross.priorCliSession ?? null).toBeNull();
  });
});
