import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildExternalChatPrompt, sanitizePublicUrl, setLocaleResolver, type AgentChatInfo } from "@nootion/shared";
import { buildChatExternalPromptForUi, ChatExportNotice, ChatImportDialog, ChatMoreMenu, CopyExternalChatButton } from "../src/agents/ChatTransfer";

const baseChat: AgentChatInfo = {
  id: "chat-abc-123",
  spaceId: "space-xyz",
  projectId: "proj-456",
  title: "Fix export pipeline",
  agentId: "agent-1",
  model: "",
  effort: "",
  summary: "",
  summarizedSeq: 0,
  waiting: false,
  createdAt: "2026-12-31T00:00:00.000Z",
  updatedAt: "2026-12-31T00:00:00.000Z",
};

describe("external chat continuation prompt & transfer UI", () => {
  it("builds accurate credential-free prompts for project, non-project, and read-only chats", () => {
    setLocaleResolver(() => "zh");
    const projectPrompt = buildChatExternalPromptForUi({
      chat: baseChat,
      spaceName: "主空间",
      projectName: "Nootion 开发",
      origin: "https://nootion.wulianxx.com",
    });
    expect(projectPrompt).toContain("chat-abc-123");
    expect(projectPrompt).toContain("space-xyz");
    expect(projectPrompt).toContain("proj-456");
    expect(projectPrompt).toContain("Fix export pipeline");
    expect(projectPrompt).toContain("https://nootion.wulianxx.com/agents?space=space-xyz&project=proj-456&task=chat&chat=chat-abc-123");
    expect(projectPrompt).toContain("https://nootion.wulianxx.com/mcp");
    expect(projectPrompt).toContain("chat_read");
    expect(projectPrompt).toContain("project_memory");

    const personalPrompt = buildChatExternalPromptForUi({
      chat: { ...baseChat, id: "chat-personal-9", projectId: null, title: "Personal task" },
      spaceName: "主空间",
      origin: "https://nootion.wulianxx.com",
    });
    expect(personalPrompt).toContain("chat-personal-9");
    expect(personalPrompt).toContain("space-xyz");
    expect(personalPrompt).not.toContain("proj-456");
    expect(personalPrompt).not.toContain("project_memory");
    expect(personalPrompt).toContain("https://nootion.wulianxx.com/agents?space=space-xyz&task=chat&chat=chat-personal-9");
    expect(personalPrompt).toContain("chat_read");

    const readOnlyPrompt = buildChatExternalPromptForUi({
      chat: { ...baseChat, readOnly: true },
      spaceName: "主空间",
      projectName: "Nootion 开发",
      origin: "https://nootion.wulianxx.com",
    });
    expect(readOnlyPrompt).toContain("只读");

    // Credential sanitization defense
    const scrubbed = buildExternalChatPrompt({
      chatId: "chat-1",
      spaceId: "space-1",
      title: "Debug with sk-ant-secret1234567890 and Bearer mytoken999",
      chatUrl: "https://user:pass@nootion.wulianxx.com/agents?space=space-1&task=chat&chat=chat-1&token=nt_secret123",
      mcpUrl: "https://nootion.wulianxx.com/mcp?api_key=abc123",
    });
    expect(scrubbed).not.toContain("sk-ant-secret1234567890");
    expect(scrubbed).not.toContain("mytoken999");
    expect(scrubbed).not.toContain("user:pass");
    expect(scrubbed).not.toContain("nt_secret123");
    expect(scrubbed).not.toContain("abc123");
    expect(sanitizePublicUrl("https://u:p@example.com/a?token=1&chat=2")).toBe("https://example.com/a?chat=2");
  });

  it("renders CopyExternalChatButton, ChatMoreMenu, ChatExportNotice, and ChatImportDialog cleanly", () => {
    setLocaleResolver(() => "zh");
    const copyHtml = renderToStaticMarkup(createElement(CopyExternalChatButton, { chat: baseChat, spaceName: "Space", projectName: "Proj" }));
    expect(copyHtml).toContain("data-chat-copy-external");
    expect(copyHtml).toContain("复制到外部环境");

    const moreHtml = renderToStaticMarkup(
      createElement(ChatMoreMenu, {
        spaceId: "space-xyz",
        chat: baseChat,
        mayEdit: true,
        onOpenImport: () => {},
        onExportFeedback: () => {},
      }),
    );
    expect(moreHtml).toContain("data-chat-more");

    const noticeHtml = renderToStaticMarkup(
      createElement(ChatExportNotice, {
        feedback: { kind: "warn", message: "2 missing files" },
        onDismiss: () => {},
      }),
    );
    expect(noticeHtml).toContain('data-chat-export-notice="warn"');
    expect(noticeHtml).toContain("2 missing files");

    const qc = new QueryClient();
    const dialogHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(ChatImportDialog, {
          spaceId: "space-xyz",
          defaultProjectId: "proj-456",
          projects: [],
          agents: [],
          onClose: () => {},
          onImported: () => {},
        }),
      ),
    );
    expect(dialogHtml).toContain("data-chat-import-dialog");
    expect(dialogHtml).toContain("data-chat-import-dropzone");
    expect(dialogHtml).toContain("data-chat-import-submit");
  });
});
