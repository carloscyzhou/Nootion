import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Brain, CircleAlert, PanelRightClose, Pencil, Plus, Trash2 } from "lucide-react";
import { t, type MemoryEntry, type MemoryListResponse } from "@nootion/shared";
import { SkeletonLines } from "../components/Skeleton";
import { ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { ask } from "../lib/confirm";
import { Badge } from "../ui/badge";
import { Empty } from "../ui/empty";
import { useAgentSpace } from "./data";
import { Ago, Button, Clamp, IconButton, inputClass, Picker } from "./parts";
import { RichText } from "./RichText";

/** What people choose from; agents write the other kinds too. */
const KINDS = ["progress", "decision", "habit"] as const;
type Draft = Pick<MemoryEntry, "kind" | "title" | "body">;

/** What all conversations and tasks of a project know, or of a space: to look at, to change and to add to. */
export function MemoryPanel({ projectId, onClose }: { projectId: string | null; onClose?: () => void }) {
  const { spaceId, canEdit } = useAgentSpace();
  const qc = useQueryClient();
  const place = projectId ? { scope: "project", projectId } : { scope: "space", spaceId };
  const key = ["agents", spaceId, "memory", projectId];
  const list = useQuery({
    queryKey: key,
    // shortcut: the 100 latest, load more by nextOffset once a project has more.
    queryFn: () => api<MemoryListResponse>(`/memory?limit=100&scope=${place.scope}&${projectId ? `project=${projectId}` : `space=${spaceId}`}`),
  });
  /** The one being changed, or a new one. */
  const [open, setOpen] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: ({ id, method, body }: { id?: string; method: string; body?: unknown }) => api(id ? `/memory/${id}` : "/memory", { method, body }),
    onSuccess: () => {
      setOpen(null);
      return qc.invalidateQueries({ queryKey: key });
    },
  });
  const entries = list.data?.entries ?? [];
  return (
    <div className="flex h-full min-h-0 flex-col" data-memory>
      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-line px-3">
        <Brain size={16} className="shrink-0 text-dim" aria-hidden />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{t("agents.memory")}</h2>
        {canEdit && (
          <IconButton label={t("agents.memory.add")} onClick={() => setOpen(open === "" ? null : "")} className="size-8 rounded-lg" data-memory-add="">
            <Plus size={16} />
          </IconButton>
        )}
        {onClose && (
          <IconButton label={t("agents.memory.collapse")} onClick={onClose} className="size-8 rounded-lg" data-memory-close="">
            <PanelRightClose size={16} />
          </IconButton>
        )}
      </div>
      <div className="ag-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-4">
        <ErrorText error={change.error} />
        {open === "" && (
          <Form
            start={{ kind: "decision", title: "", body: "" }}
            busy={change.isPending}
            onCancel={() => setOpen(null)}
            onSave={(draft) => change.mutate({ method: "POST", body: { ...draft, ...place, confidence: "confirmed" } })}
          />
        )}
        {list.error && !list.data ? (
          <Empty icon={CircleAlert} title={t("agents.loadFailed")} text={list.error.message} action={<Button onClick={() => void list.refetch()}>{t("connectors.retry")}</Button>} />
        ) : !list.data ? (
          <SkeletonLines count={5} className="py-4" />
        ) : !entries.length && open === null ? (
          <Empty icon={Brain} title={t("agents.memory.none")} />
        ) : (
          <ul className="divide-y divide-line">
            {entries.map((e) =>
              open === e.id ? (
                <li key={e.id}>
                  <Form start={e} busy={change.isPending} onCancel={() => setOpen(null)} onSave={(draft) => change.mutate({ id: e.id, method: "PATCH", body: draft })} />
                </li>
              ) : (
                <li key={e.id} className="py-3" data-memory-entry={e.id}>
                  <div className="flex h-8 items-center gap-2">
                    <Badge>{t(`agents.memory.kind.${e.kind}`)}</Badge>
                    <span className="flex min-w-0 flex-1 items-center gap-2 text-xs text-dim">
                      <span className="truncate">{e.sourceName}</span>
                      <Ago at={e.updatedAt} className="shrink-0" />
                    </span>
                    {canEdit && (
                      <span className="-mr-2 flex shrink-0">
                        <IconButton label={t("agents.task.edit")} onClick={() => setOpen(e.id)} className="size-8 rounded-lg">
                          <Pencil size={16} />
                        </IconButton>
                        <IconButton
                          label={t("common.delete")}
                          onClick={async () => {
                            if (await ask(t("agents.memory.confirmDelete", { title: e.title }))) change.mutate({ id: e.id, method: "DELETE" });
                          }}
                          className="size-8 rounded-lg"
                        >
                          <Trash2 size={16} />
                        </IconButton>
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-sm font-medium [overflow-wrap:anywhere]">{e.title}</p>
                  {e.body && (
                    <div className="mt-1 text-dim">
                      <Clamp max={100}>
                        <RichText text={e.body} className="text-sm" />
                      </Clamp>
                    </div>
                  )}
                </li>
              ),
            )}
          </ul>
        )}
      </div>
    </div>
  );
}

function Form({ start, busy, onSave, onCancel }: { start: Draft; busy: boolean; onSave: (draft: Draft) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState<Draft>({ kind: start.kind, title: start.title, body: start.body });
  const set = (part: Partial<Draft>) => setDraft((d) => ({ ...d, ...part }));
  const kinds = KINDS.some((k) => k === start.kind) ? KINDS : [start.kind, ...KINDS];
  return (
    <form
      className="space-y-2 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ ...draft, title: draft.title.trim() });
      }}
      data-memory-form
    >
      <div className="flex items-center gap-2">
        <Picker
          className="w-28 shrink-0"
          label={t("agents.memory.kind")}
          options={kinds.map((k) => ({ value: k, label: t(`agents.memory.kind.${k}`) }))}
          value={draft.kind}
          onChange={([k]) => set({ kind: k as Draft["kind"] })}
        />
        <input
          autoFocus
          value={draft.title}
          maxLength={200}
          onChange={(e) => set({ title: e.target.value })}
          placeholder={t("agents.memory.title")}
          aria-label={t("agents.memory.title")}
          className={`${inputClass} h-11 min-w-0 flex-1`}
        />
      </div>
      <textarea
        value={draft.body}
        maxLength={8000}
        onChange={(e) => set({ body: e.target.value })}
        placeholder={t("agents.memory.body")}
        aria-label={t("agents.memory.body")}
        className={`${inputClass} block h-32 resize-none overflow-y-auto overscroll-contain`}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" small variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" small disabled={busy || !draft.title.trim()}>
          {t("common.save")}
        </Button>
      </div>
    </form>
  );
}
