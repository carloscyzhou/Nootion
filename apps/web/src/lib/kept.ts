import { useCallback, useSyncExternalStore } from "react";

const kept = new Map<string, unknown>();
const listeners = new Map<string, Set<() => void>>();
const tellKey = (key: string) => listeners.get(key)?.forEach((l) => l());
const tellAll = () => listeners.forEach((set) => set.forEach((l) => l()));
const listenKey = (key: string, l: () => void) => {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(l);
  return () => {
    set.delete(l);
    if (set.size === 0) listeners.delete(key);
  };
};

// Persist text, uploaded draft files, and failed chat sends. Never replay requests on reload.
let draftPrefix = "";
export function claimDrafts(userId: string) {
  const prefix = `nootion:draft:${userId}:`;
  if (draftPrefix && draftPrefix !== prefix) forgetKept();
  draftPrefix = prefix;
}

const isOutbox = (key: string) => key.startsWith("chat:") && key.endsWith(":sending");
const isDraftFiles = (key: string) => key.endsWith(":files");

function isFailedSend(item: unknown) {
  if (!item || typeof item !== "object") return false;
  const m = item as Record<string, unknown>;
  return m.status === "failed" && typeof m.tempId === "string" && typeof m.body === "string" &&
    typeof m.createdAt === "string" && (m.mode === "queue" || m.mode === "interrupt") &&
    Array.isArray(m.files) && m.files.every((file) => typeof file?.id === "string");
}

/** Uploaded file metadata that can be sent again after a reload. */
type SavedAgentFile = { id: string; name: string; mimeType: string; size: number; url: string; thumbnailUrl?: string };

/**
 * Reads an uploaded file record from storage or from a chosen draft item.
 * @param value Candidate file object.
 */
function asAgentFile(value: unknown): SavedAgentFile | null {
  if (!value || typeof value !== "object") return null;
  const file = value as Record<string, unknown>;
  if (typeof file.id !== "string" || typeof file.name !== "string" || typeof file.mimeType !== "string" || typeof file.size !== "number" || typeof file.url !== "string") return null;
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    size: file.size,
    url: file.url,
    ...(typeof file.thumbnailUrl === "string" ? { thumbnailUrl: file.thumbnailUrl } : {}),
  };
}

/**
 * Rebuilds a composer attachment from an uploaded file so preview and send still work.
 * @param file Uploaded file kept with the draft.
 */
function chosenDraftFile(file: SavedAgentFile) {
  return { key: file.id, name: file.name, mimeType: file.mimeType, size: file.size, url: file.url, file, error: null };
}

/**
 * Keeps only uploaded draft files. shortcut: a file still uploading has no id yet and is dropped on reload.
 * @param value In-memory chosen files, or a previously saved list.
 */
function savedDraftFiles(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const file = item && typeof item === "object" ? asAgentFile((item as { file?: unknown }).file ?? item) : null;
    return file ? [chosenDraftFile(file)] : [];
  });
}

function saveDraft(key: string, value: unknown) {
  if (!draftPrefix) return;
  if (isOutbox(key)) {
    const failed = Array.isArray(value) ? value.filter(isFailedSend) : [];
    value = failed.length ? JSON.stringify(failed) : "";
  } else if (isDraftFiles(key)) {
    const files = savedDraftFiles(value);
    value = files.length ? JSON.stringify(files) : "";
  } else if (!key.endsWith(":text")) return;
  try {
    if (typeof value === "string" && value) sessionStorage.setItem(draftPrefix + key, value);
    else sessionStorage.removeItem(draftPrefix + key);
  } catch {
    // Storage may be disabled or full. Keep the in-memory editor working.
  }
}

function read<T>(key: string, initial: T): T {
  if (kept.has(key)) return kept.get(key) as T;
  if (draftPrefix && isOutbox(key) && Array.isArray(initial)) {
    try {
      const saved: unknown = JSON.parse(sessionStorage.getItem(draftPrefix + key) ?? "null");
      if (Array.isArray(saved)) {
        const failed = saved.filter(isFailedSend);
        kept.set(key, failed);
        return failed as T;
      }
    } catch {
      return initial;
    }
  }
  if (draftPrefix && isDraftFiles(key) && Array.isArray(initial)) {
    try {
      const raw = sessionStorage.getItem(draftPrefix + key);
      if (raw) {
        const files = savedDraftFiles(JSON.parse(raw));
        kept.set(key, files);
        return files as T;
      }
    } catch {
      return initial;
    }
  }
  if (draftPrefix && key.endsWith(":text") && typeof initial === "string") {
    try {
      return (sessionStorage.getItem(draftPrefix + key) ?? initial) as T;
    } catch {
      return initial;
    }
  }
  return initial;
}

/** Sets what is kept under a key, also once nothing on the page shows it any more. */
export function keep<T>(key: string, initial: T, change: (now: T) => T) {
  const prev = read(key, initial);
  const next = change(prev);
  if (Object.is(prev, next) && kept.has(key)) return;
  kept.set(key, next);
  saveDraft(key, next);
  tellKey(key);
}

/** Takes away what is kept under a key. */
export function takeKept<T>(key: string, initial: T): T {
  const value = read(key, initial);
  saveDraft(key, null);
  kept.delete(key);
  tellKey(key);
  return value;
}

/** At sign-out: nothing one wrote is there for the next person. */
export function forgetKept() {
  if (draftPrefix) {
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key?.startsWith(draftPrefix)) sessionStorage.removeItem(key);
      }
    } catch {
      // Storage unavailable.
    }
    draftPrefix = "";
  }
  kept.clear();
  tellAll();
}

/** A state that outlives its component until the page is loaded anew, the same wherever its key is used. `initial` must be a constant. */
export function useKept<T>(key: string, initial: T) {
  const subscribe = useCallback((l: () => void) => listenKey(key, l), [key]);
  const value = useSyncExternalStore(subscribe, () => read(key, initial));
  const change = useCallback((next: (now: T) => T) => keep(key, initial, next), [key, initial]);
  return [value, change] as const;
}
