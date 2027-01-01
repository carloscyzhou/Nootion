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

// Persist text, uploaded draft files, files still uploading, and failed chat sends. Never replay requests on reload.
let draftPrefix = "";
export function claimDrafts(userId: string) {
  const prefix = `nootion:draft:${userId}:`;
  if (draftPrefix && draftPrefix !== prefix) forgetKept();
  draftPrefix = prefix;
}

const isOutbox = (key: string) => key.startsWith("chat:") && key.endsWith(":sending");
const isDraftFiles = (key: string) => key.endsWith(":files");
const DRAFT_BLOB_DB = "nootion-draft-blobs";
const pendingBlobs = new Map<string, Blob>();
const pendingDataUrls = new Map<string, string>();
const pendingWrites = new Map<string, Promise<void>>();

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

/** A file chosen for a draft that has not received a server id yet. */
type SavedPendingFile = { pending: true; key: string; name: string; mimeType: string; size: number; dataUrl?: string };

/**
 * Reads a still-uploading draft file from memory or from storage.
 * @param value Candidate chosen item.
 */
function asPendingFile(value: unknown): SavedPendingFile | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (item.file) return null;
  if (typeof item.key !== "string" || typeof item.name !== "string" || typeof item.mimeType !== "string" || typeof item.size !== "number") return null;
  return {
    pending: true,
    key: item.key,
    name: item.name,
    mimeType: item.mimeType,
    size: item.size,
    ...(typeof item.dataUrl === "string" ? { dataUrl: item.dataUrl } : typeof item.url === "string" && item.url.startsWith("data:") ? { dataUrl: item.url } : {}),
  };
}

/**
 * Rebuilds a composer attachment that still needs uploading after a reload.
 * @param file Pending file kept with the draft.
 */
function chosenPendingFile(file: SavedPendingFile) {
  return { key: file.key, name: file.name, mimeType: file.mimeType, size: file.size, url: file.dataUrl ?? "", file: null, error: null, percent: 0 };
}

/**
 * Storage key for one pending draft blob. The item key stays the same when a draft moves.
 * @param itemKey Composer attachment key.
 */
function blobKey(itemKey: string) {
  return `${draftPrefix}${itemKey}`;
}

/**
 * Turns a blob into a data URL when IndexedDB is unavailable.
 * @param blob File bytes to keep with the draft.
 */
async function blobToDataUrl(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return `data:${blob.type || "application/octet-stream"};base64,${btoa(bin)}`;
}

/**
 * Opens the IndexedDB store used for draft blobs.
 */
function openDraftBlobDb() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DRAFT_BLOB_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains("files")) req.result.createObjectStore("files");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Writes or deletes one draft blob in IndexedDB.
 * @param key Storage key.
 * @param blob Bytes to keep, or null to delete.
 */
async function idbDraftBlob(key: string, blob: Blob | null) {
  const db = await openDraftBlobDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("files", "readwrite");
    const store = tx.objectStore("files");
    if (blob) store.put(blob, key);
    else store.delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

/**
 * Reads one draft blob from IndexedDB.
 * @param key Storage key.
 */
async function idbReadDraftBlob(key: string) {
  const db = await openDraftBlobDb();
  const blob = await new Promise<Blob | null>((resolve, reject) => {
    const req = db.transaction("files", "readonly").objectStore("files").get(key);
    req.onsuccess = () => resolve((req.result as Blob | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return blob;
}

/**
 * Keeps the bytes of a file that is still uploading so a reload can preview and send it again.
 * @param draftKey Draft files key.
 * @param itemKey Composer attachment key.
 * @param blob Original file bytes.
 */
function saveDraftBlob(draftKey: string, itemKey: string, blob: Blob) {
  if (!draftPrefix) return;
  const key = blobKey(itemKey);
  // Drafts are saved on each upload tick: the bytes are written once.
  if (pendingBlobs.has(key)) return;
  pendingBlobs.set(key, blob);
  const write = (async () => {
    try {
      if (typeof indexedDB !== "undefined") await idbDraftBlob(key, blob);
      else {
        const dataUrl = await blobToDataUrl(blob);
        pendingDataUrls.set(key, dataUrl);
        const raw = sessionStorage.getItem(draftPrefix + draftKey);
        if (!raw) return;
        const saved = JSON.parse(raw) as unknown;
        if (!Array.isArray(saved)) return;
        const next = saved.map((item) => (item && typeof item === "object" && (item as { key?: string }).key === itemKey ? { ...item, dataUrl } : item));
        sessionStorage.setItem(draftPrefix + draftKey, JSON.stringify(next));
      }
    } catch {
      // Storage may be disabled or full. Keep the in-memory editor working.
    }
  })();
  pendingWrites.set(key, write);
  void write.finally(() => {
    if (pendingWrites.get(key) === write) pendingWrites.delete(key);
  });
}

/**
 * Drops stored bytes for one pending draft file.
 * @param _draftKey Draft files key, kept so callers can pass the same draft name.
 * @param itemKey Composer attachment key.
 */
export function dropDraftBlob(_draftKey: string, itemKey: string) {
  if (!draftPrefix) return;
  const key = blobKey(itemKey);
  pendingBlobs.delete(key);
  pendingDataUrls.delete(key);
  pendingWrites.delete(key);
  if (typeof indexedDB !== "undefined") void idbDraftBlob(key, null).catch(() => {});
}

/**
 * Restores the original bytes of a draft file that was still uploading.
 * @param _draftKey Draft files key, kept so callers can pass the same draft name.
 * @param item Chosen item restored from the draft.
 */
export async function loadDraftFile(_draftKey: string, item: { key: string; name: string; mimeType: string; url: string; source?: File }) {
  if (item.source) return item.source;
  const key = draftPrefix ? blobKey(item.key) : "";
  if (key && pendingWrites.has(key)) await pendingWrites.get(key);
  const cached = key ? pendingBlobs.get(key) : undefined;
  if (cached) return cached instanceof File ? cached : new File([cached], item.name, { type: item.mimeType });
  if (key && typeof indexedDB !== "undefined") {
    try {
      const stored = await idbReadDraftBlob(key);
      if (stored) {
        pendingBlobs.set(key, stored);
        return stored instanceof File ? stored : new File([stored], item.name, { type: item.mimeType });
      }
    } catch {
      // Fall through to a data URL kept with the draft.
    }
  }
  const dataUrl = (key && pendingDataUrls.get(key)) || item.url;
  if (!dataUrl.startsWith("data:")) return null;
  item = { ...item, url: dataUrl };
  const comma = item.url.indexOf(",");
  if (comma < 0) return null;
  const bin = atob(item.url.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], item.name, { type: item.mimeType });
}

/**
 * Keeps uploaded draft files and files still uploading.
 * @param draftKey Draft files key.
 * @param value In-memory chosen files, or a previously saved list.
 */
function savedDraftFiles(draftKey: string, value: unknown) {
  if (!Array.isArray(value)) return [];
  const files: Array<ReturnType<typeof chosenDraftFile> | ReturnType<typeof chosenPendingFile>> = [];
  for (const item of value) {
    const file = item && typeof item === "object" ? asAgentFile((item as { file?: unknown }).file ?? item) : null;
    if (file) {
      files.push(chosenDraftFile(file));
      continue;
    }
    const pending = asPendingFile(item);
    if (!pending) continue;
    const source = item && typeof item === "object" ? (item as { source?: unknown }).source : null;
    if (source instanceof Blob) saveDraftBlob(draftKey, pending.key, source);
    const dataUrl = pending.dataUrl ?? (draftPrefix ? pendingDataUrls.get(blobKey(pending.key)) : undefined);
    files.push(chosenPendingFile({ ...pending, ...(dataUrl ? { dataUrl } : {}) }));
  }
  return files;
}

function saveDraft(key: string, value: unknown) {
  if (!draftPrefix) return;
  if (isOutbox(key)) {
    const failed = Array.isArray(value) ? value.filter(isFailedSend) : [];
    value = failed.length ? JSON.stringify(failed) : "";
  } else if (isDraftFiles(key)) {
    const files = savedDraftFiles(key, value);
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
        const files = savedDraftFiles(key, JSON.parse(raw));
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
  pendingBlobs.clear();
  pendingDataUrls.clear();
  pendingWrites.clear();
  if (typeof indexedDB !== "undefined") {
    try {
      indexedDB.deleteDatabase(DRAFT_BLOB_DB);
    } catch {
      // Storage unavailable.
    }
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
