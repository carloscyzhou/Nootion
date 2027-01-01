import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { Check, CircleAlert, File as FileIcon, FileArchive, FileImage, FileText, FileVideo, Loader2, Paperclip, RotateCcw, X } from "lucide-react";
import { AGENT_MAX_FILES, t, type AgentFile } from "@nootion/shared";
import { formatSize } from "../lib/size";
import { openImageViewer } from "../editor/imageViewer";
import { ApiError } from "../lib/api";
import { dropDraftBlob, keep, loadDraftFile, takeKept, useKept } from "../lib/kept";
import { spacePath } from "./data";

const isPicture = (mimeType: string) => /^image\/(png|jpeg|gif|webp|avif)$/.test(mimeType);
const iconOf = (mimeType: string) =>
  /zip|tar|compressed/.test(mimeType) ? FileArchive : mimeType.startsWith("video/") ? FileVideo : /^text\/|pdf|json|xml/.test(mimeType) ? FileText : FileIcon;

/** Not with fetch, which doesn't say how far it is. */
function upload(spaceId: string, file: File, onPercent: (percent: number) => void): Promise<AgentFile> {
  return new Promise((done, fail) => {
    const form = new FormData();
    form.append("file", file, file.name);
    const req = new XMLHttpRequest();
    req.open("POST", `/api${spacePath(spaceId, "/files")}`);
    req.upload.onprogress = (e) => e.lengthComputable && onPercent(Math.floor((e.loaded / e.total) * 100));
    req.onerror = () => fail(new ApiError(0, "offline", t("offline.unavailable")));
    req.onload = () => {
      let data: { file?: AgentFile; error?: string; message?: string } | null = null;
      try {
        data = JSON.parse(req.responseText);
      } catch {
        // A proxy answers with a page of its own.
      }
      if (req.status < 300 && data?.file) done(data.file);
      else fail(new ApiError(req.status, data?.error ?? "error", data?.message ?? t("common.errorStatus", { status: req.status })));
    };
    req.send(form);
  });
}

export interface Chosen {
  key: string;
  name: string;
  mimeType: string;
  size: number;
  /** Shown at once, before it is sent. */
  url: string;
  file: AgentFile | null;
  error: string | null;
  /** How much of it is there, while it is sent. */
  percent?: number;
  /** To send it again when that failed. */
  source?: File;
}

export interface RemovedChosen {
  item: Chosen;
  index: number;
}

const MAX_UNDO_FILES = 20;

/** Removes an attachment by key and records it on the undo stack with its original index. */
export function removeChosen(items: Chosen[], removed: RemovedChosen[], key: string): { items: Chosen[]; removed: RemovedChosen[] } {
  const index = items.findIndex((x) => x.key === key);
  if (index < 0) return { items, removed };
  const nextItems = [...items.slice(0, index), ...items.slice(index + 1)];
  const nextRemoved = [...removed, { item: items[index]!, index }].slice(-MAX_UNDO_FILES);
  return { items: nextItems, removed: nextRemoved };
}

/** Restores the most recently removed attachment back to its original slot when capacity allows. */
export function undoRemoveChosen(
  items: Chosen[],
  removed: RemovedChosen[],
  maxFiles = AGENT_MAX_FILES,
): { items: Chosen[]; removed: RemovedChosen[]; restored: Chosen | null } {
  if (!removed.length || items.length >= maxFiles) return { items, removed, restored: null };
  const last = removed[removed.length - 1]!;
  const nextRemoved = removed.slice(0, -1);
  if (items.some((x) => x.key === last.item.key)) return { items, removed: nextRemoved, restored: null };
  const at = Math.max(0, Math.min(last.index, items.length));
  const nextItems = [...items.slice(0, at), last.item, ...items.slice(at)];
  return { items: nextItems, removed: nextRemoved, restored: last.item };
}

const chosen = (f: AgentFile): Chosen => ({ key: f.id, name: f.name, mimeType: f.mimeType, size: f.size, url: f.url, file: f, error: null });

const NONE: Chosen[] = [];
/** Draft files being read back after a reload: shared, so that a remount doesn't send them twice. */
const resuming = new Set<string>();
const [textOf, filesOf] = [(draft: string) => `${draft}:text`, (draft: string) => `${draft}:files`];

/**
 * The files being put to a message or a task: chosen, pasted or dropped, and sent while one goes on writing.
 * With `draft`, they stay under that name when the component goes.
 */
export function useFiles(spaceId: string, initial: AgentFile[] = [], draft?: string) {
  const own = useState<Chosen[]>(() => initial.map(chosen));
  const lasting = useKept(filesOf(draft ?? ""), NONE);
  const [items, setItems] = draft ? lasting : own;
  const [removed, setRemoved] = useState<RemovedChosen[]>([]);
  const [over, setOver] = useState(false);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const removedRef = useRef(removed);
  removedRef.current = removed;
  const urls = useRef<string[]>([]);
  useEffect(() => () => void (draft || urls.current.forEach((u) => URL.revokeObjectURL(u))), [draft]);

  /** Sent as soon as it is chosen: nobody waits for it once the message is written. */
  const start = (file: File, item: Chosen) => {
    const set = (part: Partial<Chosen>) => {
      setItems((all) => all.map((x) => (x.key === item.key ? { ...x, ...part } : x)));
      setRemoved((all) => all.map((r) => (r.item.key === item.key ? { ...r, item: { ...r.item, ...part } } : r)));
    };
    set({ error: null, percent: 0 });
    upload(spaceId, file, (percent) => set({ percent })).then(
      (sent) => {
        set({ file: sent, url: sent.url, source: undefined });
        if (item.url.startsWith("blob:")) URL.revokeObjectURL(item.url);
        if (draft) dropDraftBlob(filesOf(draft), item.key);
      },
      (err: unknown) => set({ error: err instanceof Error ? err.message : String(err) }),
    );
  };

  // Files still on their way when the page was reloaded start anew.
  useEffect(() => {
    if (!draft) return;
    for (const item of items) {
      if (item.file || item.source || item.error || resuming.has(item.key)) continue;
      resuming.add(item.key);
      void loadDraftFile(filesOf(draft), item).then((file) => {
        resuming.delete(item.key);
        if (!file) {
          setItems((all) => all.map((x) => (x.key === item.key ? { ...x, error: t("error.fileNotFound") } : x)));
          return;
        }
        const url = item.url || URL.createObjectURL(file);
        const next = { ...item, source: file, url, percent: 0 };
        setItems((all) => all.map((x) => (x.key === item.key ? next : x)));
        start(file, next);
      });
    }
  }, [draft, items, spaceId]);
  const retry = (key: string) => {
    const item = itemsRef.current.find((x) => x.key === key);
    if (item?.source && item.error) start(item.source, item);
  };
  const add = (files: File[]) => {
    const fresh = files.slice(0, AGENT_MAX_FILES - itemsRef.current.length).map((file) => {
      const url = URL.createObjectURL(file);
      urls.current.push(url);
      return {
        file,
        item: { key: url, name: file.name, mimeType: file.type, size: file.size, url, file: null, error: null, percent: 0, source: file } as Chosen,
      };
    });
    setItems((all) => [...all, ...fresh.map((f) => f.item)]);
    for (const { file, item } of fresh) start(file, item);
  };
  const taken = (list: FileList | null | undefined) => {
    const files = [...(list ?? [])];
    if (files.length) add(files);
    return files.length > 0;
  };
  const remove = (key: string) => {
    const next = removeChosen(itemsRef.current, removedRef.current, key);
    if (next.items === itemsRef.current) return;
    itemsRef.current = next.items;
    removedRef.current = next.removed;
    setItems(() => next.items);
    setRemoved(next.removed);
    if (draft) dropDraftBlob(filesOf(draft), key);
  };
  const undoRemove = () => {
    const next = undoRemoveChosen(itemsRef.current, removedRef.current);
    if (!next.restored) return false;
    itemsRef.current = next.items;
    removedRef.current = next.removed;
    setItems(() => next.items);
    setRemoved(next.removed);
    return true;
  };
  const dismissUndo = () => {
    removedRef.current = [];
    setRemoved([]);
  };
  return {
    items,
    add,
    retry,
    remove,
    undoRemove,
    dismissUndo,
    lastRemoved: removed.at(-1)?.item ?? null,
    canUndo: removed.length > 0,
    clear: () => {
      if (draft) for (const item of itemsRef.current) dropDraftBlob(filesOf(draft), item.key);
      itemsRef.current = [];
      removedRef.current = [];
      setItems(() => []);
      setRemoved([]);
    },
    ids: items.flatMap((x) => (x.file ? [x.file.id] : [])),
    /** Some are still on their way, or didn't get there: nothing is sent without them. */
    pending: items.some((x) => !x.file),
    over,
    /** For the element that takes what is pasted or dropped. */
    target: {
      onPaste: (e: ClipboardEvent) => {
        // Copied from a text editor or a table, a picture of the text comes with the text.
        if (!e.clipboardData.getData("text/plain") && taken(e.clipboardData.files)) e.preventDefault();
      },
      onDragOver: (e: DragEvent) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setOver(true);
      },
      onDragLeave: (e: DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      },
      onDrop: (e: DragEvent) => {
        setOver(false);
        if (taken(e.dataTransfer.files)) e.preventDefault();
      },
    },
  };
}
export type Files = ReturnType<typeof useFiles>;

/** What is being written, with its files: still there when the page around it changes. */
export function useDraft(spaceId: string, draft: string) {
  const [body, setBody] = useKept(textOf(draft), "");
  const files = useFiles(spaceId, [], draft);
  return {
    body,
    setBody,
    files,
    /** Emptied at once, so that what is typed meanwhile stays; put back when it can't be sent. */
    deliver: async (send: Promise<unknown>) => {
      const items = files.items;
      setBody(() => "");
      files.clear();
      try {
        await send;
        return true;
      } catch {
        addToDraft(draft, body, items);
        return false;
      }
    },
  };
}

function addToDraft(draft: string, body: string, items: Chosen[]) {
  keep(textOf(draft), "", (now) => [body, now].filter(Boolean).join("\n"));
  keep(filesOf(draft), NONE, (now) => [...items, ...now]);
}

/** A message taken back, to be changed and sent anew: after what is being written already. */
export function refillDraft(draft: string, body: string, files: AgentFile[]) {
  keep(textOf(draft), "", (now) => [now.trimEnd(), body].filter(Boolean).join("\n"));
  keep(filesOf(draft), NONE, (now) => [...now, ...files.filter((f) => !now.some((x) => x.file?.id === f.id)).map(chosen)]);
}

/** Updates only the text portion of a saved draft (e.g. merging a referenced historical message link). */
export function updateDraftText(draft: string, fn: (now: string) => string) {
  keep(textOf(draft), "", fn);
}

/** What was written in one place goes on in another. */
// shortcut: a file still being sent stays unsent there and has to be chosen again, follow it if that happens often.
export function moveDraft(from: string, to: string) {
  addToDraft(to, takeKept(textOf(from), ""), takeKept(filesOf(from), NONE));
}

/** Opens the files of the computer. */
export function AttachButton({ files, label, className = "" }: { files: Files; label?: boolean; className?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          files.add([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
        data-files-input
      />
      <button
        type="button"
        onClick={() => input.current?.click()}
        disabled={files.items.length >= AGENT_MAX_FILES}
        aria-label={t("agents.files.add")}
        title={label ? undefined : t("agents.files.add")}
        className={`flex shrink-0 items-center justify-center gap-2 rounded-lg text-sm text-dim outline-none enabled:hover:bg-fill-hover enabled:hover:text-ink focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 ${label ? "h-9 px-3" : "size-8"} ${className}`}
      >
        <Paperclip size={16} />
        {label && t("agents.files.add")}
      </button>
    </>
  );
}

/** Floating hint above the composer after removing an attachment, with one-click undo (zero layout shift). */
export function RemovedFileBar({ files, className = "" }: { files: Pick<Files, "lastRemoved" | "undoRemove" | "dismissUndo">; className?: string }) {
  if (!files.lastRemoved) return null;
  return (
    <div
      role="status"
      className={`absolute right-0 bottom-full left-0 z-10 mb-1.5 flex h-8 items-center justify-between gap-2 rounded-xl bg-card px-3 text-xs text-dim ring-1 ring-line ${className}`}
      data-files-undo-bar=""
    >
      <span className="min-w-0 truncate" title={files.lastRemoved.name}>
        {t("agents.files.removed", { name: files.lastRemoved.name })}
      </span>
      <span className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => files.undoRemove()}
          className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 font-medium whitespace-nowrap text-link transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
          data-files-undo=""
        >
          <RotateCcw size={12} aria-hidden />
          {t("agents.files.undo")}
        </button>
        <button
          type="button"
          onClick={() => files.dismissUndo()}
          aria-label={t("common.close")}
          className="flex size-5 items-center justify-center rounded-md text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X size={12} />
        </button>
      </span>
    </div>
  );
}

/** Whether all of them are there: nothing is sent before. Always one line, so that nothing moves when they are. */
function UploadState({ files }: { files: Files }) {
  const total = files.items.length;
  const failed = files.items.filter((x) => x.error).length;
  const done = files.items.filter((x) => x.file).length;
  const [state, Icon, text] = failed
    ? (["failed", CircleAlert, t("agents.files.uploadFailed", { count: failed })] as const)
    : done < total
      ? (["uploading", Loader2, t("agents.files.uploading", { done, total })] as const)
      : (["done", Check, t("agents.files.uploaded", { count: total })] as const);
  return (
    <p role="status" className={`flex h-6 items-center gap-1.5 px-3 text-xs tabular-nums ${failed ? "text-bad" : "text-dim"}`} data-files-state={state}>
      <Icon
        size={12}
        className={`shrink-0 ${state === "uploading" ? "animate-spin motion-reduce:animate-none" : state === "done" ? "text-good" : ""}`}
        aria-hidden
      />
      <span className="min-w-0 truncate" title={text}>
        {text}
      </span>
    </p>
  );
}

/** Over a picture: how far it is, or a button to send it again. */
function PictureState({ item: x, onRetry }: { item: Chosen; onRetry: () => void }) {
  if (x.file)
    return (
      <span className="pointer-events-none absolute right-1 bottom-1 flex size-4 items-center justify-center rounded-full bg-card text-good">
        <Check size={12} aria-hidden />
      </span>
    );
  if (x.error)
    return (
      <span className="absolute inset-0 m-auto size-6">
        <RetryButton name={x.name} onClick={onRetry} />
      </span>
    );
  return <span className="pointer-events-none absolute inset-0 m-auto h-4 text-center text-xs font-medium text-ink tabular-nums">{x.percent ?? 0}%</span>;
}

function RetryButton({ name, onClick }: { name: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${t("connectors.retry")} ${name}`}
      title={t("connectors.retry")}
      className="flex size-6 shrink-0 items-center justify-center rounded-full bg-card text-bad outline-none hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent"
      data-file-retry
    >
      <RotateCcw size={14} />
    </button>
  );
}

/**
 * What goes with it so far: inside a message box, fixed-size rounded thumbnails with a corner remove button and compact
 * file pills; with `preview`, larger cards inside a task description.
 */
export function ChosenFiles({ files, preview, className = "" }: { files: Files; preview?: boolean; className?: string }) {
  if (!files.items.length) return null;
  const pictures = files.items.filter((x) => isPicture(x.mimeType));
  const open = (x: Chosen) =>
    openImageViewer(
      pictures.map((p) => ({ src: p.url, alt: p.name })),
      pictures.indexOf(x),
    );
  return (
    <>
      <ul className={`flex flex-wrap items-center gap-2 ${className}`} data-chosen-files>
        {files.items.map((x) => {
          const picture = isPicture(x.mimeType);
          const Icon = iconOf(x.mimeType);
          const says = x.error ? t("editor.uploadFailed", { name: x.name, error: x.error }) : x.name;
          if (picture && !preview) {
            return (
              <li
                key={x.key}
                className={`relative size-14 shrink-0 overflow-hidden rounded-xl border bg-fill ${x.error ? "border-bad ring-1 ring-bad" : "border-line"}`}
                title={says}
                data-chosen-kind="picture"
              >
                <button
                  type="button"
                  onClick={() => open(x)}
                  aria-label={t("agents.files.open", { name: x.name })}
                  className={`block size-full outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${x.file ? "" : "opacity-50"}`}
                >
                  <img src={x.url} alt={x.name} className="block size-full object-cover" />
                </button>
                <PictureState item={x} onRetry={() => files.retry(x.key)} />
                <button
                  type="button"
                  onClick={() => files.remove(x.key)}
                  aria-label={`${t("common.remove")} ${x.name}`}
                  className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-card/90 text-ink ring-1 ring-line outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <X size={12} />
                </button>
              </li>
            );
          }
          if (picture && preview) {
            return (
              <li
                key={x.key}
                className={`relative flex w-44 max-w-full flex-col overflow-hidden rounded-lg bg-fill ${x.error ? "ring-2 ring-bad ring-inset" : ""}`}
                title={says}
                data-chosen-kind="preview"
              >
                <button
                  type="button"
                  onClick={() => open(x)}
                  aria-label={t("agents.files.open", { name: x.name })}
                  className={`h-28 w-full shrink-0 overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${x.file ? "" : "opacity-50"}`}
                >
                  <img src={x.url} alt={x.name} className="size-full object-cover" />
                </button>
                {!x.file && <PictureState item={x} onRetry={() => files.retry(x.key)} />}
                <span className="flex h-9 w-full min-w-0 items-center gap-1 pr-1 pl-2">
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-ink">{x.name}</span>
                  <button
                    type="button"
                    onClick={() => files.remove(x.key)}
                    aria-label={`${t("common.remove")} ${x.name}`}
                    className="flex size-8 shrink-0 items-center justify-center rounded-lg text-dim outline-none hover:bg-ink/10 hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <X size={16} />
                  </button>
                </span>
              </li>
            );
          }
          return (
            <li
              key={x.key}
              className={`flex h-10 max-w-60 min-w-0 items-center gap-2 rounded-xl border bg-fill pr-1.5 pl-3 ${x.error ? "border-bad ring-1 ring-bad" : "border-line"}`}
              title={says}
              data-chosen-kind="file"
            >
              <Icon size={16} className={`shrink-0 text-dim ${x.file ? "" : "opacity-50"}`} />
              <span className={`min-w-0 truncate text-xs font-medium text-ink ${x.file ? "" : "opacity-50"}`}>{x.name}</span>
              <span className={`shrink-0 text-xs tabular-nums ${x.error ? "max-w-20 truncate text-bad" : "text-dim"}`}>
                {x.error ?? (x.file ? formatSize(x.size) : `${x.percent ?? 0}%`)}
              </span>
              {x.file && <Check size={12} className="shrink-0 text-good" aria-hidden />}
              {x.error && <RetryButton name={x.name} onClick={() => files.retry(x.key)} />}
              <button
                type="button"
                onClick={() => files.remove(x.key)}
                aria-label={`${t("common.remove")} ${x.name}`}
                className="flex size-6 shrink-0 items-center justify-center rounded-full text-dim outline-none hover:bg-fill-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
              >
                <X size={14} />
              </button>
            </li>
          );
        })}
      </ul>
      <UploadState files={files} />
    </>
  );
}

function Card({ name, mimeType, size }: { name: string; mimeType: string; size: number }) {
  const Icon = iconOf(mimeType);
  return (
    <span className="flex h-12 max-w-60 min-w-0 items-center gap-2.5 rounded-xl border border-line bg-fill px-3.5 text-left text-sm text-ink">
      <Icon size={18} className="shrink-0 text-dim" />
      <span className="min-w-0">
        <span className="block truncate text-xs font-medium">{name}</span>
        <span className="block text-xs text-dim tabular-nums">{formatSize(size)}</span>
      </span>
    </span>
  );
}

const UPLOADED_ATTACHMENT = /^\/api\/attachments\/([\w.-]+)$/;

/** Derives the compressed thumbnail URL for an attachment URL, or null for non-attachment URLs. */
export function attachmentThumbnailUrl(url: string): string | null {
  const m = UPLOADED_ATTACHMENT.exec(url);
  return m ? `/api/attachments/${m[1]}/thumbnail` : null;
}

/**
 * Viewport-gated thumbnail image with fixed-size placeholder.
 * Loads only `thumbSrc` when near the viewport; never falls back to the original full-size image on error.
 */
export function LazyThumb({
  thumbSrc,
  alt,
  className = "block size-full object-cover",
  fit = "cover",
}: {
  thumbSrc: string;
  alt: string;
  className?: string;
  /** `natural` sizes the frame to the picture; `cover` fills a fixed cell. */
  fit?: "cover" | "natural";
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [thumbSrc]);

  useEffect(() => {
    if (visible) return;
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);

  return (
    <span
      ref={hostRef}
      className={fit === "natural" ? "relative inline-flex max-h-72 max-w-full items-center justify-center" : "relative flex size-full items-center justify-center bg-fill"}
      data-lazy-thumb
      data-thumb-state={failed ? "error" : visible ? "loaded" : "pending"}
    >
      {failed ? (
        <span className="flex flex-col items-center justify-center gap-1 px-2 text-center text-dim">
          <FileImage size={18} className="shrink-0" aria-hidden />
          <span className="max-w-full truncate text-xs">{alt}</span>
        </span>
      ) : visible ? (
        <img src={thumbSrc} alt={alt} loading="lazy" decoding="async" onError={() => setFailed(true)} className={className} />
      ) : (
        <FileImage size={18} className="shrink-0 text-dim opacity-40" aria-hidden />
      )}
    </span>
  );
}

/** The files of a message or a task: pictures in a uniform grid to look at, the others to open. */
export function FileList({ files, align = "start", className = "" }: { files: AgentFile[]; align?: "start" | "end"; className?: string }) {
  if (!files.length) return null;
  const pictures = files.filter((f) => isPicture(f.mimeType));
  const others = files.filter((f) => !isPicture(f.mimeType));
  const open = (index: number) =>
    openImageViewer(
      pictures.map((p) => ({ src: p.url, alt: p.name })),
      index,
    );
  const thumbOf = (f: AgentFile) => f.thumbnailUrl ?? attachmentThumbnailUrl(f.url) ?? f.url;
  const gridCols = pictures.length === 2 || pictures.length === 4 ? "grid-cols-2" : "grid-cols-3";
  return (
    <div className={`flex flex-col gap-2 ${align === "end" ? "items-end" : "items-start"} ${className}`} data-agent-files data-align={align}>
      {pictures.length === 1 && (
        <button
          key={pictures[0]!.id}
          type="button"
          title={pictures[0]!.name}
          aria-label={t("agents.files.open", { name: pictures[0]!.name })}
          onClick={() => open(0)}
          className="inline-flex max-h-48 max-w-64 overflow-hidden rounded-xl border border-line outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-accent sm:max-w-72"
        >
          <LazyThumb thumbSrc={thumbOf(pictures[0]!)} alt={pictures[0]!.name} fit="natural" className="block max-h-48 max-w-full object-contain" />
        </button>
      )}
      {pictures.length > 1 && (
        <div className={`grid w-fit max-w-full gap-2 ${gridCols}`} data-picture-grid={pictures.length}>
          {pictures.map((f, i) => (
            <button
              key={f.id}
              type="button"
              title={f.name}
              aria-label={t("agents.files.open", { name: f.name })}
              onClick={() => open(i)}
              className="size-24 max-w-full overflow-hidden rounded-xl border border-line bg-fill outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-accent sm:size-28"
            >
              <LazyThumb thumbSrc={thumbOf(f)} alt={f.name} className="block size-full object-cover" />
            </button>
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className={`flex flex-wrap gap-2 ${align === "end" ? "justify-end" : ""}`}>
          {others.map((f) => (
            <a
              key={f.id}
              href={`${f.url}?download=1`}
              download={f.name}
              title={f.name}
              className="max-w-full rounded-xl outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Card name={f.name} mimeType={f.mimeType} size={f.size} />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
