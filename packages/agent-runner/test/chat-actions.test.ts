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
