import { useMemo, useRef, useState, type DragEvent } from "react";
import {
  ArchiveRestore,
  BookOpen,
  ChevronRight,
  Download,
  File,
  FileCode2,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSymlink,
  Image as ImageIcon,
  Pencil,
  Trash2,
  Upload,
} from "lucide-react";
import { latexPath, t, type LatexFile } from "@nootion/shared";
import { Button } from "../ui/button";
import { ask } from "../lib/confirm";
import { latexExportUrl } from "./api";
import { baseName, buildLatexTree, isBibFile, isImageFile, isTexFile, joinLatexPath, parentDir, type LatexTreeNode } from "./tree";

const TREE_DRAG_TYPE = "application/x-nootion-latex-path";

interface LatexFileTreeProps {
  pageId: string;
  files: LatexFile[];
  mainFile: string;
  selectedPath: string | null;
  dirtyPaths: ReadonlySet<string>;
  canEdit: boolean;
  onSelect: (path: string) => void;
  onCreateFile: (path: string) => Promise<void>;
  onCreateFolder: (path: string) => Promise<void>;
  onRenameOrMove: (from: string, to: string) => Promise<void>;
  onDelete: (path: string) => Promise<void>;
  onUploadFiles: (files: File[], targetDir: string) => Promise<void>;
  onImportZip: (file: File, replace: boolean) => Promise<void>;
}

type PendingCreate = { kind: "file" | "folder"; dir: string };
type PendingEdit = { mode: "rename" | "move"; path: string };

export function LatexFileTree({
  pageId,
  files,
  mainFile,
  selectedPath,
  dirtyPaths,
  canEdit,
  onSelect,
  onCreateFile,
  onCreateFolder,
  onRenameOrMove,
  onDelete,
  onUploadFiles,
  onImportZip,
}: LatexFileTreeProps) {
  const tree = useMemo(() => buildLatexTree(files), [files]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [creating, setCreating] = useState<PendingCreate | null>(null);
  const [createValue, setCreateValue] = useState("");
  const [editing, setEditing] = useState<PendingEdit | null>(null);
  const [editValue, setEditValue] = useState("");
  const [pendingZip, setPendingZip] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [rootDrop, setRootDrop] = useState(false);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);

  const selectedEntry = useMemo(() => files.find((f) => f.path === selectedPath) ?? null, [files, selectedPath]);
  const activeDir = selectedEntry ? (selectedEntry.kind === "folder" ? selectedEntry.path : parentDir(selectedEntry.path)) : "";

  const toggleFolder = (folderPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(folderPath)) next.add(folderPath);
      return next;
    });
  };

  const openFolder = (folderPath: string) => {
    if (!folderPath) return;
    setExpanded((prev) => {
      if (prev.has(folderPath)) return prev;
      const next = new Set(prev);
      const parts = folderPath.split("/");
      for (let i = 1; i <= parts.length; i++) next.add(parts.slice(0, i).join("/"));
      return next;
    });
  };

  const startCreate = (kind: "file" | "folder", dir = activeDir) => {
    openFolder(dir);
    setEditing(null);
    setCreating({ kind, dir });
    setCreateValue(kind === "file" ? "section.tex" : "figures");
  };

  const submitCreate = async () => {
    if (!creating) return;
    const raw = joinLatexPath(creating.dir, createValue.trim());
    const valid = latexPath(raw);
    if (!valid) return;
    setBusy(true);
    try {
      if (creating.kind === "file") await onCreateFile(valid);
      else await onCreateFolder(valid);
      setCreating(null);
      setCreateValue("");
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (mode: "rename" | "move", path: string) => {
    setCreating(null);
    setEditing({ mode, path });
    setEditValue(mode === "rename" ? baseName(path) : path);
  };

  const submitEdit = async () => {
    if (!editing) return;
    const trimmed = editValue.trim();
    if (!trimmed) {
      setEditing(null);
      return;
    }
    const targetRaw = editing.mode === "rename" ? joinLatexPath(parentDir(editing.path), trimmed) : trimmed;
    const valid = latexPath(targetRaw);
    if (!valid || valid === editing.path) {
      setEditing(null);
      return;
    }
    setBusy(true);
    try {
      await onRenameOrMove(editing.path, valid);
      setEditing(null);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (node: LatexTreeNode) => {
    const confirmed = await ask(t("latex.deleteConfirm", { path: node.path }));
    if (!confirmed) return;
    setBusy(true);
    try {
      await onDelete(node.path);
    } finally {
      setBusy(false);
    }
  };

  const handleZipChoice = async (replace: boolean) => {
    if (!pendingZip) return;
    setBusy(true);
    try {
      await onImportZip(pendingZip, replace);
      setPendingZip(null);
    } finally {
      setBusy(false);
    }
  };

  const handleRootDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setRootDrop(false);
    if (!canEdit) return;
    const draggedPath = e.dataTransfer.getData(TREE_DRAG_TYPE);
    if (draggedPath) {
      const target = baseName(draggedPath);
      if (target !== draggedPath) await onRenameOrMove(draggedPath, target);
      return;
    }
    if (e.dataTransfer.files.length) {
      await onUploadFiles(Array.from(e.dataTransfer.files), "");
    }
  };

  const iconBtn =
    "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-dim transition-colors hover:bg-fill hover:text-ink disabled:opacity-40";

  return (
    <div
      className="flex h-full min-w-0 flex-col bg-card"
      data-latex-file-tree
      onDragOver={(e) => {
        if (!canEdit) return;
        if (e.dataTransfer.types.includes(TREE_DRAG_TYPE) || e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setRootDrop(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setRootDrop(false);
      }}
      onDrop={(e) => void handleRootDrop(e)}
    >
      <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-line px-2">
        <span className="min-w-0 truncate text-xs font-medium text-dim">{t("latex.files")}</span>
        <div className="flex shrink-0 items-center gap-0.5">
          {canEdit && (
            <>
              <button
                type="button"
                className={iconBtn}
                onClick={() => startCreate("file")}
                title={t("latex.newFile")}
                aria-label={t("latex.newFile")}
                disabled={busy}
                data-latex-new-file
              >
                <FilePlus className="size-4" />
              </button>
              <button
                type="button"
                className={iconBtn}
                onClick={() => startCreate("folder")}
                title={t("latex.newFolder")}
                aria-label={t("latex.newFolder")}
                disabled={busy}
                data-latex-new-folder
              >
                <FolderPlus className="size-4" />
              </button>
              <button
                type="button"
                className={iconBtn}
                onClick={() => uploadInputRef.current?.click()}
                title={t("latex.uploadAsset")}
                aria-label={t("latex.uploadAsset")}
                disabled={busy}
                data-latex-upload
              >
                <Upload className="size-4" />
              </button>
              <button
                type="button"
                className={iconBtn}
                onClick={() => zipInputRef.current?.click()}
                title={t("latex.importZip")}
                aria-label={t("latex.importZip")}
                disabled={busy}
                data-latex-import-zip
              >
                <ArchiveRestore className="size-4" />
              </button>
            </>
          )}
          <a
            href={latexExportUrl(pageId)}
            download
            className={iconBtn}
            title={t("latex.exportZip")}
            aria-label={t("latex.exportZip")}
            data-latex-export-zip
          >
            <Download className="size-4" />
          </a>
        </div>
      </div>

      <input
        ref={uploadInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = "";
          if (picked.length) void onUploadFiles(picked, activeDir);
        }}
      />
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files?.[0] ?? null;
          e.target.value = "";
          if (picked) setPendingZip(picked);
        }}
      />

      {pendingZip && (
        <div className="border-b border-line bg-canvas p-2" data-latex-zip-confirm>
          <p className="truncate text-xs font-medium text-ink" title={pendingZip.name}>
            {pendingZip.name}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void handleZipChoice(false)}>
              {t("latex.importMerge")}
            </Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void handleZipChoice(true)}>
              {t("latex.importReplace")}
            </Button>
            <Button size="sm" variant="plain" disabled={busy} onClick={() => setPendingZip(null)}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      )}

      {creating && (
        <form
          className="flex items-center gap-1 border-b border-line bg-canvas px-2 py-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void submitCreate();
          }}
        >
          <input
            autoFocus
            value={createValue}
            onChange={(e) => setCreateValue(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setCreating(null)}
            placeholder={creating.kind === "file" ? t("latex.fileNamePlaceholder") : t("latex.folderNamePlaceholder")}
            aria-label={creating.kind === "file" ? t("latex.newFile") : t("latex.newFolder")}
            className="h-7 min-w-0 flex-1 rounded-md border border-accent bg-card px-2 text-xs text-ink outline-none"
            data-latex-create-input
          />
          <Button type="submit" size="sm" variant="primary" disabled={busy} className="h-7 px-2 text-xs">
            {t("common.create")}
          </Button>
        </form>
      )}

      <div className={`ag-scroll flex-1 overflow-y-auto p-1.5 ${rootDrop ? "bg-fill" : ""}`}>
        {tree.length === 0 ? (
          <p className="px-2 py-4 text-center text-xs text-dim">{t("latex.emptyFiles")}</p>
        ) : (
          <ul className="space-y-0.5" role="tree" aria-label={t("latex.files")}>
            {tree.map((node) => (
              <FileTreeRow
                key={node.path}
                node={node}
                depth={0}
                mainFile={mainFile}
                selectedPath={selectedPath}
                dirtyPaths={dirtyPaths}
                expanded={expanded}
                editing={editing}
                editValue={editValue}
                canEdit={canEdit}
                busy={busy}
                onToggle={toggleFolder}
                onSelect={onSelect}
                onStartEdit={startEdit}
                onChangeEdit={setEditValue}
                onSubmitEdit={submitEdit}
                onCancelEdit={() => setEditing(null)}
                onDelete={handleDelete}
                onDropToFolder={async (sourcePath, targetDir) => {
                  const dest = joinLatexPath(targetDir, baseName(sourcePath));
                  if (dest !== sourcePath && !dest.startsWith(`${sourcePath}/`)) {
                    await onRenameOrMove(sourcePath, dest);
                  }
                }}
                onDropExternalToFolder={async (dropped, targetDir) => {
                  await onUploadFiles(dropped, targetDir);
                }}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function FileIcon({ node, open }: { node: LatexTreeNode; open: boolean }) {
  if (node.kind === "folder") return open ? <FolderOpen className="size-4 shrink-0 text-dim" /> : <Folder className="size-4 shrink-0 text-dim" />;
  if (node.file && isImageFile(node.file)) return <ImageIcon className="size-4 shrink-0 text-dim" />;
  if (isTexFile(node.path)) return <FileCode2 className="size-4 shrink-0 text-dim" />;
  if (isBibFile(node.path)) return <BookOpen className="size-4 shrink-0 text-dim" />;
  return <File className="size-4 shrink-0 text-dim" />;
}

function FileTreeRow({
  node,
  depth,
  mainFile,
  selectedPath,
  dirtyPaths,
  expanded,
  editing,
  editValue,
  canEdit,
  busy,
  onToggle,
  onSelect,
  onStartEdit,
  onChangeEdit,
  onSubmitEdit,
  onCancelEdit,
  onDelete,
  onDropToFolder,
  onDropExternalToFolder,
}: {
  node: LatexTreeNode;
  depth: number;
  mainFile: string;
  selectedPath: string | null;
  dirtyPaths: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  editing: PendingEdit | null;
  editValue: string;
  canEdit: boolean;
  busy: boolean;
  onToggle: (path: string) => void;
  onSelect: (path: string) => void;
  onStartEdit: (mode: "rename" | "move", path: string) => void;
  onChangeEdit: (value: string) => void;
  onSubmitEdit: () => Promise<void>;
  onCancelEdit: () => void;
  onDelete: (node: LatexTreeNode) => Promise<void>;
  onDropToFolder: (sourcePath: string, targetDir: string) => Promise<void>;
  onDropExternalToFolder: (files: File[], targetDir: string) => Promise<void>;
}) {
  const [dragOver, setDragOver] = useState(false);
  const isFolder = node.kind === "folder";
  const isOpen = isFolder && expanded.has(node.path);
  const isSelected = selectedPath === node.path;
  const isEditing = editing?.path === node.path;
  const isMain = node.path === mainFile;
  const isDirty = dirtyPaths.has(node.path);

  return (
    <li role="treeitem" aria-expanded={isFolder ? isOpen : undefined} aria-selected={isSelected}>
      <div
        className={`group flex h-8 items-center gap-1 rounded-md px-1.5 text-sm transition-colors ${
          dragOver ? "bg-fill-hover" : isSelected ? "bg-fill font-medium text-ink" : "text-ink hover:bg-fill"
        }`}
        style={{ paddingLeft: `${depth * 14 + 6}px` }}
        draggable={canEdit && !isEditing}
        onDragStart={(e) => {
          e.dataTransfer.setData(TREE_DRAG_TYPE, node.path);
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(e) => {
          if (!canEdit || !isFolder) return;
          if (e.dataTransfer.types.includes(TREE_DRAG_TYPE) || e.dataTransfer.types.includes("Files")) {
            e.preventDefault();
            e.stopPropagation();
            setDragOver(true);
          }
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          if (!canEdit || !isFolder) return;
          e.preventDefault();
          e.stopPropagation();
          setDragOver(false);
          const draggedPath = e.dataTransfer.getData(TREE_DRAG_TYPE);
          if (draggedPath) void onDropToFolder(draggedPath, node.path);
          else if (e.dataTransfer.files.length) void onDropExternalToFolder(Array.from(e.dataTransfer.files), node.path);
        }}
        data-latex-file-row={node.path}
      >
        {isFolder ? (
          <button
            type="button"
            onClick={() => onToggle(node.path)}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-dim hover:bg-fill-hover"
            aria-label={isOpen ? t("tree.collapse") : t("tree.expand")}
          >
            <ChevronRight className={`size-3.5 transition-transform ${isOpen ? "rotate-90" : ""}`} />
          </button>
        ) : (
          <span className="w-5 shrink-0" aria-hidden />
        )}

        {isEditing ? (
          <form
            className="flex min-w-0 flex-1 items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              void onSubmitEdit();
            }}
          >
            <input
              autoFocus
              value={editValue}
              onChange={(e) => onChangeEdit(e.target.value)}
              onBlur={() => void onSubmitEdit()}
              onKeyDown={(e) => e.key === "Escape" && onCancelEdit()}
              aria-label={editing.mode === "rename" ? t("common.rename") : t("latex.moveFile")}
              className="h-6 min-w-0 flex-1 rounded border border-accent bg-card px-1.5 text-xs text-ink outline-none"
              data-latex-rename-input
            />
          </form>
        ) : (
          <button
            type="button"
            onClick={() => (isFolder ? onToggle(node.path) : onSelect(node.path))}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            title={node.path}
          >
            <FileIcon node={node} open={isOpen} />
            <span className="min-w-0 flex-1 truncate text-xs">{node.name}</span>
            {isMain && (
              <span className="shrink-0 rounded bg-fill px-1.5 py-0.5 text-xs font-medium text-dim">
                {t("latex.mainBadge")}
              </span>
            )}
            {isDirty && <span className="size-1.5 shrink-0 rounded-full bg-accent" title={t("latex.unsaved")} />}
          </button>
        )}

        {canEdit && !isEditing && (
          <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex touch:flex">
            <button
              type="button"
              disabled={busy}
              onClick={() => onStartEdit("rename", node.path)}
              className="flex h-6 w-6 items-center justify-center rounded text-dim hover:bg-fill-hover hover:text-ink"
              title={t("common.rename")}
              aria-label={t("common.rename")}
            >
              <Pencil className="size-3.5" />
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => onStartEdit("move", node.path)}
              className="flex h-6 w-6 items-center justify-center rounded text-dim hover:bg-fill-hover hover:text-ink"
              title={t("latex.moveFile")}
              aria-label={t("latex.moveFile")}
            >
              <FolderSymlink className="size-3.5" />
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onDelete(node)}
              className="flex h-6 w-6 items-center justify-center rounded text-dim hover:bg-fill-hover hover:text-bad"
              title={t("common.delete")}
              aria-label={t("common.delete")}
            >
              <Trash2 className="size-3.5" />
            </button>
          </div>
        )}
      </div>

      {isFolder && isOpen && node.children.length > 0 && (
        <ul className="space-y-0.5" role="group">
          {node.children.map((child) => (
            <FileTreeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              mainFile={mainFile}
              selectedPath={selectedPath}
              dirtyPaths={dirtyPaths}
              expanded={expanded}
              editing={editing}
              editValue={editValue}
              canEdit={canEdit}
              busy={busy}
              onToggle={onToggle}
              onSelect={onSelect}
              onStartEdit={onStartEdit}
              onChangeEdit={onChangeEdit}
              onSubmitEdit={onSubmitEdit}
              onCancelEdit={onCancelEdit}
              onDelete={onDelete}
              onDropToFolder={onDropToFolder}
              onDropExternalToFolder={onDropExternalToFolder}
            />
          ))}
        </ul>
      )}
    </li>
  );
}
