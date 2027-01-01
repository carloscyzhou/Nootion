import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Archive, Brain, Check, CircleAlert, Download, ExternalLink, FileArchive, FolderTree, Loader2, MoreHorizontal, Upload, X } from "lucide-react";
import {
  buildExternalChatPrompt,
  t,
  type AgentChatInfo,
  type AgentInfo,
  type AgentProject,
  type ChatBackupMissingFile,
  type ChatImportResult,
} from "@nootion/shared";
import { ErrorText, Modal } from "../components/ui";
import { Popover } from "../database/Popover";
import { copyText } from "../lib/browser";
import { formatSize } from "../lib/size";
import { spacePath } from "./data";
import { buildAgentsPath } from "./pane";
import { Button, IconButton, Picker } from "./parts";

/** Builds the credential-free external MCP continuation prompt for any readable conversation. */
export function buildChatExternalPromptForUi({
  chat,
  spaceName,
  projectName,
  origin,
}: {
  chat: Pick<AgentChatInfo, "id" | "spaceId" | "projectId" | "title" | "readOnly">;
  spaceName?: string | null;
  projectName?: string | null;
  origin?: string;
}): string {
  const baseOrigin = (origin ?? (typeof location !== "undefined" ? location.origin : "")).replace(/\/+$/, "");
  const path = buildAgentsPath({
    space: chat.spaceId,
    project: chat.projectId,
    task: "chat",
    chat: chat.id,
  });
  return buildExternalChatPrompt({
    chatId: chat.id,
    spaceId: chat.spaceId,
    spaceName,
    projectId: chat.projectId,
    projectName,
    title: chat.title,
    chatUrl: baseOrigin ? `${baseOrigin}${path}` : path,
    mcpUrl: baseOrigin ? `${baseOrigin}/mcp` : null,
    readOnly: chat.readOnly,
  });
}

/** One-click button in every conversation header to copy an external MCP continuation prompt (no credentials). */
export function CopyExternalChatButton({
  chat,
  spaceName,
  projectName,
}: {
  chat: Pick<AgentChatInfo, "id" | "spaceId" | "projectId" | "title" | "readOnly">;
  spaceName?: string | null;
  projectName?: string | null;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const label = copied ? t("common.copied") : t("agents.chat.copyExternal");
  return (
    <IconButton
      label={label}
      onClick={() => {
        const prompt = buildChatExternalPromptForUi({ chat, spaceName, projectName });
        void copyText(prompt).then((ok) => {
          if (ok) setCopied(true);
        });
      }}
      className={`size-8 rounded-lg ${copied ? "text-good" : ""}`}
      data-chat-copy-external={copied ? "copied" : ""}
    >
      {copied ? <Check size={16} aria-hidden /> : <ExternalLink size={16} aria-hidden />}
    </IconButton>
  );
}

export interface ChatExportFeedback {
  kind: "ok" | "warn" | "error";
  message: string;
}

function parseDownloadFilename(disposition: string | null, fallback: string): string {
  if (!disposition) return fallback;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      // Fallback below.
    }
  }
  const plain = /filename="([^"]+)"/i.exec(disposition);
  return plain?.[1]?.trim() || fallback;
}

/** Triggers authenticated ZIP download of a conversation and its backed-up files. */
export async function downloadChatExport(spaceId: string, chatId: string, fallbackName: string): Promise<ChatExportFeedback> {
  const res = await fetch(`/api${spacePath(spaceId, `/chats/${encodeURIComponent(chatId)}/export`)}`, {
    method: "GET",
    credentials: "same-origin",
  });
  if (!res.ok) {
    let message = t("common.errorStatus", { status: res.status });
    try {
      const json = (await res.json()) as { message?: string };
      if (json.message) message = json.message;
    } catch {
      // Non-JSON response.
    }
    throw new Error(message);
  }
  const missingCount = Number.parseInt(res.headers.get("x-chat-export-missing") ?? "0", 10) || 0;
  const filesCount = Number.parseInt(res.headers.get("x-chat-export-files") ?? "0", 10) || 0;
  const filename = parseDownloadFilename(res.headers.get("content-disposition"), `${fallbackName || "chat"}.zip`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  if (missingCount > 0) {
    return { kind: "warn", message: t("agents.chat.export.doneWithMissing", { files: filesCount, missing: missingCount }) };
  }
  return { kind: "ok", message: t("agents.chat.export.done", { files: filesCount }) };
}

/** Compact overflow menu in the conversation header: the conversation's less-used tools, out of the header row. */
export function ChatMoreMenu({
  spaceId,
  chat,
  mayEdit,
  onArchive,
  onOpenImport,
  onExportFeedback,
  onOpenFiles,
  filesOpen,
  onOpenMemory,
  memoryOpen,
  spaceName,
  projectName,
}: {
  spaceId: string;
  chat: AgentChatInfo | null;
  mayEdit: boolean;
  onArchive?: () => void;
  onOpenImport: () => void;
  onExportFeedback: (fb: ChatExportFeedback) => void;
  /** Opens the workspace files panel (a toggle: shows as on while it is open). */
  onOpenFiles?: () => void;
  filesOpen?: boolean;
  /** Opens the memory panel (a toggle: shows as on while it is open). */
  onOpenMemory?: () => void;
  memoryOpen?: boolean;
  spaceName?: string | null;
  projectName?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [copied, setCopied] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (!chat && !mayEdit) return null;

  const handleExport = async () => {
    if (!chat || exporting) return;
    setExporting(true);
    setOpen(false);
    try {
      const fb = await downloadChatExport(spaceId, chat.id, chat.title || "chat");
      onExportFeedback(fb);
    } catch (err) {
      onExportFeedback({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setExporting(false);
    }
  };

  const handleCopyExternal = () => {
    if (!chat) return;
    const prompt = buildChatExternalPromptForUi({ chat, spaceName, projectName });
    void copyText(prompt).then((ok) => {
      if (ok) setCopied(true);
    });
  };

  return (
    <>
      <IconButton
        ref={trigger}
        label={t("agents.chat.moreActions")}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={exporting}
        onClick={() => setOpen((v) => !v)}
        className="size-8 rounded-lg"
        data-chat-more=""
      >
        {exporting ? <Loader2 size={16} className="animate-spin motion-reduce:animate-none" aria-hidden /> : <MoreHorizontal size={16} aria-hidden />}
      </IconButton>
      {open && (
        <Popover anchor={trigger.current} onClose={() => setOpen(false)} width={224}>
          <div role="menu" className="space-y-0.5 p-1 text-sm" data-chat-more-menu="">
            {chat && (
              <button
                type="button"
                role="menuitem"
                onClick={() => void handleExport()}
                className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-ink transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                data-chat-export=""
              >
                <Download size={15} className="shrink-0 text-dim" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{t("agents.chat.export")}</span>
              </button>
            )}
            {mayEdit && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onOpenImport();
                }}
                className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-ink transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                data-chat-import=""
              >
                <Upload size={15} className="shrink-0 text-dim" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{t("agents.chat.import")}</span>
              </button>
            )}
            {chat && (
              <button
                type="button"
                role="menuitem"
                onClick={handleCopyExternal}
                className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-ink transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                data-chat-copy-external-menu={copied ? "copied" : ""}
              >
                {copied ? <Check size={15} className="shrink-0 text-good" aria-hidden /> : <ExternalLink size={15} className="shrink-0 text-dim" aria-hidden />}
                <span className="min-w-0 flex-1 truncate">{copied ? t("common.copied") : t("agents.chat.copyExternal")}</span>
              </button>
            )}
            {chat && onOpenFiles && (
              <button
                type="button"
                role="menuitem"
                aria-pressed={filesOpen}
                onClick={() => {
                  setOpen(false);
                  onOpenFiles();
                }}
                className={`flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent ${filesOpen ? "font-medium text-ink" : "text-ink"}`}
                data-chat-files-menu=""
              >
                <FolderTree size={15} className={`shrink-0 ${filesOpen ? "text-accent" : "text-dim"}`} aria-hidden />
                <span className="min-w-0 flex-1 truncate">{t("agents.files.workspace")}</span>
              </button>
            )}
            {onOpenMemory && (
              <button
                type="button"
                role="menuitem"
                aria-pressed={memoryOpen}
                onClick={() => {
                  setOpen(false);
                  onOpenMemory();
                }}
                className={`flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent ${memoryOpen ? "font-medium text-ink" : "text-ink"}`}
                data-chat-memory-menu=""
              >
                <Brain size={15} className={`shrink-0 ${memoryOpen ? "text-accent" : "text-dim"}`} aria-hidden />
                <span className="min-w-0 flex-1 truncate">{t("agents.memory")}</span>
              </button>
            )}
            {chat && mayEdit && !chat.archived && onArchive && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onArchive();
                }}
                className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-ink transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                data-chat-archive-menu=""
              >
                <Archive size={15} className="shrink-0 text-dim" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{t("agents.chat.archive")}</span>
              </button>
            )}
          </div>
        </Popover>
      )}
    </>
  );
}

/** Floating status notice for export completion / missing-file warning without shifting conversation layout. */
export function ChatExportNotice({ feedback, onDismiss }: { feedback: ChatExportFeedback | null; onDismiss: () => void }) {
  if (!feedback) return null;
  const tone =
    feedback.kind === "error"
      ? "border-bad/30 text-bad"
      : feedback.kind === "warn"
        ? "border-warn/30 text-warn"
        : "border-good/30 text-good";
  return (
    <div
      role={feedback.kind === "error" ? "alert" : "status"}
      className={`absolute top-2 right-3 left-3 z-20 mx-auto flex h-9 max-w-xl items-center gap-2 rounded-xl border bg-card px-3 text-xs ${tone}`}
      data-chat-export-notice={feedback.kind}
    >
      {feedback.kind === "ok" ? (
        <Check size={14} className="shrink-0" aria-hidden />
      ) : (
        <CircleAlert size={14} className="shrink-0" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate font-medium text-ink" title={feedback.message}>
        {feedback.message}
      </span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t("common.close")}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
      >
        <X size={13} aria-hidden />
      </button>
    </div>
  );
}

function missingReasonLabel(reason: ChatBackupMissingFile["reason"]): string {
  switch (reason) {
    case "workspace_unavailable":
      return t("agents.chat.missing.workspaceUnavailable");
    case "blob_missing":
      return t("agents.chat.missing.blobMissing");
    case "forbidden":
      return t("agents.chat.missing.forbidden");
    case "restricted_path":
      return t("agents.chat.missing.restrictedPath");
    case "too_large":
      return t("agents.chat.missing.tooLarge");
    default:
      return t("agents.chat.missing.notFound");
  }
}

/** Modal to import a versioned conversation backup ZIP as a brand-new conversation (never overwrites existing history). */
export function ChatImportDialog({
  spaceId,
  defaultProjectId,
  projects,
  agents,
  onClose,
  onImported,
}: {
  spaceId: string;
  defaultProjectId: string | null;
  projects: AgentProject[];
  agents: AgentInfo[];
  onClose: () => void;
  onImported: (chat: AgentChatInfo) => void;
}) {
  const qc = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [projectId, setProjectId] = useState<string>(defaultProjectId ?? "");
  const [agentId, setAgentId] = useState<string>(agents[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ChatImportResult | null>(null);

  const activeProjects = projects.filter((p) => !p.archivedAt);
  const projectOptions = [
    { value: "", label: t("agents.chat.import.noProject") },
    ...activeProjects.map((p) => ({ value: p.id, label: p.name })),
  ];
  const agentOptions = [
    { value: "", label: t("agents.model.default") },
    ...agents.map((a) => ({ value: a.id, label: a.name })),
  ];

  const handleImport = async () => {
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      if (projectId) form.append("projectId", projectId);
      if (agentId) form.append("agentId", agentId);
      form.append("file", file, file.name);
      const res = await fetch(`/api${spacePath(spaceId, "/chats/import")}`, {
        method: "POST",
        credentials: "same-origin",
        body: form,
      });
      const json = (await res.json().catch(() => null)) as (ChatImportResult & { message?: string }) | null;
      if (!res.ok || !json?.chat) {
        throw new Error(json?.message || t("common.errorStatus", { status: res.status }));
      }
      setResult(json);
      void qc.invalidateQueries({ queryKey: ["agents", spaceId, "chats"] });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={t("agents.chat.import.title")} onClose={onClose}>
      <div className="flex min-h-0 flex-1 flex-col gap-4" data-chat-import-dialog="">
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-1">
          {result ? (
            <div className="space-y-3" data-chat-import-result="">
              <div className="flex items-center gap-2 rounded-xl border border-good/30 bg-card px-3.5 py-2.5 text-sm">
                <Check size={16} className="shrink-0 text-good" aria-hidden />
                <span className="min-w-0 flex-1 truncate font-medium text-ink" title={result.chat.title}>
                  {result.chat.title || t("agents.chat.importedDefaultTitle")}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                <StatCell label={t("agents.chat.import.statMessages")} value={result.imported.messages} />
                <StatCell label={t("agents.chat.import.statAttachments")} value={result.imported.attachments} />
                <StatCell label={t("agents.chat.import.statBackups")} value={result.imported.taskFiles + result.imported.workspaceFiles} />
                <StatCell label={t("agents.chat.import.statRemapped")} value={result.imported.remappedReferences} />
              </div>
              {result.missingFiles.length > 0 && (
                <div className="space-y-1.5 rounded-xl border border-warn/30 bg-card p-3" data-chat-import-missing="">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-warn">
                    <CircleAlert size={14} className="shrink-0" aria-hidden />
                    <span>{t("agents.chat.import.missingHeading", { count: result.missingFiles.length })}</span>
                  </div>
                  <ul className="max-h-40 space-y-1 overflow-y-auto text-xs">
                    {result.missingFiles.map((mf, idx) => (
                      <li key={`${mf.id ?? mf.path ?? idx}-${idx}`} className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-fill px-2.5 py-1.5">
                        <span className="min-w-0 truncate font-mono text-ink" title={mf.path ?? mf.filename ?? mf.id}>
                          {mf.path ?? mf.filename ?? mf.id ?? "–"}
                        </span>
                        <span className="shrink-0 whitespace-nowrap text-dim">{missingReasonLabel(mf.reason)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <>
              <input
                ref={inputRef}
                type="file"
                accept=".zip,application/zip"
                hidden
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setError(null);
                  e.target.value = "";
                }}
                data-chat-import-input=""
              />
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped = e.dataTransfer.files?.[0];
                  if (dropped) {
                    setFile(dropped);
                    setError(null);
                  }
                }}
                className="flex h-24 w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-line bg-fill px-4 text-center text-sm transition-colors outline-none hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent"
                data-chat-import-dropzone=""
              >
                <FileArchive size={20} className="shrink-0 text-dim" aria-hidden />
                {file ? (
                  <span className="flex max-w-full items-center gap-2 text-xs">
                    <span className="min-w-0 truncate font-medium text-ink" title={file.name}>
                      {file.name}
                    </span>
                    <span className="shrink-0 text-dim tabular-nums">{formatSize(file.size)}</span>
                  </span>
                ) : (
                  <span className="text-xs text-dim">{t("agents.chat.import.pickFile")}</span>
                )}
              </button>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="min-w-0 space-y-1">
                  <div className="h-4 text-xs font-medium text-dim">{t("agents.chat.import.targetProject")}</div>
                  <Picker
                    label={t("agents.chat.import.targetProject")}
                    options={projectOptions}
                    value={projectId}
                    onChange={([id]) => setProjectId(id ?? "")}
                    className="w-full"
                  />
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="h-4 text-xs font-medium text-dim">{t("agents.chat.import.targetAgent")}</div>
                  <Picker
                    label={t("agents.chat.import.targetAgent")}
                    options={agentOptions}
                    value={agentId}
                    onChange={([id]) => setAgentId(id ?? "")}
                    className="w-full"
                  />
                </div>
              </div>
              <ErrorText error={error} />
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line pt-3">
          {result ? (
            <>
              <Button small variant="ghost" onClick={onClose}>
                {t("common.close")}
              </Button>
              <Button
                small
                onClick={() => {
                  onImported(result.chat);
                  onClose();
                }}
                data-chat-import-open=""
              >
                {t("agents.chat.import.openChat")}
              </Button>
            </>
          ) : (
            <>
              <Button small variant="ghost" onClick={onClose} disabled={busy}>
                {t("common.cancel")}
              </Button>
              <Button small disabled={!file || busy} onClick={() => void handleImport()} data-chat-import-submit="">
                {busy && <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden />}
                {t("agents.chat.import.confirm")}
              </Button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

function StatCell({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl bg-fill px-3 py-2">
      <div className="truncate text-xs text-dim" title={label}>
        {label}
      </div>
      <div className="mt-0.5 text-base font-semibold text-ink tabular-nums">{value}</div>
    </div>
  );
}
