import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { AgentRunner } from "../src/runner.js";

it("keeps what was answered when the server turns a split down", async () => {
  const replies: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const refused = req.url!.endsWith("/actions");
      if (req.url!.endsWith("/messages")) replies.push((JSON.parse(raw) as { body: string }).body);
      res.writeHead(refused ? 409 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(refused ? { error: "task_split_needs_decision", message: "No reasons." } : { ok: true, message: { id: "r1", seq: 2 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-runner-split-"));
  try {
    const runner = new AgentRunner({
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      agentToken: "nta_test",
      kind: "codex",
      repoDir: dir,
      dataDir: dir,
      answerer: async () => ({ text: 'The export is fixed.\n\n```json\n{"tasks":[{"title":"Extra","acceptance":"- ok"}]}\n```', tokensUsed: 1, costCentsUsed: 0 }),
    });
    const asked = { id: "m1", seq: 1, threadId: "chat:c1", spaceId: "s1", fromType: "human", senderName: "P", body: "Fix the export", kind: "message", createdAt: new Date().toISOString(), mentions: [], readBy: [] };
    const ctx = { chat: { id: "c1", spaceId: "s1", projectId: null, title: "T", summary: "", summarizedSeq: 0, model: "", effort: "" }, rules: "", team: [], tasks: [], memory: [], messages: [asked] };
    const me = { id: "a1", name: "codex", kind: "codex", duty: "", model: "", effort: "", capabilities: [] };
    const answer = (runner as unknown as { answerTogether: (...args: unknown[]) => Promise<void> }).answerTogether.bind(runner);
    await answer("s1", [asked], ctx, async () => ctx, me, new AbortController().signal);
    expect(replies.at(-1)).toContain("The export is fixed.");
    expect(replies.at(-1)).toContain("/split");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("names a conversation that still has its first sentence for a name, and starts one beside a full load of tasks", async () => {
  const titles: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      if (req.method === "PATCH") titles.push((JSON.parse(raw) as { title: string }).title);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, message: { id: "r1", seq: 4 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-runner-title-"));
  try {
    const runner = new AgentRunner({
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      agentToken: "nta_test",
      kind: "codex",
      repoDir: dir,
      dataDir: dir,
      answerer: async () => ({ text: "修复导出", tokensUsed: 1, costCentsUsed: 0 }),
    });
    const inner = runner as unknown as { slots: Map<string, unknown>; tasksAtOnce: number; full: boolean; chatRoom: () => number; answerTogether: (...args: unknown[]) => Promise<void> };
    const said = (id: string, seq: number, fromType: string) => ({ id, seq, threadId: "chat:c1", spaceId: "s1", fromType, senderName: "P", body: "Fix the export", kind: "message", createdAt: new Date().toISOString(), mentions: [], readBy: [] });
    const asked = said("m3", 3, "human");
    const ctx = { chat: { id: "c1", spaceId: "s1", projectId: null, title: "Fix the export", summary: "", summarizedSeq: 0, model: "", effort: "" }, rules: "", team: [], tasks: [], memory: [], messages: [said("m1", 1, "human"), said("m2", 2, "agent"), asked] };
    const me = { id: "a1", name: "codex", kind: "codex", duty: "", model: "", effort: "", capabilities: [] };
    const answer = (untitled: boolean) => inner.answerTogether("s1", [asked], { ...ctx, untitled }, async () => ({ ...ctx, untitled }), me, new AbortController().signal);
    await answer(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(titles).toEqual([]);
    await answer(true);
    await expect.poll(() => titles).toEqual(["修复导出"]);

    for (let i = 0; i < inner.tasksAtOnce; i++) inner.slots.set(`t${i}`, { taskId: `t${i}`, kind: "implement" });
    expect(inner.full).toBe(true);
    expect(inner.chatRoom()).toBe(inner.tasksAtOnce);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
