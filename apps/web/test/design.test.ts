import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DURATION, EASE_OUT } from "../src/ui/motion";

const src = path.join(import.meta.dirname, "../src");
const read = (file: string) => fs.readFileSync(path.join(src, file), "utf8");

/** The files that follow DESIGN.md: add each one that is redrawn. */
const FILES = [...fs.readdirSync(path.join(src, "ui")).map((f) => `ui/${f}`), "components/TabBar.tsx", "components/MoreMenu.tsx", "components/SplitView.tsx", "agents/QuotaView.tsx", "agents/PlanUsage.tsx", "agents/Board.tsx", "agents/AgentsPage.tsx", "agents/AgentView.tsx", "agents/AgentInsights.tsx", "agents/Mentions.tsx", "agents/ModelPicker.tsx", "agents/NewTask.tsx", "agents/Timeline.tsx", "agents/ProbeDetails.tsx", "agents/ToolLog.tsx", "agents/CollaborationView.tsx", "agents/TaskCollabPane.tsx", "agents/TaskView.tsx", "agents/Files.tsx", "agents/FileViewer.tsx", "agents/MessageBox.tsx", "agents/RichText.tsx", "agents/ChatView.tsx", "agents/ChoiceCard.tsx", "agents/ChatOutputs.tsx", "agents/ChatTransfer.tsx", "agents/pane.tsx", "agents/tabMeta.ts", "agents/Memory.tsx", "agents/ProjectDialog.tsx", "agents/ProjectPeople.tsx", "agents/LazyScroll.tsx", "agents/RulesDialog.tsx", "agents/SchedulesDialog.tsx", "agents/ArchivedChatsPage.tsx", "agents/RunnerGuide.tsx", "agents/RunnerControlSection.tsx", "agents/ConnectAgents.tsx", "agents/Usage.tsx", "agents/pickers.tsx", "components/ChatDoneSoundSetting.tsx", "latex/LatexWorkbench.tsx", "latex/LatexFileTree.tsx", "latex/LatexEditor.tsx", "latex/LatexPreview.tsx", "latex/LatexCommentsPanel.tsx", "latex/LatexHistoryDialog.tsx"];

const FORBIDDEN: [string, RegExp][] = [
  ["a size of its own", /\b(?:text|leading|[pm][xytrbl]?|gap|rounded|h|w|size)-\[[\d.]+(?:px|rem|em)?\]/],
  ["a colour by its value", /-\[(?:#|rgb|hsl|oklch)/],
  [
    "a colour of Tailwind's palette",
    /\b(?:bg|text|border|ring|fill|stroke|from|to|via)-(?:neutral|gray|zinc|slate|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d/,
  ],
  ["a gradient, glass or a shadow", /\b(?:bg-(?:linear|gradient|radial)-|backdrop-blur|shadow-)/],
  ["a container variant that does nothing", /\bmax-@/],
];

describe("DESIGN.md", () => {
  it.each(FILES)("%s only uses the tokens", (file) => {
    for (const [what, found] of FORBIDDEN) expect(read(file).match(found)?.[0], what).toBeUndefined();
  });

  it("keeps the client update reminder compact, overlayed, and safe on a phone", () => {
    const banner = read("components/UpdateNotice.tsx");
    expect(banner).toContain("data-client-update-banner");
    expect(banner).toContain("h-10");
    expect(banner).toContain("min-w-0");
    expect(banner).toContain("truncate");
    expect(banner).toContain("env(safe-area-inset-top)");
    expect(banner).toContain("createPortal");
    expect(banner).toContain("update.clientRefreshWarn");
    expect(banner).toContain("data-client-update-refresh");
  });

  it("Motion moves as the style sheet does", () => {
    const css = read("index.css");
    for (const [name, seconds] of Object.entries(DURATION)) expect(css).toContain(`--nt-dur-${name}: ${Math.round(seconds * 1000)}ms;`);
    expect(css).toContain(`--nt-ease-out: cubic-bezier(${EASE_OUT.join(", ")});`);
  });

  it("keeps the rounds and the live steps in the task, out of the collaboration messages", () => {
    const pane = read("agents/TaskCollabPane.tsx");
    const view = read("agents/TaskView.tsx");
    expect(pane).not.toContain("data-task-rounds");
    expect(pane).toContain("<MessageProcess");
    expect(view.match(/data-task-rounds/g)).toHaveLength(1);
    expect(view.match(/<TaskCollabPane/g)).toHaveLength(1);
    expect(view).toContain("<ProgressSection task={task} />");
    expect(view).toContain("toolsForRound");
  });

  it("keeps remaining task-list status columns reserved, and no longer lists estimated quota tasks", () => {
    const quota = read("agents/QuotaView.tsx");
    expect(quota).not.toContain("data-quota-tasks");
    expect(quota).not.toContain("agents.quota.panel.overBudget");
    expect(quota).not.toContain("agents.quota.panel.estimated");
    expect(quota).toContain('data-left-cell');
    expect(quota).toContain("w-40 shrink-0");
    expect(quota).toContain('data-today-cell');
    expect(quota).toContain("w-56 shrink-0");

    const chat = read("agents/ChatView.tsx");
    expect(chat).toContain('data-chat-task-row');
    expect(chat).toContain("min-w-0 flex-1 truncate");
    expect(chat).toContain("TASK_STATUS_COL");
    expect(chat.match(/TASK_STATUS_COL/g)?.length).toBeGreaterThanOrEqual(2);

    const parts = read("agents/parts.tsx");
    expect(parts).toContain('export const TASK_STATUS_COL = "w-24 shrink-0 truncate text-right"');
  });
});

// Carlos took both out more than once, and an old task card brought them back: people are managed in the space.
it("keeps members and the review switch out of the project settings", () => {
  const dialog = fs.readFileSync(path.join(src, "agents/ProjectDialog.tsx"), "utf8");
  expect(dialog).not.toMatch(/members\/|[Mm]emberAgentIds|agents\.project\.\w*[Mm]ember|ProjectPeople|skipReview/);
});

// Outer ring-1 box-shadows get clipped to corner arcs whenever an ancestor has overflow-hidden/auto; use inner border instead.
it("avoids outer ring-1 borders on cards and boxes in agents views", () => {
  const agentFiles = fs.readdirSync(path.join(src, "agents")).filter((f) => f.endsWith(".tsx"));
  for (const file of agentFiles) {
    const content = fs.readFileSync(path.join(src, "agents", file), "utf8");
    const badLines = content
      .split("\n")
      .filter((line) => /\bring-1\b/.test(line) && !/ring-inset|ring-canvas|hover:ring-1|focus[^:]*:ring-1/.test(line));
    expect(badLines, `Use border instead of outer ring-1 in agents/${file}`).toEqual([]);
  }
});
