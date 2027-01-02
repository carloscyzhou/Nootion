import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import type { AgentInfo, AgentMessageInfo } from "@nootion/shared";
import { agentMessages, agentTaskChats, agentTasks } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

let app: FastifyInstance;
let admin: Client;
let lea: Client;
let outsider: Client;
let team: string;
let adminId: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  adminId = (await admin.get("/api/auth/me")).json().user.id;
  team = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
  lea = await inviteUser(app, admin, { name: "Lea", email: "lea@example.com", password: "a-long-password-1" });
  const leaId = (await lea.get("/api/auth/me")).json().user.id;
  await admin.put(`/api/workspaces/${team}/members`, { userId: leaId, role: "editor" });
  outsider = await inviteUser(app, admin, { name: "Out", email: "out@example.com", password: "a-long-password-2" });
});

afterEach(async () => {
  await app.close();
});

const url = (rest = "") => `/api/spaces/${team}/agents${rest}`;

async function createAgentAndChat(who: Client, name: string, projectId?: string) {
  const { agent } = (await who.post(url("/tokens"), { name, kind: "codex" })).json() as { token: string; agent: AgentInfo };
  const chat = (await who.post(url("/chats"), { agentId: agent.id, ...(projectId ? { projectId } : {}) })).json().chat;
  return { agent, chat };
}

function seedMessages(chatId: string, count: number, agentId: string) {
  const now = Date.now() - count * 1000;
  for (let i = 1; i <= count; i++) {
    app.db
      .insert(agentMessages)
      .values({
        id: randomUUID(),
        seq: i,
        spaceId: team,
        threadId: `chat:${chatId}`,
        fromType: "human",
        fromUserId: adminId,
        toAgentId: agentId,
        kind: "message",
        body: `msg-${i}`,
        fileIds: [],
        mentions: [],
        round: 1,
        readBy: [],
        createdAt: new Date(now + i * 1000),
      })
      .run();
  }
}

describe("chat pagination (30/31 boundary, before/after, shared & archived)", () => {
  it("returns exact 30 messages with hasMore=false", async () => {
    const { agent, chat } = await createAgentAndChat(admin, "Bot30");
    seedMessages(chat.id, 30, agent.id);
    const res = await admin.get(url(`/chats/${chat.id}?limit=30`));
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.messages).toHaveLength(30);
    expect(body.hasMore).toBe(false);
    expect(body.oldestSeq).toBe(1);
    expect(body.latestSeq).toBe(30);
  });

  it("paginates 31 messages cleanly across initial, beforeSeq, and afterSeq boundaries", async () => {
    const { agent, chat } = await createAgentAndChat(admin, "Bot31");
    seedMessages(chat.id, 31, agent.id);

    const p1 = (await admin.get(url(`/chats/${chat.id}?limit=30`))).json();
    expect(p1.messages).toHaveLength(30);
    expect(p1.hasMore).toBe(true);
    expect(p1.oldestSeq).toBe(2);
    expect(p1.latestSeq).toBe(31);
    expect(p1.nextBeforeSeq).toBe(2);

    const p2 = (await admin.get(url(`/chats/${chat.id}?limit=30&beforeSeq=${p1.nextBeforeSeq}`))).json();
    expect(p2.messages).toHaveLength(1);
    expect(p2.messages[0].seq).toBe(1);
    expect(p2.hasMore).toBe(false);

    const afterMid = (await admin.get(url(`/chats/${chat.id}?limit=30&afterSeq=29`))).json();
    expect(afterMid.messages.map((m: AgentMessageInfo) => m.seq)).toEqual([30, 31]);
    expect(afterMid.hasMore).toBe(false);

    const afterEnd = (await admin.get(url(`/chats/${chat.id}?limit=30&afterSeq=31`))).json();
    expect(afterEnd.messages).toHaveLength(0);
    expect(afterEnd.hasMore).toBe(false);
  });

  it("supports pagination for shared workspace members and archived chats", async () => {
    const project = (await admin.post(url("/projects"), { name: "SharedProj" })).json().project;
    const { agent, chat } = await createAgentAndChat(admin, "BotShared", project.id);
    seedMessages(chat.id, 35, agent.id);

    // Shared member Lea can paginate
    const leaP1 = (await lea.get(url(`/chats/${chat.id}?limit=30`))).json();
    expect(leaP1.messages).toHaveLength(30);
    expect(leaP1.hasMore).toBe(true);
    const leaP2 = (await lea.get(url(`/chats/${chat.id}?limit=30&beforeSeq=${leaP1.nextBeforeSeq}`))).json();
    expect(leaP2.messages).toHaveLength(5);
    expect(leaP2.hasMore).toBe(false);

    // Archive chat and verify pagination still works
    await admin.patch(url(`/chats/${chat.id}`), { archived: true });
    const archP1 = (await admin.get(url(`/chats/${chat.id}?limit=30`))).json();
    expect(archP1.messages).toHaveLength(30);
    expect(archP1.hasMore).toBe(true);
    const archP2 = (await admin.get(url(`/chats/${chat.id}?limit=30&beforeSeq=${archP1.nextBeforeSeq}`))).json();
    expect(archP2.messages).toHaveLength(5);
    expect(archP2.hasMore).toBe(false);
  });

  it("reflects answeredAt updates and withdrawn messages when refreshing the latest page", async () => {
    const { agent, chat } = await createAgentAndChat(admin, "BotMut");
    seedMessages(chat.id, 10, agent.id);

    const initial = (await admin.get(url(`/chats/${chat.id}?limit=30`))).json();
    const targetAnswer = initial.messages[4] as AgentMessageInfo;
    const targetWithdraw = initial.messages[6] as AgentMessageInfo;

    // Mark one message answered and withdraw another (move out of threadId)
    const now = new Date();
    app.db.update(agentMessages).set({ answeredAt: now }).where(eq(agentMessages.id, targetAnswer.id)).run();
    app.db.update(agentMessages).set({ threadId: `recalled:${targetWithdraw.id}` }).where(eq(agentMessages.id, targetWithdraw.id)).run();

    const refreshed = (await admin.get(url(`/chats/${chat.id}?limit=30`))).json();
    const ids = refreshed.messages.map((m: AgentMessageInfo) => m.id);
    expect(ids).not.toContain(targetWithdraw.id);
    const updated = refreshed.messages.find((m: AgentMessageInfo) => m.id === targetAnswer.id);
    expect(updated?.answeredAt).toBeTruthy();
  });

  it("returns complete allTasks before loading older pages and includes older message tasks on beforeSeq pages", async () => {
    const { agent, chat } = await createAgentAndChat(admin, "BotTasks");
    seedMessages(chat.id, 35, agent.id);
    const msgs = app.db.select().from(agentMessages).where(eq(agentMessages.threadId, `chat:${chat.id}`)).all();
    const olderMsg = msgs.find((m) => m.seq === 5)!;
    const recentMsg = msgs.find((m) => m.seq === 34)!;

    const oldTaskId = randomUUID();
    const recentTaskId = randomUUID();
    const now = new Date();
    app.db
      .insert(agentTasks)
      .values([
        {
          id: oldTaskId,
          spaceId: team,
          title: "Old Page Task",
          description: "",
          status: "in_progress" as const,
          priority: "medium" as const,
          createdByType: "human" as const,
          createdById: adminId,
          ownerUserId: adminId,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: recentTaskId,
          spaceId: team,
          title: "Recent Page Task",
          description: "",
          status: "todo" as const,
          priority: "medium" as const,
          createdByType: "human" as const,
          createdById: adminId,
          ownerUserId: adminId,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();
    app.db
      .insert(agentTaskChats)
      .values([
        { taskId: oldTaskId, chatId: chat.id, messageId: olderMsg.id },
        { taskId: recentTaskId, chatId: chat.id, messageId: recentMsg.id },
      ])
      .run();

    // Initial page (latest 30) still returns complete allTasks including the older page's task
    const p1 = (await admin.get(url(`/chats/${chat.id}?limit=30`))).json();
    expect(p1.allTasks.map((x: { id: string }) => x.id).sort()).toEqual([oldTaskId, recentTaskId].sort());
    expect(p1.tasks[recentMsg.id]?.map((x: { id: string }) => x.id)).toEqual([recentTaskId]);
    expect(p1.tasks[olderMsg.id]).toBeUndefined();

    // Older page returns the older message's task in tasks[olderMsg.id]
    const p2 = (await admin.get(url(`/chats/${chat.id}?limit=30&beforeSeq=${p1.nextBeforeSeq}`))).json();
    expect(p2.tasks[olderMsg.id]?.map((x: { id: string }) => x.id)).toEqual([oldTaskId]);
  });

  it("keeps each conversation's tasks and outputs apart, including chats with no project", async () => {
    const projectId = (await admin.post(url("/projects"), { name: "Paper" })).json().project.id as string;
    const spaceA = await createAgentAndChat(admin, "SpaceA");
    const spaceB = await createAgentAndChat(admin, "SpaceB");
    const projectA = await createAgentAndChat(admin, "ProjA", projectId);
    const projectB = await createAgentAndChat(admin, "ProjB", projectId);
    let seq = 100;
    for (const item of [spaceA, spaceB, projectA, projectB]) {
      app.db.insert(agentMessages).values({
        id: randomUUID(), seq: seq++, spaceId: team, threadId: `chat:${item.chat.id}`, fromType: "human",
        fromUserId: adminId, toAgentId: item.agent.id, kind: "message", body: "hello", fileIds: [], mentions: [],
        round: 1, readBy: [], createdAt: new Date(),
      }).run();
    }
    const now = new Date();
    /**
     * Links one task to a conversation and returns the task id.
     * @param chatId Conversation that owns the task.
     * @param title Task title.
     * @param project Task project, or null for a space chat.
     */
    const link = (chatId: string, title: string, project: string | null) => {
      const id = randomUUID();
      const message = app.db.select().from(agentMessages).where(eq(agentMessages.threadId, `chat:${chatId}`)).all()[0]!;
      app.db.insert(agentTasks).values({
        id, spaceId: team, projectId: project, title, description: "", status: "in_progress", priority: "medium",
        createdByType: "human", createdById: adminId, ownerUserId: adminId, sourceChatId: chatId, createdAt: now, updatedAt: now,
      }).run();
      app.db.insert(agentTaskChats).values({ taskId: id, chatId, messageId: message.id }).run();
      return id;
    };
    const spaceTask = link(spaceA.chat.id, "Space only", null);
    const projectTask = link(projectA.chat.id, "Project only", projectId);
    const read = async (chatId: string) => (await admin.get(url(`/chats/${chatId}?limit=30`))).json() as { allTasks: { id: string }[]; outputs: { href: string }[] };
    expect((await read(spaceA.chat.id)).allTasks.map((x) => x.id)).toEqual([spaceTask]);
    expect((await read(spaceB.chat.id)).allTasks.map((x) => x.id)).toEqual([]);
    expect((await read(projectA.chat.id)).allTasks.map((x) => x.id)).toEqual([projectTask]);
    expect((await read(projectB.chat.id)).allTasks.map((x) => x.id)).toEqual([]);
    for (const [id, expected] of [[spaceA.chat.id, [spaceTask]], [spaceB.chat.id, []], [projectA.chat.id, [projectTask]], [projectB.chat.id, []]] as const) {
      const result = await admin.get(url(`/chats/${id}/messages`));
      expect(result.statusCode).toBe(200);
      expect(result.json().allTasks.map((task: { id: string }) => task.id)).toEqual(expected);
    }
  });
});

describe("attachment thumbnails (permissions, 415, 503, cache hit, cleanup)", () => {
  async function uploadPageFile(who: Client, pageId: string, filename: string, contentType: string, content: Buffer) {
    const boundary = "----nootion-test-boundary";
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
      content,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await who.request("POST", `/api/pages/${pageId}/attachments`, payload, {
      "content-type": `multipart/form-data; boundary=${boundary}`,
    });
    expect(res.statusCode).toBe(200);
    return res.json().attachment as { id: string; filename: string; mimeType: string; size: number; url: string };
  }

  it("enforces same permissions as original, caches thumbnails, rejects non-images (415) and broken images (503), and cleans up on delete", async () => {
    const page = (await admin.post(`/api/pages`, { workspaceId: team, title: "Thumbs" })).json().page;

    const img = await uploadPageFile(admin, page.id, "pixel.png", "image/png", PNG);
    const txt = await uploadPageFile(admin, page.id, "note.txt", "text/plain", Buffer.from("hello world"));
    const bad = await uploadPageFile(admin, page.id, "broken.png", "image/png", Buffer.from("not-a-valid-png-file"));

    // Unauthorized user rejected identically to original
    const origOut = await outsider.get(`/api/attachments/${img.id}`);
    const thumbOut = await outsider.get(`/api/attachments/${img.id}/thumbnail?w=320`);
    expect(origOut.statusCode).toBe(404);
    expect(thumbOut.statusCode).toBe(404);

    // Non-image returns 415
    const nonImg = await admin.get(`/api/attachments/${txt.id}/thumbnail?w=320`);
    expect(nonImg.statusCode).toBe(415);

    // Broken image returns 503 and never falls back to original bytes
    const brokenRes = await admin.get(`/api/attachments/${bad.id}/thumbnail?w=320`);
    expect(brokenRes.statusCode).toBe(503);
    expect(brokenRes.rawPayload.equals(Buffer.from("not-a-valid-png-file"))).toBe(false);

    // Valid image returns compressed JPEG thumbnail and caches it on disk (skipped when CI apt-install failed)
    if (process.env.NOOTION_SKIP_THUMBNAILS !== "1") {
      const ok1 = await admin.get(`/api/attachments/${img.id}/thumbnail?w=320`);
      expect(ok1.statusCode).toBe(200);
      expect(ok1.headers["content-type"]).toBe("image/jpeg");
      const cacheFile = path.join(app.config.dataDir, "thumbnails", `${img.id}-320.jpg`);
      expect(fs.existsSync(cacheFile)).toBe(true);
      const mtime1 = fs.statSync(cacheFile).mtimeMs;

      // Second request hits cache without regenerating
      const ok2 = await admin.get(`/api/attachments/${img.id}/thumbnail?w=320`);
      expect(ok2.statusCode).toBe(200);
      expect(fs.statSync(cacheFile).mtimeMs).toBe(mtime1);

      // Deleting attachment cleans up cached thumbnail
      const del = await admin.delete(`/api/attachments/${img.id}`);
      expect(del.statusCode).toBe(200);
      expect(fs.existsSync(cacheFile)).toBe(false);
    }
  });
});
