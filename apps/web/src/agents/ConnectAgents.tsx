import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CheckCircle2, Folder, Layers, LoaderCircle, MessageSquareText, SquareTerminal, UserPlus, type LucideIcon } from "lucide-react";
import {
  AGENT_CLI_KINDS,
  AGENT_KINDS,
  t,
  type AgentCliKind,
  type AgentInfo,
  type AgentPairing,
  type NewAgentPairing,
  type RunnerAccountInfo,
} from "@nootion/shared";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { useWorkspaces } from "../lib/queries";
import { SpaceChoices } from "./AgentView";
import { agentsOf, spacePath, useAgentBoard, useAgentChanges } from "./data";
import { AgentMark, CopyLine, inputClass, kindName, Picker, Segments, Switch } from "./parts";
import { detectWindows, pairingCodeFromCommand, RunnerGuide } from "./RunnerGuide";
import { Pane, PaneBody, Section, Side } from "./Split";

/** The command lines of a computer, managed runner accounts, or a conversation of any app. */
export type ConnectWay = "terminal" | "accounts" | "chat";

/** Connects agents, with no key to handle: a command to run on a computer, or words to send to a conversation. */
export function ConnectAgentsDialog({ first, projectId, onClose }: { first: ConnectWay; projectId: string | null; onClose: () => void }) {
  const [way, setWay] = useState(first);
  const board = useAgentBoard();
  const workspaces = useWorkspaces();
  const editable = (workspaces.data ?? []).filter((w) => w.role === "owner" || w.role === "editor");
  // The pairing belongs to one space, whichever; the agents get those checked.
  const [spaceId] = useState(() => board.find((s) => s.canEdit)!.spaceId);
  const [reach, setReach] = useState(() => ({
    spaceIds: editable.map((w) => w.id),
    newSpaces: true,
    machine: "",
    kinds: [...AGENT_CLI_KINDS] as AgentCliKind[],
  }));
  const choose = useAgentChanges();
  const qc = useQueryClient();
  const [windows, setWindows] = useState(detectWindows);
  const [backgroundService, setBackgroundService] = useState(true);
  const runnerAccounts = useQuery({
    queryKey: ["runner-accounts", spaceId],
    queryFn: () => api<{ accounts: RunnerAccountInfo[] }>(spacePath(spaceId, "/runner-accounts")),
    enabled: way === "accounts",
  });
  // Separate pairings for terminal (single-use) vs accounts guide (multi-use within 15 min),
  // so running `curl | sh` never consumes the code shown in the accounts tab.
  const pairingScope = way === "accounts" ? "accounts" : "terminal";
  const made = useQuery({
    queryKey: ["agent-pairing", spaceId, pairingScope],
    queryFn: async () =>
      (
        await api<{ pairing: NewAgentPairing }>(spacePath(spaceId, "/pairings"), {
          method: "POST",
          body: pairingScope === "accounts" ? { ...reach, multiUse: true } : reach,
        })
      ).pairing,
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
    enabled: !!id && !made.isFetching,
    gcTime: 0,
    refetchInterval: (query) => (query.state.data?.status === "connected" ? false : 3000),
  });
  const status = live.data?.status ?? "waiting";
  const change = (part: Partial<typeof reach>) => {
    const next = { ...reach, ...part };
    // The last one stays: there is nothing to connect without a space, or a command line.
    if (!next.spaceIds.length || !next.kinds.length) return;
    setReach(next);
    if (id) choose.mutate([{ spaceId, path: `/pairings/${id}`, method: "PUT", body: next }]);
  };
  useEffect(() => {
    if (status === "expired" || live.isError || (way === "accounts" && status === "connected")) {
      void qc.invalidateQueries({ queryKey: ["agent-pairing", spaceId, pairingScope] });
    }
  }, [status, live.isError, way, qc, spaceId, pairingScope]);
  const accountsPairingCode =
    made.isFetching || status === "expired" || live.isError || status === "connected"
      ? null
      : pairingCodeFromCommand(made.data?.command);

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
            <Way icon={UserPlus} way="accounts" chosen={way === "accounts"} onChoose={setWay} />
            <Way icon={MessageSquareText} way="chat" chosen={way === "chat"} onChoose={setWay} />
          </div>
        </Side>
        <Pane onClose={onClose}>
          <PaneBody>
            {way === "terminal" ? (
              <Clis value={reach.kinds} onChange={status === "connected" ? undefined : (kinds) => change({ kinds })} />
            ) : way === "accounts" ? null : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(5.5rem,1fr))] gap-x-2 gap-y-4 pr-8">
                {AGENT_KINDS.map((kind) => (
                  <span key={kind} className="flex flex-col items-center gap-2 text-center text-[13px] text-dim">
                    <AgentMark kind={kind} size={48} />
                    {kind === "other" ? t("agents.connect.any") : kindName(kind)}
                  </span>
                ))}
              </div>
            )}
            {way === "chat" ? (
              <>
                <JoinByChat projectId={projectId} />
                <Joined agents={joined} />
              </>
            ) : way === "accounts" ? (
              <RunnerGuide
                accounts={runnerAccounts.data?.accounts ?? []}
                pairingCode={accountsPairingCode}
                pairingLoading={made.isFetching}
                onRefreshPairing={() => void qc.invalidateQueries({ queryKey: ["agent-pairing", spaceId, "accounts"] })}
                windows={windows}
                onWindowsChange={setWindows}
              />
            ) : (
              <>
                {status !== "connected" && (
                  <Section title={t("agents.connect.name")}>
                    <input
                      defaultValue={reach.machine}
                      maxLength={40}
                      placeholder={t("agents.connect.name.auto")}
                      aria-label={t("agents.connect.name")}
                      onBlur={(e) => e.target.value.trim() !== reach.machine && change({ machine: e.target.value.trim() })}
                      onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && e.currentTarget.blur()}
                      className={inputClass}
                      data-connect-name
                    />
                  </Section>
                )}
                <Section title={t("agents.connect.spaces")}>
                  <div data-connect-spaces>
                    <SpaceChoices spaces={editable} value={reach.spaceIds} onChange={status === "connected" ? undefined : (spaceIds) => change({ spaceIds })} />
                    <div className="mt-3 space-y-2">
                      <Switch
                        label={t("tokens.newSpaces")}
                        checked={reach.newSpaces}
                        disabled={status === "connected"}
                        onChange={(newSpaces) => change({ newSpaces })}
                      />
                      {!windows && (
                        <Switch
                          label={t("agents.connect.backgroundService")}
                          checked={backgroundService}
                          disabled={status === "connected"}
                          onChange={setBackgroundService}
                        />
                      )}
                    </div>
                  </div>
                </Section>
                {status === "connected" ? (
                  <Joined agents={live.data?.agents ?? []} />
                ) : (
                  made.data && !made.isFetching && (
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
                      <CopyLine
                        label={t("agents.connect.paste")}
                        text={
                          windows
                            ? made.data.windowsCommand
                            : backgroundService
                              ? made.data.command
                              : made.data.command.replace(/\|\s*sh$/, "| sh -s -- --no-service")
                        }
                      />
                      <p className="mt-3 flex items-center gap-2 text-[15px] text-dim">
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
      className={`flex w-full items-start gap-3 rounded-2xl px-4 py-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent ${
        chosen ? "bg-card" : "hover:bg-fill"
      }`}
    >
      <Icon size={20} className={`mt-0.5 shrink-0 ${chosen ? "text-link" : "text-dim"}`} />
      <span className="min-w-0">
        <span className="block text-[16px] font-semibold">{t(`agents.connect.${way}`)}</span>
        <span className="mt-0.5 block text-[14px] leading-snug text-dim">{t(`agents.connect.${way}.hint`)}</span>
      </span>
    </button>
  );
}

/** Which command lines of the computer to connect: those chosen that are found there. */
function Clis({ value, onChange }: { value: AgentCliKind[]; onChange?: (kinds: AgentCliKind[]) => void }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(11rem,45%),1fr))] gap-2.5 md:pr-8">
      {AGENT_CLI_KINDS.map((kind) => {
        const on = value.includes(kind);
        return (
          <button
            key={kind}
            type="button"
            role="checkbox"
            aria-checked={on}
            disabled={!onChange}
            onClick={() => onChange?.(on ? value.filter((k) => k !== kind) : [...value, kind])}
            data-connect-cli={kind}
            className={`flex items-center gap-2.5 rounded-2xl py-2 pr-3 pl-3 text-[15px] outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              on ? "bg-accent/10 font-medium ring-2 ring-accent" : "bg-fill text-dim enabled:hover:bg-ink/10"
            }`}
          >
            <span className={`flex shrink-0 ${on ? "" : "opacity-50 grayscale"}`}>
              <AgentMark kind={kind} size={28} />
            </span>
            <span className="min-w-0 truncate">{kindName(kind)}</span>
            {on && <Check size={15} className="ml-auto shrink-0 text-link" />}
          </button>
        );
      })}
    </div>
  );
}

/** The server to add to an app, and what to tell a conversation for it to join where it is wanted. */
function JoinByChat({ projectId }: { projectId: string | null }) {
  const board = useAgentBoard();
  const editable = board.filter((s) => s.canEdit);
  // Where agents already work, rather than a space without any.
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
    // To look after one of them only.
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
  return (
    <>
      <Section title={t("agents.connect.server")}>
        <CopyLine label={t("agents.connect.server")} text={`${location.origin}/mcp`} />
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
        <li key={a.id} className="flex min-w-0 items-center gap-3 rounded-2xl bg-fill p-3.5 text-[15px]">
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
