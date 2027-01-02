import { Annotation, Prec, RangeSetBuilder, type ChangeSpec, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import * as Y from "yjs";

/** Minimal subset of y-protocols Awareness used by HocuspocusProvider and unit tests. */
export interface CollabAwareness {
  clientID: number;
  getStates(): Map<number, Record<string, unknown>>;
  setLocalStateField(field: string, value: unknown): void;
  on(event: "change", fn: () => void): void;
  off(event: "change", fn: () => void): void;
}

export interface CollabPeer {
  clientId: number;
  userId?: string;
  name: string;
  colorIndex: number;
}

interface RemoteCursorState {
  anchor: unknown;
  head: unknown;
}

const LOCAL_ORIGIN = Symbol("latex-cm-yjs-local");
const ySyncAnnotation = Annotation.define<boolean>();
const PEER_PALETTE_SIZE = 6;

/** Deterministic semantic palette slot (0..5) for a user id or name. */
export function peerColorIndex(seed: string): number {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % PEER_PALETTE_SIZE;
}

/** Lists remote collaborators currently present on the same Awareness channel, excluding self tabs and deduplicating by user. */
export function listOnlinePeers(awareness: CollabAwareness, selfUserId?: string): CollabPeer[] {
  const seen = new Map<string, CollabPeer>();
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId === awareness.clientID) continue;
    const user = state?.user as { id?: unknown; name?: unknown; colorIndex?: unknown } | undefined;
    if (!user || typeof user.name !== "string" || !user.name.trim()) continue;
    const userId = typeof user.id === "string" && user.id.trim() ? user.id : undefined;
    if (selfUserId && userId === selfUserId) continue;
    const colorIndex =
      typeof user.colorIndex === "number" && Number.isInteger(user.colorIndex)
        ? ((user.colorIndex % PEER_PALETTE_SIZE) + PEER_PALETTE_SIZE) % PEER_PALETTE_SIZE
        : peerColorIndex(userId ?? user.name);
    const key = userId ? `id:${userId}` : `name:${user.name}`;
    if (!seen.has(key)) {
      seen.set(key, { clientId, userId, name: user.name, colorIndex });
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.clientId - b.clientId);
}

class RemoteCaretWidget extends WidgetType {
  constructor(
    private readonly name: string,
    private readonly colorIndex: number,
  ) {
    super();
  }

  eq(other: RemoteCaretWidget) {
    return other.name === this.name && other.colorIndex === this.colorIndex;
  }

  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-y-caret";
    wrap.dataset.peerColor = String(this.colorIndex);
    wrap.setAttribute("aria-hidden", "true");

    const label = document.createElement("span");
    label.className = "cm-y-caret-label";
    label.textContent = this.name;
    wrap.appendChild(label);
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

function buildRemoteDecorations(view: EditorView, ytext: Y.Text, awareness: CollabAwareness): DecorationSet {
  const doc = ytext.doc;
  if (!doc) return Decoration.none;
  const maxPos = view.state.doc.length;
  const items: { from: number; to: number; deco: Decoration }[] = [];

  for (const [clientId, state] of awareness.getStates()) {
    if (clientId === awareness.clientID) continue;
    const user = state?.user as { name?: unknown; colorIndex?: unknown } | undefined;
    const cursor = state?.cursor as RemoteCursorState | undefined;
    if (!user || typeof user.name !== "string" || !cursor?.anchor || !cursor?.head) continue;
    const colorIndex =
      typeof user.colorIndex === "number" && Number.isInteger(user.colorIndex)
        ? ((user.colorIndex % PEER_PALETTE_SIZE) + PEER_PALETTE_SIZE) % PEER_PALETTE_SIZE
        : peerColorIndex(user.name);

    try {
      const anchorRel = Y.createRelativePositionFromJSON(cursor.anchor);
      const headRel = Y.createRelativePositionFromJSON(cursor.head);
      const anchorAbs = Y.createAbsolutePositionFromRelativePosition(anchorRel, doc);
      const headAbs = Y.createAbsolutePositionFromRelativePosition(headRel, doc);
      if (!anchorAbs || !headAbs || anchorAbs.type !== ytext || headAbs.type !== ytext) continue;

      const anchor = Math.min(Math.max(0, anchorAbs.index), maxPos);
      const head = Math.min(Math.max(0, headAbs.index), maxPos);
      if (anchor !== head) {
        const from = Math.min(anchor, head);
        const to = Math.max(anchor, head);
        items.push({
          from,
          to,
          deco: Decoration.mark({
            class: "cm-y-selection",
            attributes: { "data-peer-color": String(colorIndex) },
          }),
        });
      }
      items.push({
        from: head,
        to: head,
        deco: Decoration.widget({
          widget: new RemoteCaretWidget(user.name, colorIndex),
          side: 1,
        }),
      });
    } catch {
      // Ignore malformed awareness cursor payloads from peers.
    }
  }

  items.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const item of items) builder.add(item.from, item.to, item.deco);
  return builder.finish();
}

/**
 * Lightweight CodeMirror 6 binding for a collaborative Y.Text + Awareness channel:
 * - Two-way incremental text sync between EditorView and Y.Text
 * - Per-user Y.UndoManager scoped to local edits
 * - Remote collaborator cursor carets and selection highlights
 */
export function createYCollabExtension(
  ytext: Y.Text,
  awareness: CollabAwareness | null,
  user: { id?: string; name: string; colorIndex: number },
): Extension {
  const undoManager = new Y.UndoManager(ytext, { trackedOrigins: new Set([LOCAL_ORIGIN]) });

  const syncPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private inUpdate = false;
      private readonly onYText: (event: Y.YTextEvent, tr: Y.Transaction) => void;
      private readonly onAwareness: () => void;

      constructor(private readonly view: EditorView) {
        this.decorations = awareness ? buildRemoteDecorations(view, ytext, awareness) : Decoration.none;

        if (awareness) {
          this.inUpdate = true;
          try {
            awareness.setLocalStateField("user", { name: user.name, colorIndex: user.colorIndex });
            this.publishCursor(view);
          } finally {
            this.inUpdate = false;
          }
        }

        this.onYText = (event, tr) => {
          if (tr.origin === LOCAL_ORIGIN) return;
          const changes: ChangeSpec[] = [];
          let index = 0;
          for (const delta of event.delta) {
            if (typeof delta.retain === "number") {
              index += delta.retain;
            } else if (typeof delta.insert === "string") {
              changes.push({ from: index, to: index, insert: delta.insert });
            } else if (typeof delta.delete === "number") {
              changes.push({ from: index, to: index + delta.delete, insert: "" });
              index += delta.delete;
            }
          }
          if (changes.length) {
            this.view.dispatch({ changes, annotations: ySyncAnnotation.of(true) });
          }
        };
        ytext.observe(this.onYText);

        this.onAwareness = () => {
          if (!awareness || this.inUpdate) return;
          this.decorations = buildRemoteDecorations(this.view, ytext, awareness);
          // Trigger a lightweight view redraw for updated remote carets.
          this.view.dispatch({ annotations: ySyncAnnotation.of(true) });
        };
        awareness?.on("change", this.onAwareness);
      }

      private publishCursor(view: EditorView) {
        if (!awareness) return;
        const sel = view.state.selection.main;
        const max = ytext.length;
        const anchor = Y.createRelativePositionFromTypeIndex(ytext, Math.min(sel.anchor, max));
        const head = Y.createRelativePositionFromTypeIndex(ytext, Math.min(sel.head, max));
        awareness.setLocalStateField("cursor", { anchor, head });
      }

      update(update: ViewUpdate) {
        this.inUpdate = true;
        try {
          const isRemote = update.transactions.some((tr) => tr.annotation(ySyncAnnotation));
          if (update.docChanged && !isRemote) {
            ytext.doc?.transact(() => {
              let adj = 0;
              update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
                const ins = inserted.toString();
                const delLen = toA - fromA;
                if (delLen > 0) ytext.delete(fromA + adj, delLen);
                if (ins.length > 0) ytext.insert(fromA + adj, ins);
                adj += ins.length - delLen;
              });
            }, LOCAL_ORIGIN);
          }
          if (awareness && (update.selectionSet || update.docChanged)) {
            this.publishCursor(update.view);
            this.decorations = buildRemoteDecorations(update.view, ytext, awareness);
          }
        } finally {
          this.inUpdate = false;
        }
      }

      destroy() {
        ytext.unobserve(this.onYText);
        awareness?.off("change", this.onAwareness);
        awareness?.setLocalStateField("cursor", null);
        undoManager.destroy();
      }
    },
    { decorations: (v) => v.decorations },
  );

  const yUndoKeymap = Prec.high(
    keymap.of([
      {
        key: "Mod-z",
        preventDefault: true,
        run: () => {
          undoManager.undo();
          return true;
        },
      },
      {
        key: "Mod-y",
        mac: "Mod-Shift-z",
        preventDefault: true,
        run: () => {
          undoManager.redo();
          return true;
        },
      },
    ]),
  );

  return [syncPlugin, yUndoKeymap];
}
