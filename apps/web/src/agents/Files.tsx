import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { File as FileIcon, FileArchive, FileText, FileVideo, Paperclip, X } from "lucide-react";
import { AGENT_MAX_FILES, t, type AgentFile } from "@nootion/shared";
import { formatSize } from "../lib/size";
import { openImageViewer } from "../editor/imageViewer";
import { ApiError } from "../lib/api";
import { keep, takeKept, useKept } from "../lib/kept";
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

const NONE: Chosen[] = [];
const [textOf, filesOf] = [(draft: string) => `${draft}:text`, (draft: string) => `${draft}:files`];

/**
 * The files being put to a message or a task: chosen, pasted or dropped, and sent while one goes on writing.
 * With `draft`, they stay under that name when the component goes.
 */
export function useFiles(spaceId: string, initial: AgentFile[] = [], draft?: string) {
  const own = useState<Chosen[]>(() => initial.map(chosen));
  const lasting = useKept(filesOf(draft ?? ""), NONE);
  const [items, setItems] = draft ? lasting : own;
  const [over, setOver] = useState(false);
  const urls = useRef<string[]>([]);
  useEffect(() => () => void (draft || urls.current.forEach((u) => URL.revokeObjectURL(u))), [draft]);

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
        (sent) => {
          set({ file: sent, url: sent.url });
          URL.revokeObjectURL(item.url);
        },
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
    clear: () => setItems(() => []),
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
        className={`flex h-9 shrink-0 items-center justify-center gap-2 rounded-lg text-sm text-dim outline-none enabled:hover:bg-fill enabled:hover:text-ink focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 ${label ? "px-3" : "w-9"} ${className}`}
      >
        <Paperclip size={16} />
        {label && t("agents.files.add")}
      </button>
    </>
  );
}

/**
 * What goes with it so far: each picture or file with its name, and the button that takes it away beside it, over nothing.
 * With `preview`, pictures are shown larger, as part of a text.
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
    <ul className={`flex flex-wrap gap-2 ${className}`} data-chosen-files>
      {files.items.map((x) => {
        const picture = isPicture(x.mimeType);
        const Icon = iconOf(x.mimeType);
        const large = preview && picture;
        const says = x.error ? t("editor.uploadFailed", { name: x.name, error: x.error }) : x.name;
        return (
          <li
            key={x.key}
            className={`flex max-w-full overflow-hidden rounded-lg bg-fill ${large ? "w-44 flex-col" : "h-14 w-60 items-center"} ${x.error ? "ring-2 ring-bad ring-inset" : ""}`}
            title={says}
          >
            {picture ? (
              <button
                type="button"
                onClick={() => open(x)}
                aria-label={t("agents.files.open", { name: x.name })}
                className={`shrink-0 overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${large ? "h-28 w-full" : "size-14"} ${x.file ? "" : "opacity-50"}`}
              >
                <img src={x.url} alt={x.name} className="size-full object-cover" />
              </button>
            ) : (
              <span className="flex size-14 shrink-0 items-center justify-center">
                <Icon size={20} className="text-dim" />
              </span>
            )}
            <span className={`flex min-w-0 items-center gap-1 pr-1 pl-2 ${large ? "h-9 w-full" : "flex-1"}`}>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-ink">{x.name}</span>
                {!large && <span className={`block truncate text-xs ${x.error ? "text-bad" : "text-dim"}`}>{x.error ?? formatSize(x.size)}</span>}
              </span>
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
      })}
    </ul>
  );
}

function Card({ name, mimeType, size }: { name: string; mimeType: string; size: number }) {
  const Icon = iconOf(mimeType);
  return (
    <span className="flex h-14 w-60 max-w-full items-center gap-3 rounded-lg bg-fill px-4 text-left text-sm text-ink">
      <Icon size={20} className="shrink-0 text-dim" />
      <span className="min-w-0">
        <span className="block truncate font-medium">{name}</span>
        <span className="block text-xs text-dim">{formatSize(size)}</span>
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
              aria-label={t("agents.files.open", { name: f.name })}
              onClick={() =>
                openImageViewer(
                  pictures.map((p) => ({ src: p.url, alt: p.name })),
                  i,
                )
              }
              className="max-w-full overflow-hidden rounded-lg bg-fill outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-accent"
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
              className="max-w-full rounded-lg outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Card name={f.name} mimeType={f.mimeType} size={f.size} />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
