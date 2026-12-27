import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Folder, Layers, LoaderCircle, MessageSquareText, SquareTerminal, type LucideIcon } from "lucide-react";
import { AGENT_CLI_KINDS, AGENT_KINDS, t, type AgentInfo, type AgentPairing, type NewAgentPairing } from "@nootion/shared";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { useWorkspaces } from "../lib/queries";
import { SpaceChoices } from "./AgentsDialog";
import { agentsOf, spacePath, useAgentBoard, useAgentChanges } from "./data";
import { AgentMark, CopyLine, Picker, Segments, Switch } from "./parts";
import { Pane, PaneBody, Section, Side } from "./Split";

const onWindows = () => /win/i.test(navigator.platform) && !/darwin/i.test(navigator.platform);

/** The command lines of a computer, there for every project, or a conversation of any app, which joins one. */
export type ConnectWay = "terminal" | "chat";

/** Connects agents, with no key to handle: a command to run on a computer, or words to send to a conversation. */
export function ConnectAgentsDialog({ first, projectId, onClose }: { first: ConnectWay; projectId: string | null; onClose: () => void }) {
  const [way, setWay] = useState(first);
  const board = useAgentBoard();
  const workspaces = useWorkspaces();
  const editable = (workspaces.data ?? []).filter((w) => w.role === "owner" || w.role === "editor");
  // The pairing belongs to one space, whichever; the agents get those checked.
  const [spaceId] = useState(() => board.find((s) => s.canEdit)!.spaceId);
  const [reach, setReach] = useState(() => ({ spaceIds: editable.map((w) => w.id), newSpaces: true }));
  const choose = useAgentChanges();
  const qc = useQueryClient();
  const [windows, setWindows] = useState(onWindows);
  // One pairing for as long as the dialog is open, renewed when it expires unused.
  const made = useQuery({
    queryKey: ["agent-pairing", spaceId],
    queryFn: async () => (await api<{ pairing: NewAgentPairing }>(spacePath(spaceId, "/pairings"), { method: "POST", body: reach })).pairing,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const id = made.data?.id;
  const live = useQuery({
    queryKey: ["agents", spaceId, "pairing", id],
    queryFn: async () => (await api<{ pairing: AgentPairing }>(spacePath(spaceId, `/pairings/${id}`))).pairing,
    enabled: !!id,
    gcTime: 0,
    refetchInterval: (query) => (query.state.data?.status === "connected" ? false : 3000),
  });
  const status = live.data?.status ?? "waiting";
  const change = (part: Partial<typeof reach>) => {
    const next = { ...reach, ...part };
    // The last space stays: there is nothing to connect to without one.
    if (!next.spaceIds.length) return;
    setReach(next);
    if (id) choose.mutate([{ spaceId, path: `/pairings/${id}`, method: "PUT", body: next }]);
  };
  useEffect(() => {
    if (status === "expired") void qc.invalidateQueries({ queryKey: ["agent-pairing", spaceId] });
  }, [status, qc, spaceId]);

  const agents = agentsOf(board);
  // Those that came while the dialog was open.
  const [before] = useState(() => new Set(agents.map((a) => a.id)));
  const joined = agents.filter((a) => a.agent.scope === "conversation" && !before.has(a.id)).map((a) => a.agent);

  return (
    <Modal title={t("agents.connect.title")} onClose={onClose} flush="low">
      <div className="flex min-h-0 flex-1 flex-col max-md:overflow-y-auto md:flex-row" data-connect-agents={status}>
        <Side title={t("agents.connect.title")}>
          <div className="space-y-1" role="radiogroup" aria-label={t("agents.connect.title")}>
            <Way icon={SquareTerminal} way="terminal" chosen={way === "terminal"} onChoose={setWay} />
            <Way icon={MessageSquareText} way="chat" chosen={way === "chat"} onChoose={setWay} />
          </div>
        </Side>
        <Pane onClose={onClose}>
          <PaneBody>
            <div className="flex flex-wrap gap-x-7 gap-y-4 pr-8">
              {(way === "terminal" ? AGENT_CLI_KINDS : AGENT_KINDS.filter((k) => k !== "other")).map((kind) => (
                <span key={kind} className="flex flex-col items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
                  <AgentMark kind={kind} size={44} />
                  {t(`agents.kind.${kind}`)}
                </span>
              ))}
            </div>
            {way === "chat" ? (
              <>
                <JoinByChat projectId={projectId} />
                <Joined agents={joined} />
              </>
            ) : (
              <>
                <Section title={t("agents.connect.spaces")}>
                  <div data-connect-spaces>
                    <SpaceChoices spaces={editable} value={reach.spaceIds} onChange={status === "connected" ? undefined : (spaceIds) => change({ spaceIds })} />
                    <div className="mt-3">
                      <Switch
                        label={t("tokens.newSpaces")}
                        checked={reach.newSpaces}
                        disabled={status === "connected"}
                        onChange={(newSpaces) => change({ newSpaces })}
                      />
                    </div>
                  </div>
                </Section>
                {status === "connected" ? (
                  <Joined agents={live.data?.agents ?? []} />
                ) : (
                  made.data && (
                    <Section
                      title={t("agents.connect.paste")}
                      aside={
                        <Segments
                          label={t("agents.connect.paste")}
                          options={[
                            { value: "unix", label: "macOS / Linux" },
                            { value: "windows", label: "Windows" },
                          ]}
                          value={windows ? "windows" : "unix"}
                          onChange={(v) => setWindows(v === "windows")}
                        />
                      }
                    >
                      <CopyLine label={t("agents.connect.paste")} text={windows ? made.data.windowsCommand : made.data.command} />
                      <p className="mt-3 flex items-center gap-2 text-sm text-neutral-500">
                        <LoaderCircle size={15} className="animate-spin" /> {t("agents.connect.waiting")}
                      </p>
                    </Section>
                  )
                )}
                <ErrorText error={made.error ?? choose.error} />
              </>
            )}
          </PaneBody>
        </Pane>
      </div>
    </Modal>
  );
}

function Way({ icon: Icon, way, chosen, onChoose }: { icon: LucideIcon; way: ConnectWay; chosen: boolean; onChoose: (way: ConnectWay) => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={chosen}
      onClick={() => onChoose(way)}
      data-connect-way={way}
      className={`flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
        chosen ? "bg-white shadow-xs dark:bg-neutral-800" : "hover:bg-neutral-200/50 dark:hover:bg-neutral-800/50"
      }`}
    >
      <Icon size={18} className={`mt-0.5 shrink-0 ${chosen ? "text-blue-600 dark:text-blue-400" : "text-neutral-500"}`} />
      <span className="min-w-0">
        <span className="block text-sm font-medium">{t(`agents.connect.${way}`)}</span>
        <span className="mt-0.5 block text-xs leading-relaxed text-neutral-500">{t(`agents.connect.${way}.hint`)}</span>
      </span>
    </button>
  );
}

/** The server to add to an app, and what to tell a conversation for it to join where it is wanted. */
function JoinByChat({ projectId }: { projectId: string | null }) {
  const board = useAgentBoard();
  const places = [
    ...board.flatMap((s) =>
      s.projects.map((p) => ({
        value: p.id,
        label: p.name,
        icon: <Folder size={15} />,
        hint: board.length > 1 ? s.name : undefined,
        place: "inProject" as const,
      })),
    ),
    ...board
      .filter((s) => s.canEdit)
      .map((s) => ({ value: s.spaceId, label: s.name, icon: <Layers size={15} />, hint: t("agents.space"), place: "inSpace" as const })),
  ];
  const [chosen, setChosen] = useState(projectId);
  const [role, setRole] = useState<"lead" | "worker" | null>(null);
  const to = places.find((p) => p.value === chosen) ?? places[0];
  if (!to) return null;
  // The first one leads, those after it work for it, unless told otherwise.
  const led = board.some((s) =>
    s.agents.some((a) => a.scope === "conversation" && a.role === "lead" && a.status !== "offline" && (a.projectId ?? s.spaceId) === to.value),
  );
  const as = role ?? (led ? "worker" : "lead");
  return (
    <>
      <Section title={t("agents.connect.server")}>
        <CopyLine label={t("agents.connect.server")} text={`${location.origin}/mcp`} />
      </Section>
      <Section title={t("agents.connect.send")}>
        <div className="mb-2.5 flex flex-wrap items-center gap-2">
          <Picker pill className="max-w-full" label={t("agents.connect.place")} options={places} value={to.value} onChange={([id]) => setChosen(id!)} />
          <Segments
            label={t("agents.team.title")}
            options={[
              { value: "lead", label: t("agents.role.lead") },
              { value: "worker", label: t("agents.role.worker") },
            ]}
            value={as}
            onChange={setRole}
          />
        </div>
        <CopyLine
          prose
          label={t("agents.connect.send")}
          text={t(`agents.connect.send.${as}`, { place: t(`agents.connect.${to.place}`, { name: to.label }) })}
        />
      </Section>
    </>
  );
}

const Joined = ({ agents }: { agents: Pick<AgentInfo, "id" | "kind" | "name">[] }) =>
  agents.length > 0 && (
    <ul className="grid gap-3 sm:grid-cols-2">
      {agents.map((a) => (
        <li key={a.id} className="flex min-w-0 items-center gap-3 rounded-xl border border-neutral-200 p-3 text-sm dark:border-neutral-800">
          <AgentMark kind={a.kind} size={40} />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{a.name}</span>
            <span className="block text-emerald-700 dark:text-emerald-300">{t("agents.connect.done")}</span>
          </span>
          <CheckCircle2 size={18} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
        </li>
      ))}
    </ul>
  );
