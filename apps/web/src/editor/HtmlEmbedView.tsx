import { useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Code2, ExternalLink, Upload } from "lucide-react";
import { t } from "@nootion/shared";
import { pickFiles, uploadFile } from "./upload";

/**
 * A file of this site (an attached .html) runs without its origin: its scripts can't reach Nootion, its cookies or its
 * API. A page of another site keeps its own origin (it is already apart from this one).
 */
const SANDBOX_FILE = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";
const SANDBOX_SITE = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";
const MIN_HEIGHT = 80;
const MAX_HEIGHT = 2000;

/** Whether `src` is served by this site (an attachment): its content is then shown without the site's origin. */
export function isOwnFile(src: string): boolean {
  try {
    return new URL(src, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

/** Web addresses only: "https://…" or "http://…". */
export function embedUrl(value: string): string | null {
  const v = value.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`;
  try {
    const url = new URL(withScheme);
    return (url.protocol === "https:" || url.protocol === "http:") && url.hostname.includes(".") ? url.href : null;
  } catch {
    return null;
  }
}

/** An HTML page in the page: an attached .html file, or a link to a web page. Empty, it asks for one. */
export function HtmlEmbedView({ node, updateAttributes, deleteNode, editor, extension, selected }: NodeViewProps) {
  const pageId = (extension.options as { pageId: string | null }).pageId;
  const editable = editor.isEditable;
  const src = (node.attrs.src as string | null) ?? "";
  const name = (node.attrs.name as string | null) ?? "";
  const saved = Number(node.attrs.height) || 400;
  const [height, setHeight] = useState(saved);
  useEffect(() => setHeight(saved), [saved]);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const own = !!src && isOwnFile(src);
  // An attached file is read, then given to the frame as its content (served as a download, never as a page).
  const [doc, setDoc] = useState<string | null>(null);
  useEffect(() => {
    if (!own) return;
    let live = true;
    setDoc(null);
    fetch(src, { credentials: "same-origin" })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((text) => live && setDoc(text))
      .catch((e: Error) => live && setError(t("html.failed", { error: e.message })));
    return () => {
      live = false;
    };
  }, [src, own]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const url = embedUrl(value);
    if (!url) return setError(t("html.invalid"));
    updateAttributes({ src: url, name: null });
  }

  async function upload() {
    if (!pageId) return;
    const [file] = await pickFiles(".html,.htm,text/html");
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const up = await uploadFile(pageId, file);
      updateAttributes({ src: up.url, name: up.filename });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  }

  // The bar under the frame changes its height; kept once let go.
  const drag = useRef<{ y: number; h: number } | null>(null);
  const onResizeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, h: height };
  };
  const onResizeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    setHeight(Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, drag.current.h + e.clientY - drag.current.y))));
  };
  const onResizeUp = () => {
    if (!drag.current) return;
    drag.current = null;
    updateAttributes({ height });
  };

  if (src) {
    const label = name || (own ? t("html.title") : src.replace(/^https?:\/\//, ""));
    return (
      <NodeViewWrapper className="html-embed my-2" contentEditable={false} data-html-embed="">
        <div className={`overflow-hidden rounded-lg border border-neutral-200 dark:border-neutral-800 ${selected ? "ring-2 ring-blue-400" : ""}`}>
          <div className="flex items-center gap-2 border-b border-neutral-200 bg-neutral-50 px-2 py-1 text-xs text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900">
            <Code2 size={13} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate" title={src}>
              {label}
            </span>
            {!own && (
              <a
                href={src}
                target="_blank"
                rel="noopener noreferrer nofollow"
                title={t("html.open")}
                aria-label={t("html.open")}
                className="rounded p-0.5 hover:bg-neutral-200 dark:hover:bg-neutral-800"
              >
                <ExternalLink size={13} />
              </a>
            )}
          </div>
          {error ? (
            <p className="p-3 text-sm text-red-600">{error}</p>
          ) : own && doc === null ? (
            <div style={{ height }} className="animate-pulse bg-neutral-100 dark:bg-neutral-900" />
          ) : (
            <iframe
              title={label}
              {...(own ? { srcDoc: doc ?? "" } : { src })}
              sandbox={own ? SANDBOX_FILE : SANDBOX_SITE}
              referrerPolicy="strict-origin-when-cross-origin"
              loading="lazy"
              className="block w-full border-0 bg-white"
              // No clicks in the frame while it is resized: the bar keeps the pointer.
              style={{ height, pointerEvents: drag.current ? "none" : undefined }}
            />
          )}
          {editable && (
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label={t("html.resize")}
              title={t("html.resize")}
              onPointerDown={onResizeDown}
              onPointerMove={onResizeMove}
              onPointerUp={onResizeUp}
              onPointerCancel={onResizeUp}
              className="flex h-2.5 cursor-row-resize items-center justify-center bg-neutral-50 hover:bg-neutral-100 dark:bg-neutral-900 dark:hover:bg-neutral-800"
            >
              <span className="h-0.5 w-8 rounded-full bg-neutral-300 dark:bg-neutral-600" />
            </div>
          )}
        </div>
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper className="html-embed my-2" contentEditable={false} data-html-embed="">
      <div
        className={`rounded-lg border border-neutral-200 bg-neutral-50 p-3 dark:border-neutral-800 dark:bg-neutral-900 ${selected ? "ring-2 ring-blue-400" : ""}`}
      >
        {!editable ? (
          <span className="flex items-center gap-2 text-sm text-neutral-500">
            <Code2 size={16} /> {t("html.title")}
          </span>
        ) : (
          <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
            <Code2 size={16} className="shrink-0 text-neutral-500" />
            <input
              autoFocus
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !value) deleteNode();
              }}
              placeholder={t("html.placeholder")}
              aria-label={t("html.placeholder")}
              className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800"
            />
            <button
              type="submit"
              className="rounded-md bg-neutral-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-neutral-700 dark:bg-white dark:text-neutral-900"
            >
              {t("video.embed")}
            </button>
            {pageId && (
              <button
                type="button"
                onClick={upload}
                disabled={uploading}
                className="flex items-center gap-1 rounded-md px-2 py-1.5 text-sm text-neutral-600 hover:bg-neutral-200 disabled:opacity-50 dark:text-neutral-300 dark:hover:bg-neutral-800"
              >
                <Upload size={14} /> {uploading ? t("video.uploading") : t("html.upload")}
              </button>
            )}
          </form>
        )}
        {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
        {editable && <p className="mt-2 text-xs text-neutral-500">{t("html.help")}</p>}
      </div>
    </NodeViewWrapper>
  );
}
