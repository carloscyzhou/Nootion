import { useState } from "react";
import { Check, FileCode2, MessageSquare, RotateCcw, Send, Trash2, X } from "lucide-react";
import {
  intlLocale,
  latexCommentAnchor,
  parseLatexCommentAnchor,
  t,
  type CommentThread,
} from "@nootion/shared";
import { api } from "../lib/api";
import { ask } from "../lib/confirm";
import { useComments, useThreadUpdate } from "../comments/queries";
import { Button } from "../ui/button";
import type { InlineCommentDraft } from "./LatexEditor";

interface LatexCommentsPanelProps {
  pageId: string;
  activePath: string | null;
  currentUserId?: string | null;
  canComment: boolean;
  activeThreadId: string | null;
  draft: InlineCommentDraft | null;
  onSelectThread: (threadId: string | null) => void;
  onJumpToLine: (filePath: string, line: number) => void;
  onClearDraft: () => void;
  onClose: () => void;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString(intlLocale(), { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(intlLocale(), { day: "numeric", month: "short" });
}

function lineRangeLabel(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-${endLine}`;
}

export function LatexCommentsPanel({
  pageId,
  activePath,
  currentUserId = null,
  canComment,
  activeThreadId,
  draft,
  onSelectThread,
  onJumpToLine,
  onClearDraft,
  onClose,
}: LatexCommentsPanelProps) {
  const threadsQuery = useComments(pageId);
  const updateThread = useThreadUpdate(pageId);
  const [showResolved, setShowResolved] = useState(false);
  const [onlyCurrentFile, setOnlyCurrentFile] = useState(false);
  const [draftBody, setDraftBody] = useState("");
  const [replyBodies, setReplyBodies] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const allThreads = threadsQuery.data ?? [];
  const resolvedCount = allThreads.filter((th) => th.resolvedAt).length;
  const visibleThreads = allThreads.filter((th) => {
    if (!showResolved && th.resolvedAt && th.id !== activeThreadId) return false;
    if (onlyCurrentFile && activePath) {
      const parsed = parseLatexCommentAnchor(th.anchor);
      if (!parsed || parsed.path !== activePath) return false;
    }
    return true;
  });

  const submitDraft = async () => {
    const body = draftBody.trim();
    if (!draft || !body || busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await updateThread(() =>
        api<{ thread: CommentThread }>(`/pages/${pageId}/comments`, {
          method: "POST",
          body: {
            body,
            anchor: latexCommentAnchor(draft.path, draft.startLine, draft.endLine),
            quote: draft.quote,
          },
        }),
      );
      setDraftBody("");
      onClearDraft();
      if (created) onSelectThread(created.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const submitReply = async (threadId: string) => {
    const body = (replyBodies[threadId] ?? "").trim();
    if (!body || busy) return;
    setBusy(true);
    setError(null);
    try {
      await updateThread(() =>
        api<{ thread: CommentThread }>(`/comments/threads/${threadId}/replies`, {
          method: "POST",
          body: { body },
        }),
      );
      setReplyBodies((prev) => ({ ...prev, [threadId]: "" }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleResolve = async (thread: CommentThread) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await updateThread(() =>
        api<{ thread: CommentThread }>(`/comments/threads/${thread.id}/resolve`, {
          method: "POST",
          body: { resolved: !thread.resolvedAt },
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const deleteComment = async (threadId: string, commentId: string) => {
    if (!(await ask(t("comments.confirmDelete")))) return;
    setBusy(true);
    setError(null);
    try {
      await updateThread(
        () => api<{ thread: CommentThread | null }>(`/comments/${commentId}`, { method: "DELETE" }),
        threadId,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside
      aria-label={t("latex.commentsTitle")}
      className="flex h-full w-full shrink-0 flex-col border-l border-line bg-card md:w-80"
      data-latex-comments-panel
    >
      <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <MessageSquare className="size-4 shrink-0 text-dim" />
          <h2 className="truncate text-xs font-semibold text-ink">{t("latex.commentsTitle")}</h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-dim hover:bg-fill hover:text-ink"
          aria-label={t("common.close")}
        >
          <X className="size-4" />
        </button>
      </header>

      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-line bg-canvas px-3 text-xs text-dim">
        {activePath ? (
          <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap">
            <input
              type="checkbox"
              checked={onlyCurrentFile}
              onChange={(e) => setOnlyCurrentFile(e.target.checked)}
              className="h-3.5 w-3.5"
            />
            <span>{t("latex.commentsCurrentFile")}</span>
          </label>
        ) : (
          <span />
        )}
        {resolvedCount > 0 && (
          <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap">
            <input
              type="checkbox"
              checked={showResolved}
              onChange={(e) => setShowResolved(e.target.checked)}
              className="h-3.5 w-3.5"
            />
            <span>{t("comments.showResolved", { count: resolvedCount })}</span>
          </label>
        )}
      </div>

      {error && (
        <div className="border-b border-line bg-bad/10 px-3 py-1.5 text-xs text-bad" role="alert">
          {error}
        </div>
      )}

      <div className="ag-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
        {draft && canComment && (
          <div className="rounded-lg border border-accent bg-canvas p-2.5" data-latex-comment-draft>
            <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex min-w-0 items-center gap-1 font-medium text-ink">
                <FileCode2 className="size-3.5 shrink-0 text-accent" />
                <span className="truncate">{draft.path}</span>
                <span className="shrink-0 text-dim tabular-nums">
                  {lineRangeLabel(draft.startLine, draft.endLine)}
                </span>
              </span>
              <button
                type="button"
                onClick={onClearDraft}
                className="rounded p-0.5 text-dim hover:bg-fill hover:text-ink"
                aria-label={t("common.cancel")}
              >
                <X className="size-3.5" />
              </button>
            </div>
            {draft.quote && (
              <p className="mb-2 line-clamp-2 rounded bg-fill px-2 py-1 font-mono text-xs text-dim">
                {draft.quote}
              </p>
            )}
            <textarea
              autoFocus
              rows={2}
              value={draftBody}
              onChange={(e) => setDraftBody(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void submitDraft();
                } else if (e.key === "Escape") {
                  onClearDraft();
                }
              }}
              placeholder={t("comments.addPlaceholder")}
              className="w-full resize-none rounded-md border border-line bg-card px-2 py-1.5 text-xs text-ink outline-none focus:border-accent"
              data-latex-comment-input
            />
            <div className="mt-2 flex justify-end gap-1.5">
              <Button size="sm" variant="plain" onClick={onClearDraft}>
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !draftBody.trim()}
                onClick={() => void submitDraft()}
                data-latex-comment-submit
              >
                {t("comments.send")}
              </Button>
            </div>
          </div>
        )}

        {threadsQuery.isLoading ? (
          <div className="space-y-2">
            <div className="h-20 animate-pulse rounded-lg bg-fill" />
            <div className="h-20 animate-pulse rounded-lg bg-fill" />
          </div>
        ) : visibleThreads.length === 0 && !draft ? (
          <p className="px-2 py-8 text-center text-xs text-dim">{t("latex.commentsEmpty")}</p>
        ) : (
          visibleThreads.map((thread) => {
            const parsed = parseLatexCommentAnchor(thread.anchor);
            const active = thread.id === activeThreadId;
            const resolved = !!thread.resolvedAt;
            const replyValue = replyBodies[thread.id] ?? "";
            return (
              <div
                key={thread.id}
                onClick={() => {
                  onSelectThread(thread.id);
                  if (parsed) onJumpToLine(parsed.path, parsed.startLine);
                }}
                className={`cursor-pointer rounded-lg border p-2.5 transition-colors ${
                  active ? "border-accent bg-canvas" : "border-line bg-card hover:bg-canvas"
                } ${resolved ? "opacity-70" : ""}`}
                data-latex-thread={thread.id}
              >
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  {parsed ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectThread(thread.id);
                        onJumpToLine(parsed.path, parsed.startLine);
                      }}
                      className="flex min-w-0 items-center gap-1 text-xs font-medium text-ink hover:text-accent"
                      title={`${parsed.path}:${parsed.startLine}`}
                    >
                      <FileCode2 className="size-3.5 shrink-0 text-dim" />
                      <span className="truncate">{parsed.path}</span>
                      <span className="shrink-0 rounded bg-fill px-1.5 py-0.5 text-xs text-dim tabular-nums">
                        {lineRangeLabel(parsed.startLine, parsed.endLine)}
                      </span>
                    </button>
                  ) : (
                    <span className="text-xs text-dim">{t("comments.onPage")}</span>
                  )}

                  {canComment && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        void toggleResolve(thread);
                      }}
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-dim hover:bg-fill hover:text-ink"
                      title={resolved ? t("comments.reopen") : t("comments.resolve")}
                      aria-label={resolved ? t("comments.reopen") : t("comments.resolve")}
                      data-latex-thread-resolve
                    >
                      {resolved ? <RotateCcw className="size-3.5" /> : <Check className="size-3.5" />}
                    </button>
                  )}
                </div>

                {thread.quote && (
                  <p className="mb-2 line-clamp-2 rounded bg-fill px-2 py-1 font-mono text-xs text-dim">
                    {thread.quote}
                  </p>
                )}

                <div className="space-y-2">
                  {thread.comments.map((c) => {
                    const mine = canComment && !!currentUserId && c.authorId === currentUserId;
                    return (
                      <div key={c.id} className="group text-xs" data-latex-comment={c.id}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate font-medium text-ink">
                            {c.agentName ?? c.authorName}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            <span className="text-xs text-dim tabular-nums">{formatTime(c.createdAt)}</span>
                            {mine && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void deleteComment(thread.id, c.id);
                                }}
                                className="hidden h-5 w-5 items-center justify-center rounded text-dim hover:bg-fill hover:text-bad group-hover:inline-flex"
                                aria-label={t("comments.delete")}
                                title={t("comments.delete")}
                              >
                                <Trash2 className="size-3" />
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="mt-0.5 whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{c.body}</p>
                      </div>
                    );
                  })}
                </div>

                {resolved && (
                  <p className="mt-1.5 text-xs text-dim">
                    {t("comments.resolvedBy", { name: thread.resolvedByName ?? "?" })}
                  </p>
                )}

                {canComment && active && (
                  <div className="mt-2.5 flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                    <input
                      value={replyValue}
                      onChange={(e) => setReplyBodies((prev) => ({ ...prev, [thread.id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void submitReply(thread.id);
                        }
                      }}
                      placeholder={t("comments.replyPlaceholder")}
                      className="h-7 min-w-0 flex-1 rounded-md border border-line bg-card px-2 text-xs text-ink outline-none focus:border-accent"
                      data-latex-reply-input
                    />
                    <button
                      type="button"
                      disabled={busy || !replyValue.trim()}
                      onClick={() => void submitReply(thread.id)}
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent text-white disabled:opacity-40"
                      aria-label={t("comments.send")}
                      title={t("comments.send")}
                      data-latex-reply-submit
                    >
                      <Send className="size-3.5" />
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
