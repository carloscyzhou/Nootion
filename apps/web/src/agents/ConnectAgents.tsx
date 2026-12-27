import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, ChevronRight, LoaderCircle } from "lucide-react";
import { t, type AgentInfo, type AgentPairing, type NewAgentPairing } from "@nootion/shared";
import { Button, CancelButton, ErrorText, Field, Modal } from "../components/ui";
import { api } from "../lib/api";
import { spacePath, useAgentAction, useAgentSpace } from "./data";
import { AgentMark, CopyLine } from "./parts";

const onWindows = () => /win/i.test(navigator.platform) && !/darwin/i.test(navigator.platform);

/** Connects the agents of a computer: one command to run there, no key to handle. */
export function ConnectAgentsDialog({ onClose }: { onClose: () => void }) {
  const { spaceId } = useAgentSpace();
  const qc = useQueryClient();
  const [windows, setWindows] = useState(onWindows);
  // One pairing for as long as the dialog is open, renewed when it expires unused.
  const made = useQuery({
    queryKey: ["agent-pairing", spaceId],
    queryFn: async () => (await api<{ pairing: NewAgentPairing }>(spacePath(spaceId, "/pairings"), { method: "POST", body: {} })).pairing,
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
  useEffect(() => {
    if (status === "expired") void qc.invalidateQueries({ queryKey: ["agent-pairing", spaceId] });
  }, [status, qc, spaceId]);

  return (
    <Modal title={t("agents.connect.title")} onClose={onClose} wide>
      <div className="space-y-4" data-connect-agents={status}>
        <ErrorText error={made.error} />
        {status === "connected" ? (
          <>
            <ul className="space-y-2">
              {live.data?.agents.map((a) => (
                <li key={a.id} className="flex items-center gap-3 text-sm">
                  <AgentMark kind={a.kind} size={28} />
                  <span className="min-w-0 flex-1 truncate font-medium">{a.name}</span>
                  <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 size={16} /> {t("agents.connect.done")}
                  </span>
                </li>
              ))}
            </ul>
            <div>
              <p className="mb-1.5 text-sm text-neutral-600 dark:text-neutral-400">{t("agents.connect.auto")}</p>
              <CopyLine label={t("agents.connect.auto")} text={windows ? "node $HOME\\.nootion\\runner.mjs" : "node ~/.nootion/runner.mjs"} />
            </div>
          </>
        ) : (
          made.data && (
            <>
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-3">
                  <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("agents.connect.paste")}</p>
                  <div className="flex rounded-md bg-neutral-100 p-0.5 text-sm dark:bg-neutral-800" role="group">
                    {[false, true].map((w) => (
                      <button
                        key={String(w)}
                        type="button"
                        aria-pressed={windows === w}
                        onClick={() => setWindows(w)}
                        className={`rounded px-2.5 py-1 ${windows === w ? "bg-white shadow-xs dark:bg-neutral-600" : "text-neutral-500"}`}
                      >
                        {w ? "Windows" : "macOS / Linux"}
                      </button>
                    ))}
                  </div>
                </div>
                <CopyLine label={t("agents.connect.paste")} text={windows ? made.data.windowsCommand : made.data.command} />
              </div>
              <p className="flex items-center gap-2 text-sm text-neutral-500">
                <LoaderCircle size={15} className="animate-spin" /> {t("agents.connect.waiting")}
              </p>
            </>
          )
        )}
        {status !== "connected" && <OtherClient />}
        <div className="flex justify-end">
          <CancelButton onClose={onClose} label={t("common.close")} />
        </div>
      </div>
    </Modal>
  );
}

/** Any other MCP client, set up by hand with an address and a key of its own. */
function OtherClient() {
  const { spaceId } = useAgentSpace();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const create = useAgentAction<{ token: string; agent: AgentInfo }>(spaceId);
  return (
    <div className="border-t border-neutral-200 pt-3 dark:border-neutral-800">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1 text-sm text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"
      >
        <ChevronRight size={14} className={`transition-transform ${open ? "rotate-90" : ""}`} /> {t("agents.connect.other")}
      </button>
      {open &&
        (create.data ? (
          <div className="mt-3 space-y-3 text-sm">
            <div>
              <div className="mb-1 font-medium">{t("agents.connect.address")}</div>
              <CopyLine label={t("agents.connect.address")} text={`${location.origin}/mcp`} />
            </div>
            <div>
              <div className="mb-1 font-medium">{t("agents.connect.key")}</div>
              <CopyLine label={t("agents.connect.key")} text={create.data.token} />
            </div>
          </div>
        ) : (
          <form
            className="mt-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim()) create.mutate({ path: "/tokens", body: { name: name.trim(), kind: "other", role: "worker" } });
            }}
          >
            <Field
              label={t("agents.connect.name")}
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              action={
                <Button type="submit" disabled={!name.trim() || create.isPending}>
                  {t("common.create")}
                </Button>
              }
            />
            <ErrorText error={create.error} />
          </form>
        ))}
    </div>
  );
}
