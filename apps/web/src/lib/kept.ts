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

const read = <T>(key: string, initial: T) => (kept.has(key) ? (kept.get(key) as T) : initial);

/** Sets what is kept under a key, also once nothing on the page shows it any more. */
export function keep<T>(key: string, initial: T, change: (now: T) => T) {
  const prev = read(key, initial);
  const next = change(prev);
  if (Object.is(prev, next) && kept.has(key)) return;
  kept.set(key, next);
  tellKey(key);
}

/** Takes away what is kept under a key. */
export function takeKept<T>(key: string, initial: T): T {
  const value = read(key, initial);
  if (!kept.has(key)) return value;
  kept.delete(key);
  tellKey(key);
  return value;
}

/** At sign-out: nothing one wrote is there for the next person. */
export function forgetKept() {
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
