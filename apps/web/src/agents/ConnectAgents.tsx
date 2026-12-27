import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, LoaderCircle } from "lucide-react";
import { AGENT_CLI_KINDS, t, type AgentInfo, type AgentPairing, type NewAgentPairing } from "@nootion/shared";
import { Button, ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { spacePath, useAgentBoard, useAgentChanges } from "./data";
import { AgentMark, CopyLine, Segments, Switch } from "./parts";
import { Pane, PaneBody, Section, Side } from "./Split";

const onWindows = () => /win/i.test(navigator.platform) && !/darwin/i.test(navigator.platform);

/** Connects the agents of a computer: one command to run there, no key to handle. */
export function ConnectAgentsDialog({ onClose }: { onClose: () => void }) {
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

  return (
    <Modal title={t("agents.connect.title")} onClose={onClose} flush="low">
      <div className="flex min-h-0 flex-1 flex-col max-md:overflow-y-auto md:flex-row" data-connect-agents={status}>
        <Side title={t("agents.connect.title")}>
          <fieldset className="flex min-h-0 flex-1 flex-col" data-connect-spaces disabled={status === "connected"}>
            <legend className="mb-2 px-1 text-xs font-medium text-neutral-500">{t("agents.connect.spaces")}</legend>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {editable.map((w) => (
                <label
                  key={w.id}
                  className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 text-sm hover:bg-neutral-200/50 dark:hover:bg-neutral-800/50"
                >
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 accent-blue-600"
                    checked={reach.spaceIds.includes(w.id)}
                    onChange={(e) => change({ spaceIds: e.target.checked ? [...reach.spaceIds, w.id] : reach.spaceIds.filter((x) => x !== w.id) })}
                  />
                  <span className="truncate">{workspaceName(w)}</span>
                </label>
              ))}
            </div>
            <div className="border-t border-neutral-200 px-2 pt-3 dark:border-neutral-800">
              <Switch label={t("tokens.newSpaces")} checked={reach.newSpaces} onChange={(newSpaces) => change({ newSpaces })} />
            </div>
          </fieldset>
        </Side>
        <Pane onClose={onClose}>
          <PaneBody>
            <ErrorText error={made.error ?? choose.error} />
            {status === "connected" ? (
              <>
                <ul className="grid gap-3 pr-8 sm:grid-cols-2">
                  {live.data?.agents.map((a) => (
                    <li key={a.id} className="flex items-center gap-3 rounded-xl border border-neutral-200 p-3 text-sm dark:border-neutral-800">
                      <AgentMark kind={a.kind} size={40} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{a.name}</span>
                        <span className="block text-emerald-700 dark:text-emerald-300">{t("agents.connect.done")}</span>
                      </span>
                      <CheckCircle2 size={18} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
                    </li>
                  ))}
                </ul>
                {live.data?.agents.some((a) => (AGENT_CLI_KINDS as readonly string[]).includes(a.kind)) && (
                  <Section title={t("agents.connect.auto")}>
                    <CopyLine label={t("agents.connect.auto")} text={windows ? "node $HOME\\.nootion\\runner.mjs" : "node ~/.nootion/runner.mjs"} />
                  </Section>
                )}
              </>
            ) : (
              made.data && (
                <>
                  <ul className="flex flex-wrap gap-x-8 gap-y-4 pr-8 pb-2">
                    {FOUND.map((kind) => (
                      <li key={kind} className="flex flex-col items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
                        <AgentMark kind={kind} size={52} />
                        {t(`agents.kind.${kind}`)}
                      </li>
                    ))}
                  </ul>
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
                  <OtherClient spaceId={spaceId} reach={reach} />
                </>
              )
            )}
          </PaneBody>
        </Pane>
      </div>
    </Modal>
  );
}

/** The tools the command finds on a computer. */
const FOUND = ["codex", "claude-code", "antigravity", "claude-desktop", "cursor"] as const;

/** Any other MCP client, set up by hand with an address and a key of its own. */
function OtherClient({ spaceId, reach }: { spaceId: string; reach: { spaceIds: string[]; newSpaces: boolean } }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: async () => {
      const made = await api<{ token: string; agent: AgentInfo }>(spacePath(spaceId, "/tokens"), {
        method: "POST",
        body: { name: name.trim(), kind: "other", role: "worker" },
      });
      await api(spacePath(spaceId, `/${made.agent.id}/spaces`), { method: "PUT", body: reach });
      return made;
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["agents"] }),
  });
  return (
    <Section title={t("agents.connect.other")}>
      {create.data ? (
        <div className="space-y-3">
          <CopyLine label={t("agents.connect.address")} text={`${location.origin}/mcp`} />
          <CopyLine label={t("agents.connect.key")} text={create.data.token} />
          <p className="text-xs text-neutral-500">{t("agents.connect.key")}</p>
        </div>
      ) : (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate();
          }}
        >
          <input
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("agents.connect.name")}
            aria-label={t("agents.connect.name")}
            className="min-w-0 flex-1 rounded-lg border border-neutral-200 bg-transparent px-3 py-2 text-sm outline-none placeholder:text-neutral-400 focus:border-neutral-400 dark:border-neutral-700"
          />
          <Button type="submit" disabled={!name.trim() || create.isPending}>
            {t("common.create")}
          </Button>
        </form>
      )}
      <ErrorText error={create.error} />
    </Section>
  );
}
