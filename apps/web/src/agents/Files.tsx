import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { File as FileIcon, FileArchive, FileText, FileVideo, Paperclip, X } from "lucide-react";
import { AGENT_MAX_FILES, t, type AgentFile } from "@nootion/shared";
import { formatSize } from "../lib/size";
import { openImageViewer } from "../editor/imageViewer";
import { ApiError } from "../lib/api";
import { spacePath } from "./data";

const isPicture = (mimeType: string) => /^image\/(png|jpeg|gif|webp|avif)$/.test(mimeType);
const iconOf = (mimeType: string) =>
  /zip|tar|compressed/.test(mimeType) ? FileArchive : mimeType.startsWith("video/") ? FileVideo : /^text\/|pdf|json|xml/.test(mimeType) ? FileText : FileIcon;

async function upload(spaceId: string, file: File): Promise<AgentFile> {
  const form = new FormData();
  form.append("file", file, file.name);
  const res = await fetch(`/api${spacePath(spaceId, "/files")}`, { method: "POST", body: form, credentials: "same-origin" });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? "error", data?.message ?? t("common.errorStatus", { status: res.status }));
  return data.file;
}

interface Chosen {
  key: string;
  name: string;
  mimeType: string;
  size: number;
  /** Shown at once, before it is sent. */
  url: string;
  file: AgentFile | null;
  error: string | null;
}

const chosen = (f: AgentFile): Chosen => ({ key: f.id, name: f.name, mimeType: f.mimeType, size: f.size, url: f.url, file: f, error: null });

/** The files being put to a message or a task: chosen, pasted or dropped, and sent while one goes on writing. */
export function useFiles(spaceId: string, initial: AgentFile[] = []) {
  const [items, setItems] = useState<Chosen[]>(() => initial.map(chosen));
  const [over, setOver] = useState(false);
  const urls = useRef<string[]>([]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  const add = (files: File[]) => {
    const fresh = files.slice(0, AGENT_MAX_FILES - items.length).map((file) => {
      const url = URL.createObjectURL(file);
      urls.current.push(url);
      return { file, item: { key: url, name: file.name, mimeType: file.type, size: file.size, url, file: null, error: null } as Chosen };
    });
    setItems((all) => [...all, ...fresh.map((f) => f.item)]);
    for (const { file, item } of fresh) {
      const set = (part: Partial<Chosen>) => setItems((all) => all.map((x) => (x.key === item.key ? { ...x, ...part } : x)));
      upload(spaceId, file).then(
        (sent) => set({ file: sent }),
        (err: unknown) => set({ error: err instanceof Error ? err.message : String(err) }),
      );
    }
  };
  const taken = (list: FileList | null | undefined) => {
    const files = [...(list ?? [])];
    if (files.length) add(files);
    return files.length > 0;
  };
  return {
    items,
    add,
    remove: (key: string) => setItems((all) => all.filter((x) => x.key !== key)),
    clear: () => setItems([]),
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
        className={`flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md text-sm text-neutral-500 outline-none enabled:hover:bg-neutral-100 enabled:hover:text-neutral-800 focus-visible:ring-2 focus-visible:ring-neutral-400/60 disabled:opacity-50 dark:enabled:hover:bg-neutral-800 dark:enabled:hover:text-neutral-200 ${label ? "px-2" : "w-8"} ${className}`}
      >
        <Paperclip size={16} />
        {label && t("agents.files.add")}
      </button>
    </>
  );
}

/** What goes with it so far. */
export function ChosenFiles({ files, className = "" }: { files: Files; className?: string }) {
  if (!files.items.length) return null;
  return (
    <ul className={`flex flex-wrap gap-2 ${className}`} data-chosen-files>
      {files.items.map((x) => (
        <li key={x.key} className="group relative max-w-full" title={x.error ? t("editor.uploadFailed", { name: x.name, error: x.error }) : x.name}>
          {isPicture(x.mimeType) ? (
            <img
              src={x.url}
              alt={x.name}
              className={`size-16 rounded-lg border object-cover ${x.error ? "border-red-500" : "border-neutral-200 dark:border-neutral-700"} ${x.file ? "" : "opacity-50"}`}
            />
          ) : (
            <span className={x.file ? "" : "opacity-50"}>
              <Card name={x.name} mimeType={x.mimeType} size={x.size} bad={!!x.error} />
            </span>
          )}
          <button
            type="button"
            onClick={() => files.remove(x.key)}
            aria-label={`${t("common.remove")} ${x.name}`}
            className="absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full bg-neutral-700 text-white outline-none hover:bg-neutral-900 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:bg-neutral-600"
          >
            <X size={12} strokeWidth={2.5} />
          </button>
          {x.error && <span className="mt-0.5 block max-w-48 text-xs text-red-600 dark:text-red-400">{x.error}</span>}
        </li>
      ))}
    </ul>
  );
}

function Card({ name, mimeType, size, bad }: { name: string; mimeType: string; size: number; bad?: boolean }) {
  const Icon = iconOf(mimeType);
  return (
    <span
      className={`flex h-16 w-56 max-w-full items-center gap-3 rounded-lg border bg-white px-3 text-left text-sm text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100 ${bad ? "border-red-500" : "border-neutral-200 dark:border-neutral-700"}`}
    >
      <Icon size={20} className="shrink-0 text-neutral-400" />
      <span className="min-w-0">
        <span className="block truncate font-medium">{name}</span>
        <span className="block text-xs text-neutral-500">{formatSize(size)}</span>
      </span>
    </span>
  );
}

/** The files of a message or a task: pictures to look at, the others to open. */
export function FileList({ files, className = "" }: { files: AgentFile[]; className?: string }) {
  if (!files.length) return null;
  const pictures = files.filter((f) => isPicture(f.mimeType));
  const others = files.filter((f) => !isPicture(f.mimeType));
  return (
    <div className={`space-y-2 ${className}`} data-agent-files>
      {pictures.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {pictures.map((f, i) => (
            <button
              key={f.id}
              type="button"
              title={f.name}
              onClick={() =>
                openImageViewer(
                  pictures.map((p) => ({ src: p.url, alt: p.name })),
                  i,
                )
              }
              className="max-w-full overflow-hidden rounded-lg border border-neutral-200 bg-neutral-50 outline-none hover:border-neutral-400 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:border-neutral-700 dark:bg-neutral-800 dark:hover:border-neutral-500"
            >
              <img
                src={f.url}
                alt={f.name}
                loading="lazy"
                className={pictures.length > 1 ? "h-32 max-w-60 object-cover" : "max-h-52 max-w-full object-contain"}
              />
            </button>
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {others.map((f) => (
            <a
              key={f.id}
              href={f.url}
              target="_blank"
              rel="noopener"
              className="max-w-full rounded-lg outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-neutral-400/60"
            >
              <Card name={f.name} mimeType={f.mimeType} size={f.size} />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
