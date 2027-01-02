import { memo, useEffect, useMemo, useRef, useState } from "react";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { PAGE_DB_PREFIX } from "../lib/offline";
import { api, useOnline } from "../lib/api";
import { githubBlockFor } from "./githubAddress";
import { shareRepo } from "./githubShare";
import type { JSONContent } from "@tiptap/core";
import { NodeSelection, type Transaction } from "@tiptap/pm/state";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { Bold, Code, Filter, Italic, Link as LinkIcon, MessageSquarePlus, Radical, Strikethrough, Underline, X } from "lucide-react";
import type { GroupSummary, PageDetail, PageSummary, UserDirectoryEntry } from "@nootion/shared";
import { markSaved } from "../lib/saved";
import { useSession } from "../lib/session";
import { keys, searchRowsToMention, useGroups, useRefreshPages, useUserDirectory } from "../lib/queries";
import { baseExtensions } from "./extensions";
import { createSuggestionExtension } from "./suggestion";
import { mentionItems, slashItems, type CommandContext } from "./commands";
import { insertFiles } from "./upload";
import { copyImage } from "./imageViewer";
import { tell } from "../lib/confirm";
import { handedDoc, offerDoc } from "../lib/handoff";
import { usePlugins } from "../plugins/registry";
import type { ClientPluginInfo } from "@nootion/shared";
import { t } from "@nootion/shared";
import { MobileToolbar } from "./MobileToolbar";
import { SelectionPanels } from "./selectionPanel";
import { PluginSelectionButtons } from "../plugins/SelectionMenus";
import { PagePanels } from "../plugins/PagePanels";
import { TextColorButton } from "./TextColorMenu";
import { TurnIntoButton } from "./TurnIntoMenu";
import { setTableFilter, tableFilter, tableMenuKey, TABLE_FILTER_EVENT, type TableFilterRequest } from "./tableTools";
import { Popover } from "../database/Popover";
import { BlockHandle } from "./BlockHandle";
import { TouchBlockGrip } from "./TouchBlockGrip";
import { BlockShortcuts } from "./blockActions";
import { BlockSelection, BlockSelectionKeys, blockRange } from "./blockSelection";
import { SelectionSync } from "./selectionSync";
import { MoveToPage } from "./moveToPage";
import { BlockFlash, EditTracking, findBlockById, findTaskByRank, flashBlock } from "./blockAttrs";
import { useIsTouch } from "../lib/mobile";
import { useShown } from "../lib/shown";
import { pastedMarkdown } from "../lib/markdownPaste";
import { inlineIfOne } from "./selectionPanel";
import type { CommentThread } from "@nootion/shared";
import { CommentHighlights, selectionAnchor, setCommentHighlights } from "../comments/highlights";
import type { DraftAnchor } from "../comments/CommentsPanel";
import { SkeletonLines } from "../components/Skeleton";
import { DRAG_TYPE, FAVORITE_TYPE } from "../components/PageTree";
import { readDraggedSpace } from "../components/SpaceMove";
import { askText } from "../lib/confirm";
import { markNewPage } from "../lib/newPage";
import { useAsrStatus, useVoiceInput, useVoicePushToTalk } from "../lib/useVoiceInput";
import { VoiceInputButton } from "../components/VoiceInputButton";

/** What the editor needs to show comments: the threads, the open one, and what to do on a click or a new comment. */
export interface EditorComments {
  threads: CommentThread[];
  active: string | null;
  canComment: boolean;
  onOpen: (threadId: string) => void;
  onComment: (draft: DraftAnchor) => void;
}

const COLORS = ["#e11d48", "#ea580c", "#ca8a04", "#16a34a", "#0891b2", "#2563eb", "#7c3aed", "#c026d3"];
export function colorFor(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

function collabUrl(): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/collab`;
}

interface Peer {
  clientId: number;
  name: string;
  color: string;
}

/**
 * Collaborative editor of a page body. Creates one Yjs document and connection per page.
 * The document is also kept in the browser (IndexedDB): the page opens and can be edited offline,
 * and the changes merge with everyone else's when the connection comes back.
 */
/** `onEmpty` hears whether the page has no content yet (to offer templates). */
export const PageEditor = memo(function PageEditor({
  page,
  canEdit,
  onEmpty,
  comments,
}: {
  page: PageDetail;
  canEdit: boolean;
  onEmpty?: (empty: boolean) => void;
  comments?: EditorComments;
}) {
  const [collab, setCollab] = useState<{ doc: Y.Doc; provider: HocuspocusProvider; local: IndexeddbPersistence } | null>(null);
  const plugins = usePlugins();
  useEffect(() => {
    const doc = new Y.Doc();
    const handed = handedDoc(page.id);
    if (handed) Y.applyUpdate(doc, handed);
    const withdraw = offerDoc(page.id, () => Y.encodeStateAsUpdate(doc));
    const local = new IndexeddbPersistence(PAGE_DB_PREFIX + page.id, doc);
    const provider = new HocuspocusProvider({ url: collabUrl(), name: page.id, document: doc, token: "session" });
    setCollab({ doc, provider, local });
    return () => {
      withdraw();
      provider.destroy();
      void local.destroy();
      doc.destroy();
    };
  }, [page.id]);
  // The editor's schema needs the plugins' blocks: without them, their blocks would be dropped from the page.
  if (plugins.isError) return <p className="text-sm text-red-600">{t("editor.pluginsFailed")}</p>;
  if (!collab || !plugins.data) return null;
  return (
    <CollabEditor
      key={page.id}
      page={page}
      canEdit={canEdit}
      onEmpty={onEmpty}
      comments={comments}
      doc={collab.doc}
      provider={collab.provider}
      local={collab.local}
      plugins={plugins.data}
    />
  );
});

function CollabEditor({
  page,
  canEdit,
  onEmpty,
  comments,
  doc,
  provider,
  local,
  plugins,
}: {
  page: PageDetail;
  canEdit: boolean;
  onEmpty?: (empty: boolean) => void;
  comments?: EditorComments;
  doc: Y.Doc;
  provider: HocuspocusProvider;
  local: IndexeddbPersistence;
  plugins: ClientPluginInfo[];
}) {
  const { user } = useSession();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  // "/page" opens the subpage it makes, ready to be named, when the person chose so (read when the command runs).
  const nameNewPages = useRef(true);
  nameNewPages.current = user?.nameNewPages !== false;
  // Loaded ahead, for "@" mentions of people.
  useUserDirectory();
  useGroups(!!user && user.role !== "guest");
  const refreshPages = useRefreshPages();
  const [synced, setSynced] = useState(provider.isSynced);
  const [connected, setConnected] = useState(true);
  const [unsynced, setUnsynced] = useState(0);
  // "Saving…" only when it takes a while (a slow connection): a save is usually too quick to read.
  const [slowSave, setSlowSave] = useState(false);
  const saving = unsynced > 0;
  useEffect(() => {
    if (!saving) return setSlowSave(false);
    const timer = window.setTimeout(() => setSlowSave(true), 1500);
    return () => window.clearTimeout(timer);
  }, [saving]);
  // Shown in the page's top bar: "Saved", then "Edited at 14:32".
  const wasSaving = useRef(false);
  useEffect(() => {
    if (wasSaving.current && !saving) markSaved(page.id, true);
    wasSaving.current = saving;
  }, [saving, page.id]);
  useEffect(() => {
    const onUpdate = (_: Uint8Array, origin: unknown) => {
      if (origin === provider && provider.isSynced) markSaved(page.id, false);
    };
    doc.on("update", onUpdate);
    return () => doc.off("update", onUpdate);
  }, [doc, provider, page.id]);
  // Whether this device already had the page: only then can it be edited before the server answers.
  const [hasLocal, setHasLocal] = useState<boolean | null>(() => doc.getXmlFragment("default").length > 0 || null);
  useEffect(() => {
    void local.whenSynced.then(() => setHasLocal(doc.getXmlFragment("default").length > 0));
  }, [local, doc]);
  const [peers, setPeers] = useState<Peer[]>([]);
  const touch = useIsTouch();
  // The page of a tab kept behind the one shown: its panels and its answers to the whole window wait.
  const shown = useShown();
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  const asr = useAsrStatus();
  const asrEnabledRef = useRef(asr.enabled);
  asrEnabledRef.current = asr.enabled;
  const voiceEditorRef = useRef<Editor | null>(null);
  const voiceRangeRef = useRef<{ from: number; to: number } | null>(null);
  const voice = useVoiceInput({
    onStart: () => {
      const ed = voiceEditorRef.current;
      if (!ed) return;
      ed.commands.focus();
      const { from, to } = ed.state.selection;
      voiceRangeRef.current = { from, to };
    },
    onPartial: (text) => {
      const ed = voiceEditorRef.current;
      if (!ed || !ed.isEditable) return;
      const docSize = ed.state.doc.content.size;
      const cur = voiceRangeRef.current ?? ed.state.selection;
      const from = Math.max(0, Math.min(cur.from, docSize));
      const to = Math.max(from, Math.min(cur.to, docSize));
      ed.view.dispatch(ed.state.tr.insertText(text, from, to).scrollIntoView());
      voiceRangeRef.current = { from, to: from + text.length };
    },
    onFinal: (text) => {
      const ed = voiceEditorRef.current;
      if (!ed || !ed.isEditable) return;
      const docSize = ed.state.doc.content.size;
      const cur = voiceRangeRef.current ?? ed.state.selection;
      const from = Math.max(0, Math.min(cur.from, docSize));
      const to = Math.max(from, Math.min(cur.to, docSize));
      ed.view.dispatch(ed.state.tr.insertText(text, from, to).scrollIntoView());
      const nextPos = from + text.length;
      voiceRangeRef.current = { from: nextPos, to: nextPos };
    },
    onEnd: () => {
      voiceRangeRef.current = null;
    },
    onError: (message) => {
      void tell(message);
    },
  });
  useVoicePushToTalk({
    id: `page:${page.id}`,
    priority: 10,
    enabled: shown && canEdit && asr.enabled,
    isFocused: () => Boolean(voiceEditorRef.current?.isFocused),
    start: () => void voice.start(),
    stop: voice.stop,
  });
  const voiceToggleRef = useRef(voice.toggle);
  voiceToggleRef.current = voice.toggle;

  useEffect(() => {
    const onSynced = () => setSynced(true);
    const onStatus = ({ status }: { status: string }) => setConnected(status === "connected");
    const onAwareness = ({ states }: { states: { clientId: number; user?: { name: string; color: string } }[] }) =>
      setPeers(states.filter((s) => s.clientId !== doc.clientID && s.user).map((s) => ({ clientId: s.clientId, name: s.user!.name, color: s.user!.color })));
    const onUnsynced = ({ number }: { number: number }) => setUnsynced(number);
    provider.on("synced", onSynced);
    provider.on("status", onStatus);
    provider.on("unsyncedChanges", onUnsynced);
    provider.on("awarenessChange", onAwareness);
    return () => {
      provider.off("synced", onSynced);
      provider.off("status", onStatus);
      provider.off("unsyncedChanges", onUnsynced);
      provider.off("awarenessChange", onAwareness);
    };
  }, [provider, doc]);

  const ctx: CommandContext = useMemo(
    () => ({
      pageId: page.id,
      workspaceId: page.workspaceId,
      plugins,
      userId: user?.id ?? null,
      people: () => qc.getQueryData<UserDirectoryEntry[]>(keys.users) ?? [],
      groups: () => qc.getQueryData<GroupSummary[]>(keys.groups) ?? [],
      voiceEnabled: () => asrEnabledRef.current,
      onVoiceInput: () => voiceToggleRef.current(),
      onPageCreated: async (pageId) => {
        await refreshPages();
        if (!pageId || !nameNewPages.current) return;
        // The link to it reaches the server before this page closes.
        for (let i = 0; i < 20 && provider.hasUnsyncedChanges; i++) await new Promise((r) => setTimeout(r, 50));
        markNewPage(pageId);
        navigateRef.current(`/page/${pageId}`);
      },
      searchRows: (query) => searchRowsToMention(qc, query),
      linkablePages: () => {
        const seen = new Map<string, PageSummary>();
        for (const [, data] of qc.getQueriesData<PageSummary[]>({ queryKey: ["pages"] })) data?.forEach((p) => seen.set(p.id, p));
        qc.getQueryData<PageSummary[]>(["shared"])?.forEach((p) => seen.set(p.id, p));
        return [...seen.values()];
      },
    }),
    [page.id, page.workspaceId, qc, refreshPages, plugins, user?.id, provider],
  );

  const editor = useEditor(
    {
      editable: canEdit,
      extensions: [
        ...baseExtensions({ collaborative: true, plugins, pageId: page.id, navigate: (path) => navigateRef.current(path) }),
        Collaboration.configure({ document: doc }),
        CollaborationCaret.configure({ provider, user: { name: user?.name ?? "?", color: colorFor(user?.id ?? "") } }),
        createSuggestionExtension("slashCommands", "/", slashItems(ctx), t("editor.noCommand")),
        createSuggestionExtension("pageMentions", "@", mentionItems(ctx), t("editor.noPage")),
        CommentHighlights.configure({ onOpen: (id) => commentsRef.current?.onOpen(id) }),
        SelectionPanels,
        BlockShortcuts,
        BlockSelection,
        BlockSelectionKeys,
        MoveToPage.configure({ pageId: page.id }),
        SelectionSync,
        BlockFlash,
        EditTracking.configure({ user: user ? { id: user.id, name: user.name } : null }),
      ],
      editorProps: {
        attributes: { class: "nootion-content", "aria-label": t("editor.content") },
        handleDOMEvents: {
          // A selected image is copied as an image (Ctrl+C), to paste anywhere, as in other apps.
          copy: (view, event) => {
            const sel = view.state.selection;
            if (!(sel instanceof NodeSelection) || sel.node.type.name !== "image" || !sel.node.attrs.src) return false;
            event.preventDefault();
            copyImage(sel.node.attrs.src as string).catch(() => tell(t("image.copyFailed")));
            return true;
          },
        },
        handlePaste: (view, event) => {
          const files = Array.from(event.clipboardData?.files ?? []);
          // A GitHub file's or repository's address alone on an empty line: shown there (the file, the repository).
          const block = !files.length && canEdit ? githubBlockFor(event.clipboardData?.getData("text/plain") ?? "") : null;
          const { $from, empty } = view.state.selection;
          if (block && empty && $from.parent.type.name === "paragraph" && !$from.parent.content.size && $from.depth === 1) {
            void shareRepo(page.id, block.attrs.url);
            editorRef
              .current!.chain()
              .insertContentAt({ from: $from.before(), to: $from.after() }, [block, { type: "paragraph" }])
              .run();
            return true;
          }
          if (!canEdit) return false;
          if (files.length) {
            void insertFiles(editorRef.current!, page.id, files);
            return true;
          }
          // Markdown (an AI's answer copied from its chat) is drawn; Ctrl+Shift+V pastes it as plain text.
          const plain = (view as unknown as { input?: { shiftKey?: boolean } }).input?.shiftKey === true;
          const markdown = plain || $from.parent.type.spec.code ? null : pastedMarkdown(event.clipboardData);
          if (!markdown) return false;
          void pasteMarkdown(editorRef.current!, markdown);
          return true;
        },
        handleDrop: (view, event, _slice, moved) => {
          // A page dragged from the sidebar or the favorites: a link to it (its icon and title), where it is let go.
          const data = (event as DragEvent).dataTransfer;
          const dragged = data && (data.getData(DRAG_TYPE) || data.getData(FAVORITE_TYPE));
          if (dragged) {
            if (!canEdit || dragged === page.id) return true;
            const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
            const title = readDraggedSpace(data)?.title ?? "";
            const chain = editorRef.current!.chain().focus();
            (at === undefined ? chain : chain.setTextSelection(at)).insertPageLink({ pageId: dragged, title }).run();
            return true;
          }
          const files = Array.from((event as DragEvent).dataTransfer?.files ?? []);
          if (moved || !files.length || !canEdit) return false;
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
          void insertFiles(editorRef.current!, page.id, files, pos);
          return true;
        },
      },
    },
    [doc, provider],
  );
  const editorRef = useMemo(() => ({ current: null as Editor | null }), []);
  editorRef.current = editor;
  // Image blocks offer "Comment" and open their threads from their badge.
  if (editor?.storage.image) {
    editor.storage.image.onComment = comments?.canComment ? (pos) => commentsRef.current && commentBlock(editor, pos, commentsRef.current) : null;
    editor.storage.image.openThread = comments ? (id) => commentsRef.current?.onOpen(id) : null;
  }

  if (editor?.storage.githubRepo) {
    editor.storage.githubRepo.named = (name) => {
      if (page.title.trim()) return;
      void api(`/pages/${page.id}`, { method: "PATCH", body: { title: name } }).then(() => qc.invalidateQueries({ queryKey: keys.page(page.id) }));
    };
  }

  // Offline, a page never opened on this device can't be edited: typing into an empty copy would duplicate its content
  // once merged with the server's.
  const online = useOnline();
  const editable = canEdit && (online || synced || hasLocal !== false);
  // Nothing to show yet (the server hasn't answered, and this device doesn't have the page): its lines to come.
  const waiting = !synced && hasLocal !== true && connected;
  // A plugin shows its own view of the page (a translation) in place of it.
  const [pluginView, setPluginView] = useState(false);
  voiceEditorRef.current = editor;
  useEffect(() => {
    editor?.setEditable(editable);
  }, [editor, editable]);

  // Highlights follow the threads, and wait for the server's copy, where their passages are.
  const threads = comments?.threads;
  const active = comments?.active ?? null;
  useEffect(() => {
    if (editor && synced) setCommentHighlights(editor, { threads: threads ?? [], active });
  }, [editor, synced, threads, active]);
  useEffect(() => {
    if (active) editor?.view.dom.querySelector(`[data-comment-thread="${active}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [editor, active]);

  // A link to a block ("#block-…", or "#task-3" for the fourth to-do, from "Tasks"): the page scrolls to it once the
  // server's copy is in, and shows it for a moment.
  const { hash } = useLocation();
  useEffect(() => {
    const id = /^#block-([\w-]+)$/.exec(hash)?.[1];
    const task = /^#task-(\d+)$/.exec(hash)?.[1];
    if (!editor || !synced || (!id && task === undefined)) return;
    const pos = id ? findBlockById(editor.state.doc, id) : findTaskByRank(editor.state.doc, Number(task));
    if (pos !== null) return flashBlock(editor, pos);
  }, [editor, synced, hash]);

  useEffect(() => {
    if (!editor || !onEmpty) return;
    // Only once the server's copy is in: a page still loading looks empty.
    const report = () => synced && onEmpty(editor.isEmpty);
    report();
    editor.on("update", report);
    return () => {
      editor.off("update", report);
    };
  }, [editor, onEmpty, synced]);

  return (
    <div>
      <div className="mb-2 flex h-6 items-center justify-end gap-2 text-xs text-neutral-400">
        {editor && canEdit && !touch && asr.enabled && (
          <VoiceInputButton
            size="sm"
            state={voice.state}
            onClick={voice.toggle}
            data-editor-voice=""
          />
        )}
        {peers.map((p) => (
          <span
            key={p.clientId}
            className="flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-semibold text-white"
            style={{ background: p.color }}
            title={t("editor.presence", { name: p.name })}
          >
            {p.name.slice(0, 1).toUpperCase()}
          </span>
        ))}
        {!connected ? (
          <span className="text-amber-600" title={hasLocal || synced ? t("editor.offlineHelp") : undefined}>
            {hasLocal || synced ? t("editor.offline") : t("editor.offlineNotSaved")}
          </span>
        ) : !synced ? (
          <span>{t("common.loading")}</span>
        ) : slowSave ? (
          <span>{t("editor.saving")}</span>
        ) : null}
      </div>
      {/* On touch screens, formatting is in the bar above the keyboard, away from the system's selection menu. */}
      {editor && canEdit && !touch && (
        <FormatMenu editor={editor} pageId={page.id} onComment={comments?.canComment ? () => startComment(editor, comments) : undefined} />
      )}
      {/* People who may only comment, and phones, get a menu with just "Comment". */}
      {editor && comments?.canComment && (touch || !canEdit) && <CommentMenu editor={editor} onComment={() => startComment(editor, comments)} />}
      {editor && canEdit && touch && (
        <MobileToolbar
          editor={editor}
          pageId={page.id}
          voice={{ enabled: asr.enabled, state: voice.state, onToggle: voice.toggle }}
        />
      )}
      {/* Round buttons of plugins at the bottom right (the AI assistant's chat…). */}
      {editor && shown && (
        <PagePanels editor={editor} pageId={page.id} title={page.title} canEdit={canEdit} touch={touch} ready={!waiting} onView={setPluginView} />
      )}
      {editor && canEdit && <TableMenu editor={editor} />}
      {editor && shown && <TableFilterField editor={editor} />}
      {editor && editable && !touch && (
        <BlockHandle
          editor={editor}
          pageId={page.id}
          onComment={comments?.canComment ? () => startComment(editor, comments) : undefined}
          personName={(id) => qc.getQueryData<UserDirectoryEntry[]>(keys.users)?.find((u) => u.id === id)?.name}
        />
      )}
      {editor && editable && touch && <TouchBlockGrip editor={editor} />}
      {waiting && <SkeletonLines count={5} className="pt-1" />}
      {/* Shown once its content is there, fading in (the animation plays again when it stops being hidden). */}
      <EditorContent editor={editor} className={waiting || pluginView ? "hidden" : "nt-fade"} />
    </div>
  );
}

/** Draws a pasted Markdown text where it was pasted (read by the server); as plain text when it can't be read. */
async function pasteMarkdown(editor: Editor, markdown: string) {
  let { from, to } = editor.state.selection;
  const follow = ({ transaction: tr }: { transaction: Transaction }) => {
    from = tr.mapping.map(from, -1);
    to = Math.max(from, tr.mapping.map(to, 1));
  };
  editor.on("transaction", follow);
  let blocks: JSONContent[] = [];
  try {
    blocks = (await api<{ content: JSONContent[] }>("/pages/markdown", { method: "POST", body: { markdown } })).content;
  } catch {
    // Offline…: the text itself, below.
  } finally {
    editor.off("transaction", follow);
  }
  if (editor.isDestroyed) return;
  const content = inlineIfOne(blocks);
  if (blocks.length && editor.chain().focus().insertContentAt({ from, to }, content).scrollIntoView().run()) return;
  editor.commands.setTextSelection({ from, to });
  editor.view.pasteText(markdown);
}

function startComment(editor: Editor, comments: EditorComments) {
  const draft = selectionAnchor(editor);
  if (draft) comments.onComment(draft);
}

/** A comment on a whole block without text (an image): the block is picked, and named in the comment. */
function commentBlock(editor: Editor, pos: number, comments: EditorComments) {
  editor.chain().setNodeSelection(pos).run();
  const draft = selectionAnchor(editor);
  if (!draft) return;
  const caption = String(editor.state.doc.nodeAt(pos)?.attrs.caption ?? "").trim();
  comments.onComment({ ...draft, quote: caption ? `${t("image.quote")} · ${caption}` : t("image.quote") });
}

const bubbleShown = ({ editor: e, from, to }: { editor: Editor; from: number; to: number }) =>
  from !== to &&
  !(e.state.selection instanceof NodeSelection) &&
  !blockRange(e.state.selection) &&
  !e.isActive("image") &&
  !e.isActive("fileAttachment") &&
  !e.isActive("pageLink");

function CommentMenu({ editor, onComment }: { editor: Editor; onComment: () => void }) {
  return (
    <BubbleMenu
      editor={editor}
      shouldShow={bubbleShown}
      className="nt-pop-up flex items-center rounded-lg border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
    >
      <button
        className="flex items-center gap-1.5 rounded px-2 py-1 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
        onClick={onComment}
        data-comment-button
      >
        <MessageSquarePlus size={15} /> {t("comments.comment")}
      </button>
    </BubbleMenu>
  );
}

function FormatMenu({ editor, pageId, onComment }: { editor: Editor; pageId: string; onComment?: () => void }) {
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      underline: e.isActive("underline"),
      strike: e.isActive("strike"),
      code: e.isActive("code"),
      link: e.isActive("link"),
      math: hasEquation(e),
    }),
  });
  const btn = (active: boolean) => `rounded p-1.5 ${active ? "bg-neutral-200 dark:bg-neutral-700" : "hover:bg-neutral-100 dark:hover:bg-neutral-800"}`;
  return (
    <BubbleMenu
      editor={editor}
      shouldShow={bubbleShown}
      // Kept inside the page, not under the sidebar, when the selection is near its left edge.
      options={{ shift: { padding: 8, boundary: editor.view.dom.closest("main") ?? "clippingAncestors" } }}
      className="nt-pop-up flex items-center gap-0.5 rounded-lg border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
    >
      <TurnIntoButton editor={editor} />
      <button className={btn(state.bold)} onClick={() => editor.chain().focus().toggleBold().run()} title={t("editor.bold")}>
        <Bold size={15} />
      </button>
      <button className={btn(state.italic)} onClick={() => editor.chain().focus().toggleItalic().run()} title={t("editor.italic")}>
        <Italic size={15} />
      </button>
      <button className={btn(state.underline)} onClick={() => editor.chain().focus().toggleUnderline().run()} title={t("editor.underline")}>
        <Underline size={15} />
      </button>
      <button className={btn(state.strike)} onClick={() => editor.chain().focus().toggleStrike().run()} title={t("editor.strike")}>
        <Strikethrough size={15} />
      </button>
      <button className={btn(state.code)} onClick={() => editor.chain().focus().toggleCode().run()} title={t("editor.code")}>
        <Code size={15} />
      </button>
      <button
        className={btn(state.math)}
        aria-pressed={state.math}
        onClick={() => editor.chain().focus().selectionToMathInline().run()}
        title={t("editor.equation")}
        data-testid="equation-button"
      >
        <Radical size={15} />
      </button>
      <TextColorButton editor={editor} />
      <button
        className={btn(state.link)}
        title={t("editor.link")}
        onClick={() => {
          if (state.link) return editor.chain().focus().unsetLink().run();
          void askText(t("editor.linkPrompt")).then((url) => {
            if (url)
              editor
                .chain()
                .focus()
                .setLink({ href: /^[a-z]+:/i.test(url) ? url : `https://${url}` })
                .run();
          });
        }}
      >
        <LinkIcon size={15} />
      </button>
      {onComment && (
        <>
          <span className="mx-0.5 h-5 w-px bg-neutral-200 dark:bg-neutral-700" />
          <button
            className="flex items-center gap-1 rounded px-1.5 py-1.5 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
            onClick={onComment}
            title={t("comments.comment")}
            data-comment-button
          >
            <MessageSquarePlus size={15} />
          </button>
        </>
      )}
      {/* Entries that plugins add (the AI assistant…). */}
      <PluginSelectionButtons editor={editor} pageId={pageId} />
    </BubbleMenu>
  );
}

function TableMenu({ editor }: { editor: Editor }) {
  const b = "flex items-center gap-1 rounded px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-800";
  const sep = <span className="mx-0.5 h-4 w-px bg-neutral-200 dark:bg-neutral-700" />;
  return (
    <BubbleMenu
      editor={editor}
      pluginKey={tableMenuKey}
      shouldShow={({ editor: e }) => e.isEditable && e.isActive("table")}
      // Under the table the caret is in (above it is the formatting menu's place).
      getReferencedVirtualElement={() => {
        const dom = tableElement(editor);
        return dom ? { getBoundingClientRect: () => dom.getBoundingClientRect(), getClientRects: () => dom.getClientRects() } : null;
      }}
      options={{ placement: "bottom-start", offset: 6, flip: false, shift: { padding: 8, boundary: editor.view.dom.closest("main") ?? "clippingAncestors" } }}
      className="nt-pop-up z-20 flex max-w-[min(34rem,calc(100vw-1rem))] flex-wrap items-center gap-0.5 rounded-lg border border-neutral-200 bg-white p-1 text-xs shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
    >
      <button className={b} onClick={() => editor.chain().focus().addRowAfter().run()}>
        + {t("editor.row")}
      </button>
      <button className={b} onClick={() => editor.chain().focus().addColumnAfter().run()}>
        + {t("editor.column")}
      </button>
      <button className={b} onClick={() => editor.chain().focus().deleteRow().run()}>
        − {t("editor.row")}
      </button>
      <button className={b} onClick={() => editor.chain().focus().deleteColumn().run()}>
        − {t("editor.column")}
      </button>
      <button className={b} onClick={() => editor.chain().focus().toggleHeaderRow().run()}>
        {t("editor.header")}
      </button>
      {sep}
      <button className={`${b} text-red-600`} onClick={() => editor.chain().focus().deleteTable().run()}>
        {t("editor.deleteTable")}
      </button>
    </BubbleMenu>
  );
}

/** The field of a header's filter button (tableTools.ts): the rows whose cell contains the text stay shown. */
function TableFilterField({ editor }: { editor: Editor }) {
  const [at, setAt] = useState<TableFilterRequest | null>(null);
  useEffect(() => {
    const open = (e: Event) => setAt((e as CustomEvent<TableFilterRequest>).detail);
    window.addEventListener(TABLE_FILTER_EVENT, open);
    return () => window.removeEventListener(TABLE_FILTER_EVENT, open);
  }, []);
  const filter = useEditorState({ editor, selector: ({ editor: e }) => (at ? tableFilter(e.state, at.pos) : null) });
  if (!at) return null;
  const text = filter?.col === at.col ? filter.text : "";
  return (
    <Popover anchor={at.anchor} onClose={() => setAt(null)} width={240}>
      <div className="flex items-center gap-1.5 p-1.5">
        <Filter size={14} className="shrink-0 text-neutral-500" />
        <input
          autoFocus
          value={text}
          onChange={(e) => setTableFilter(editor.view, at.pos, at.col, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "Escape") {
              e.preventDefault();
              setAt(null);
            }
          }}
          placeholder={t("table.filterPlaceholder")}
          aria-label={t("table.filter")}
          className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-none"
        />
        {text && (
          <button
            className="rounded p-0.5 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            title={t("table.clearFilter")}
            aria-label={t("table.clearFilter")}
            onClick={() => setTableFilter(editor.view, at.pos, at.col, "")}
          >
            <X size={13} />
          </button>
        )}
      </div>
    </Popover>
  );
}

/** Equations among the selected text: the equation button turns them back into text. */
function hasEquation(editor: Editor): boolean {
  const { from, to, empty } = editor.state.selection;
  let found = false;
  if (!empty) editor.state.doc.nodesBetween(from, to, (n) => !(found ||= n.type.name === "mathInline"));
  return found;
}

/** The element of the table the caret is in. */
function tableElement(editor: Editor): HTMLElement | null {
  const { $from } = editor.state.selection;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name !== "table") continue;
    const dom = editor.view.nodeDOM($from.before(d));
    // The table itself, not its wrapper (with its margins).
    return dom instanceof HTMLElement ? (dom.querySelector("table") ?? dom) : null;
  }
  return null;
}
