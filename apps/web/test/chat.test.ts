import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentInfo, AgentMessageInfo, AgentToolUse } from "@nootion/shared";
import { inTurn, turnOf } from "../src/agents/ChatView";
import { quoteOf } from "../src/agents/FileViewer";
import { matchFiles } from "../src/agents/fileLinks";
import { agentDoing, agentState } from "../src/agents/parts";
import { RichText } from "../src/agents/RichText";
import { ChatProcessLog } from "../src/agents/ToolLog";

const message = (id: string, seq: number, more: Partial<AgentMessageInfo> = {}) => ({ id, seq, fromType: "human", kind: "message", replyToId: null, ...more }) as AgentMessageInfo;
const answer = (id: string, seq: number, replyToId: string) => message(id, seq, { fromType: "agent", replyToId });

describe("a conversation", () => {
  it("puts each answer after its question, and tells what is answered now from what waits", () => {
    const [a, b, c] = [message("a", 1), message("b", 2), message("c", 4)];
    expect(inTurn([a, b, answer("ra", 3, "a"), c]).map((m) => m.id)).toEqual(["a", "ra", "b", "c"]);
    expect(turnOf([a, b, answer("ra", 3, "a"), c])).toEqual({ now: b, queued: [c] });
    expect(turnOf([a, b, message("d", 5, { interrupt: true })]).now?.id).toBe("d");
    expect(turnOf([a, answer("ra", 3, "a")])).toEqual({ now: undefined, queued: [] });
  });

  it("counts the steps of the plan, never the tools, and keeps those folded", () => {
    const at = "2026-12-30T00:00:00.000Z";
    const tool: AgentToolUse = { id: "t", at, name: "Bash", what: "render", status: "success", finishedAt: "2026-12-30T00:01:47.000Z" };
    const plan: AgentToolUse = { id: "plan", at, name: "Plan", what: "", status: "running", steps: [{ title: "One", status: "done" }, { title: "Two", status: "running" }] };
    const html = (tools: AgentToolUse[], active: boolean) => renderToStaticMarkup(createElement(ChatProcessLog, { tools, active }));
    expect(html([tool], false)).toContain("1m 47s");
    expect(html([tool], false)).not.toContain("data-chat-steps");
    expect(html([tool], false)).not.toContain("data-chat-process-item");
    expect(html([tool, plan], true)).toContain("1/2");
    expect(html([tool, plan], true)).toContain('data-step-item="current"');
    expect(html([tool, plan], true)).toContain("Bash · render");
  });

  it("is what its agent is in while it answers", () => {
    const agent = { status: "busy", scope: "global", paused: false, quota: null, listening: true, activity: "", currentTaskTitle: "A task", runningTaskIds: ["chat:1", "t1"], tasksAtOnce: 2 } as unknown as AgentInfo;
    expect(agentState(agent)).toBe("In conversation");
    expect(agentDoing(agent)).toBe("In conversation");
    expect(agentDoing({ ...agent, runningTaskIds: ["t1"] })).toBe("A task");
  });
});

describe("pictures in what agents write", () => {
  const html = (text: string) => renderToStaticMarkup(createElement(RichText, { text }));
  it("are shown when Nootion has them; others are named, and never loaded from elsewhere", () => {
    expect(html("![Fig 1](/api/attachments/abc-1)")).toContain('<img src="/api/attachments/abc-1" alt="Fig 1"');
    const local = html("![图1](/Users/x/fig1.png)");
    expect(local).toContain("图1");
    expect(local).not.toContain("![");
    expect(local).not.toContain("<img");
    expect(html("![x](https://tracker.example/p.png)")).not.toContain("<img");
    expect(html("[x](javascript:alert(1))")).not.toContain("href");
  });
});

describe("files of the workspace", () => {
  const files = ["apps/web/src/agents/ChatView.tsx", "apps/web/src/agents/parts.tsx", "docs/chat.md", "packages/chatty/x.ts"];
  it("are found by name before path, and by letters in order", () => {
    expect(matchFiles(files, "chat", 9)).toEqual(["docs/chat.md", files[0], "packages/chatty/x.ts"]);
    expect(matchFiles(files, "awparts", 9)).toEqual([files[1]]);
    expect(matchFiles(files, "", 2)).toHaveLength(2);
  });
  it("are quoted with their place", () => {
    expect(quoteOf("a.ts", "1\n2\n3", { line: 2, endLine: 3 })).toBe("`a.ts:2-3`\n```\n2\n3\n```\n");
    expect(quoteOf("a.ts", "1", null)).toBe("`a.ts` ");
  });
});
