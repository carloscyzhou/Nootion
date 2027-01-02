import { useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, ChevronRight, Folder, KeyRound, Layers } from "lucide-react";
import { AGENT_KINDS, t, type AgentInfo } from "@nootion/shared";
import { Modal } from "../components/ui";
import { Button } from "../ui/button";
import { agentsOf, useAgentBoard } from "./data";
import { AgentMark, CopyLine, kindName, Picker } from "./parts";
import { Pane, PaneBody, Section } from "./Split";

/** External MCP conversation connection (CLI accounts are managed exclusively under Personal Runners). */
export type ConnectWay = "chat";

/** One-line MCP entry: the header is a single toggle; address, key and join text open only when asked. */
export function McpAccessRow({ projectId }: { projectId: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-mcp-access>
      <button
        type="button"
        className="flex h-12 w-full min-w-0 items-center gap-2 px-4 text-left text-sm text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        data-mcp-toggle
      >
        <ChevronRight size={16} className={`shrink-0 text-dim transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />
        <span className="min-w-0 flex-1 truncate">{t("agents.quota.mcp")}</span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-line px-4 py-3">
          <JoinByChat projectId={projectId} />
        </div>
      )}
    </div>
  );
}

/** Connects an external conversation via MCP (legacy standalone "from CLI" entry removed in favor of Runner management). */
export function ConnectAgentsDialog({ projectId, onClose }: { first?: ConnectWay; projectId: string | null; onClose: () => void }) {
  const board = useAgentBoard();
  const agents = agentsOf(board);
  const [before] = useState(() => new Set(agents.map((a) => a.id)));
  const joined = agents.filter((a) => a.agent.scope === "conversation" && !before.has(a.id)).map((a) => a.agent);

  return (
    <Modal title={t("agents.connect.title")} onClose={onClose} flush="low">
      <div className="flex min-h-0 flex-1 flex-col" data-connect-agents="chat">
        <Pane onClose={onClose}>
          <PaneBody>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(5.5rem,1fr))] gap-x-2 gap-y-4 pr-8">
              {AGENT_KINDS.map((kind) => (
                <span key={kind} className="flex flex-col items-center gap-2 text-center text-xs text-dim">
                  <AgentMark kind={kind} size={48} />
                  {kind === "other" ? t("agents.connect.any") : kindName(kind)}
                </span>
              ))}
            </div>
            <JoinByChat projectId={projectId} />
            <Joined agents={joined} />
          </PaneBody>
        </Pane>
      </div>
    </Modal>
  );
}

/** The MCP address, the auth key, and what to tell a conversation for it to join where it is wanted. */
function JoinByChat({ projectId }: { projectId: string | null }) {
  const board = useAgentBoard();
  const editable = board.filter((s) => s.canEdit);
  const usual = editable.find((s) => s.agents.length) ?? editable[0];
  const places = [
    ...editable.map((s) => ({
      value: s.spaceId,
      label: s.name,
      icon: <Layers size={15} />,
      hint: undefined,
      group: t("agents.space"),
      place: "inSpace" as const,
    })),
    ...board.flatMap((s) =>
      s.projects.map((p) => ({
        value: p.id,
        label: p.name,
        icon: <Folder size={15} />,
        hint: board.length > 1 ? s.name : undefined,
        group: t("agents.projects"),
        place: "inProject" as const,
      })),
    ),
  ];
  const [chosen, setChosen] = useState(projectId ?? usual?.spaceId);
  const to = places.find((p) => p.value === chosen) ?? places[0];
  if (!to) return null;
  const mcpUrl = `${location.origin}/mcp`;
  return (
    <>
      <Section title={t("agents.connect.server")}>
        <CopyLine label={t("agents.connect.server")} text={mcpUrl} />
      </Section>
      <Section
        title={t("agents.quota.mcpKey")}
        aside={
          <Button asChild size="sm" variant="plain" className="shrink-0">
            <Link to="/account#api" data-manage-keys aria-label={t("agents.quota.manageKeys")} title={t("agents.quota.manageKeys")}>
              <KeyRound size={16} />
              <span className="whitespace-nowrap">{t("agents.quota.manageKeys")}</span>
            </Link>
          </Button>
        }
      >
        <CopyLine label={t("agents.quota.mcpKey")} text={`Authorization: Bearer`} />
      </Section>
      <Section title={t("agents.connect.send")}>
        <div className="mb-3 flex empty:hidden">
          {places.length > 1 && (
            <Picker pill className="max-w-full" label={t("agents.connect.place")} options={places} value={to.value} onChange={([id]) => setChosen(id!)} />
          )}
        </div>
        <CopyLine prose label={t("agents.connect.send")} text={t("agents.connect.send.text", { place: t(`agents.connect.${to.place}`, { name: to.label }) })} />
      </Section>
    </>
  );
}

const Joined = ({ agents }: { agents: Pick<AgentInfo, "id" | "kind" | "name">[] }) =>
  agents.length > 0 && (
    <ul className="grid gap-3 sm:grid-cols-2">
      {agents.map((a) => (
        <li key={a.id} className="flex min-w-0 items-center gap-3 rounded-2xl bg-fill p-3.5 text-sm">
          <AgentMark kind={a.kind} size={40} />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{a.name}</span>
            <span className="block text-good">{t("agents.connect.done")}</span>
          </span>
          <CheckCircle2 size={18} className="shrink-0 text-good" />
        </li>
      ))}
    </ul>
  );
