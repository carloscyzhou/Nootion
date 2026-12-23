import type { QueryClient } from "@tanstack/react-query";
import { IN_SPLIT, otherHalf } from "./split";

/**
 * A page that goes to the other half of the window (split.ts) is opened anew there, in another document. So that it shows
 * at once and where it was, the half it leaves hands over what it has of it: what was fetched, the text as it is now (with
 * what the server hasn't got yet), and the passage at the top of the screen.
 */

/** Where a page is scrolled: the block at the top of the screen and how far into it (halves have other widths), or pixels. */
export interface Place {
  top: number;
  block?: number;
  /** How much of this block is above the screen, from 0 to 1. */
  part?: number;
}
interface Parcel {
  queries: { key: readonly unknown[]; data: unknown; at: number }[];
  docs: [pageId: string, update: Uint8Array][];
  places: [path: string, place: Place][];
}
type Half = Window & { __nootionHalf?: { pack: (paths: string[]) => Parcel; leaving: () => Parcel | null } };

/** Long enough for the other half to start. */
const KEPT_MS = 60_000;
const docs = new Map<string, { update: Uint8Array; until: number }>();
const places = new Map<string, Place>();
const live = new Map<string, () => Uint8Array>();
let readPlace: ((path: string) => Place | null) | null = null;
let client: QueryClient | null = null;
let leaving: { parcel: Parcel; until: number } | null = null;

const pageOf = (path: string) => /^\/page\/([^/?]+)/.exec(path)?.[1];

function pack(paths: string[]): Parcel {
  const parcel: Parcel = { queries: [], docs: [], places: [] };
  for (const q of client?.getQueryCache().getAll() ?? [])
    // Plugins aren't only data: each half loads their code.
    if (q.state.status === "success" && !q.state.isInvalidated && q.queryKey[0] !== "plugins") parcel.queries.push({ key: q.queryKey, data: q.state.data, at: q.state.dataUpdatedAt });
  for (const path of paths) {
    const id = pageOf(path);
    const update = id && live.get(id)?.();
    if (update) parcel.docs.push([id, update]);
    const place = readPlace?.(path);
    if (place) parcel.places.push([path, place]);
  }
  return parcel;
}

/** Copied: the other half's objects belong to its document, which may go away. */
function unpack(parcel: Parcel) {
  for (const { key, data, at } of parcel.queries) {
    try {
      const mine = client?.getQueryState(key);
      if (mine?.data === undefined || mine.dataUpdatedAt < at) client?.setQueryData(structuredClone(key), structuredClone(data), { updatedAt: at });
    } catch {
      // Not plain data: fetched here.
    }
  }
  for (const [id, update] of parcel.docs) docs.set(id, { update: new Uint8Array(update), until: Date.now() + KEPT_MS });
  for (const [path, place] of parcel.places) places.set(path, { ...place });
}

/** Called once as the app starts. */
export function startHandoff(queryClient: QueryClient) {
  client = queryClient;
  (window as Half).__nootionHalf = { pack, leaving: () => (leaving && leaving.until > Date.now() ? leaving.parcel : null) };
  if (!IN_SPLIT) return;
  const parcel = (window.parent as Half).__nootionHalf?.leaving();
  if (parcel) unpack(parcel);
}

/** Before the right half starts on a page: what it will ask for as it does. */
export const prepareLeaving = (path: string) => void (leaving = { parcel: pack([path]), until: Date.now() + KEPT_MS });

/** Takes over pages from the other half, before they open here. */
export function takeOver(paths: string[]) {
  const parcel = (otherHalf() as Half | null)?.__nootionHalf?.pack(paths);
  if (parcel) unpack(parcel);
}

/** The text of a page open in this half, for as long as it is. */
export function offerDoc(pageId: string, read: () => Uint8Array) {
  live.set(pageId, read);
  return () => void (live.get(pageId) === read && live.delete(pageId));
}
export function handedDoc(pageId: string): Uint8Array | null {
  const doc = docs.get(pageId);
  if (doc && doc.until > Date.now()) return doc.update;
  docs.delete(pageId);
  return null;
}

export const offerPlaces = (read: typeof readPlace) => void (readPlace = read);
export function handedPlace(path: string): Place | null {
  const place = places.get(path) ?? null;
  places.delete(path);
  return place;
}

const blocksIn = (pane: Element | null | undefined) => pane?.querySelector(".nootion-content")?.children;

export function placeOf(main: HTMLElement, pane: Element | null | undefined): Place {
  const top = main.scrollTop;
  const line = main.getBoundingClientRect().top;
  const blocks = blocksIn(pane);
  if (!top || !blocks?.length || blocks[0]!.getBoundingClientRect().top >= line) return { top };
  for (let i = 0; i < blocks.length; i++) {
    const box = blocks[i]!.getBoundingClientRect();
    if (box.height && box.bottom > line) return { top, block: i, part: Math.max(0, (line - box.top) / box.height) };
  }
  return { top };
}

/** Scrolls to a place as the page draws itself, and stays on it while what is above grows; until the person scrolls. */
export function goToPlace(main: HTMLElement, pane: () => Element | null | undefined, place: Place): () => void {
  const until = performance.now() + 8000;
  let reached = 0;
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    for (const type of ["wheel", "pointerdown", "keydown", "touchstart"]) window.removeEventListener(type, stop, true);
  };
  for (const type of ["wheel", "pointerdown", "keydown", "touchstart"]) window.addEventListener(type, stop, { capture: true, passive: true });
  const step = () => {
    const now = performance.now();
    let top: number | null = place.top;
    if (place.block !== undefined) {
      const block = blocksIn(pane())?.[place.block];
      const box = block?.getBoundingClientRect();
      top = box?.height ? main.scrollTop + box.top - main.getBoundingClientRect().top + box.height * (place.part ?? 0) : null;
    }
    if (top !== null) {
      if (Math.abs(main.scrollTop - top) > 1) main.scrollTo({ top, behavior: "instant" });
      if (Math.abs(main.scrollTop - top) <= 2) reached ||= now;
    }
    if (now > until || (reached && now - reached > 2000)) return stop();
    frame = requestAnimationFrame(step);
  };
  step();
  return stop;
}
