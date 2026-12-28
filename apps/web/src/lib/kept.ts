import { useCallback, useSyncExternalStore } from "react";

const kept = new Map<string, unknown>();
const listeners = new Set<() => void>();
const tellAll = () => listeners.forEach((l) => l());
const listen = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

const read = <T>(key: string, initial: T) => (kept.has(key) ? (kept.get(key) as T) : initial);

/** Sets what is kept under a key, also once nothing on the page shows it any more. */
export function keep<T>(key: string, initial: T, change: (now: T) => T) {
  kept.set(key, change(read(key, initial)));
  tellAll();
}

/** Takes away what is kept under a key. */
export function takeKept<T>(key: string, initial: T): T {
  const value = read(key, initial);
  kept.delete(key);
  tellAll();
  return value;
}

/** At sign-out: nothing one wrote is there for the next person. */
export function forgetKept() {
  kept.clear();
  tellAll();
}

/** A state that outlives its component until the page is loaded anew, the same wherever its key is used. `initial` must be a constant. */
export function useKept<T>(key: string, initial: T) {
  const value = useSyncExternalStore(listen, () => read(key, initial));
  const change = useCallback((next: (now: T) => T) => keep(key, initial, next), [key, initial]);
  return [value, change] as const;
}
