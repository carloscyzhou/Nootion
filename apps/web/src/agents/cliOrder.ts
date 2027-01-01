import { AGENT_CLI_KINDS, isApiKeyAccountLabel, leastLeft, modelVendorKind, type AgentCliKind, type AgentInfo, type AgentKind } from "@nootion/shared";

/** localStorage key for the vendor / CLI order chosen on Accounts & Quota. */
export const CLI_ORDER_KEY = "nootion-cli-order";

/** Limit new UI choices without changing registered accounts or persisted order. */
export const visibleCliKinds: readonly AgentCliKind[] = ["codex", "claude-code", "grok-build", "antigravity"];
export const visibleCli = (kind: string) => visibleCliKinds.some((k) => k === kind);

export const DEFAULT_CLI_ORDER: AgentCliKind[] = [...AGENT_CLI_KINDS];

/**
 * Reads the saved CLI order, dropping unknown kinds and appending any new built-in kinds at the end.
 */
export function readCliOrder(storage?: Pick<Storage, "getItem"> | null): AgentCliKind[] {
  const fallback = [...DEFAULT_CLI_ORDER];
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    const raw = store?.getItem(CLI_ORDER_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return fallback;
    const seen = new Set<string>();
    const next: AgentCliKind[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || !(AGENT_CLI_KINDS as readonly string[]).includes(item) || seen.has(item)) continue;
      seen.add(item);
      next.push(item as AgentCliKind);
    }
    for (const kind of AGENT_CLI_KINDS) if (!seen.has(kind)) next.push(kind);
    return next;
  } catch {
    return fallback;
  }
}

/** Persists the CLI / vendor order for this browser. */
export function writeCliOrder(order: readonly AgentCliKind[], storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    store?.setItem(CLI_ORDER_KEY, JSON.stringify(order));
  } catch {
    /* ignore quota / private mode */
  }
}

/**
 * Whether this browser already stored a vendor order.
 * Until then, Accounts & Quota still puts CLIs with accounts first.
 */
export function hasSavedCliOrder(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    return Boolean(store?.getItem(CLI_ORDER_KEY));
  } catch {
    return false;
  }
}

/** Moves one CLI kind up or down in the saved order. */
export function moveCliKind(order: readonly AgentCliKind[], kind: AgentCliKind, direction: "up" | "down"): AgentCliKind[] {
  const next = [...order];
  const i = next.indexOf(kind);
  if (i < 0) return next;
  const j = direction === "up" ? i - 1 : i + 1;
  if (j < 0 || j >= next.length) return next;
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

/**
 * Moves `kind` onto `target`: before it when dragging up, after it when dragging down.
 */
export function placeCliKind(order: readonly AgentCliKind[], kind: AgentCliKind, target: AgentCliKind): AgentCliKind[] {
  if (kind === target) return [...order];
  const from = order.indexOf(kind);
  const to = order.indexOf(target);
  if (from < 0 || to < 0) return [...order];
  const next = [...order];
  next.splice(from, 1);
  const insertAt = next.indexOf(target);
  next.splice(from < to ? insertAt + 1 : insertAt, 0, kind);
  return next;
}

/**
 * Reorders the CLIs currently shown on one runner, then keeps any kinds that runner does not list.
 */
export function reorderDisplayedCliKinds(
  order: readonly AgentCliKind[],
  displayed: readonly AgentCliKind[],
  kind: AgentCliKind,
  target: AgentCliKind,
): AgentCliKind[] {
  const nextDisplayed = placeCliKind(displayed, kind, target);
  const shown = new Set(nextDisplayed);
  return [...nextDisplayed, ...order.filter((item) => !shown.has(item))];
}

/**
 * Moves one displayed CLI up or down, using the rows the user actually sees.
 */
export function shiftDisplayedCliKind(
  order: readonly AgentCliKind[],
  displayed: readonly AgentCliKind[],
  kind: AgentCliKind,
  direction: "up" | "down",
): AgentCliKind[] {
  const i = displayed.indexOf(kind);
  const j = direction === "up" ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= displayed.length) return [...order];
  return reorderDisplayedCliKinds(order, displayed, kind, displayed[j]!);
}

/** Rank of a CLI kind in the saved order; unknown kinds go last. */
export function cliOrderIndex(kind: AgentKind, order: readonly AgentCliKind[] = readCliOrder()): number {
  const i = order.indexOf(kind as AgentCliKind);
  return i < 0 ? order.length + 1 : i;
}

/** Remaining quota used to sort accounts: higher is more available; unknown is last. */
export function accountQuotaLeft(agent: Pick<AgentInfo, "plan"> | null | undefined): number {
  return leastLeft({ plan: agent?.plan ?? null }) ?? -1;
}

/** Remaining quota of an Accounts & Quota row, from the live agent or the stored account plan. */
export function rowQuotaLeft(row: {
  name?: string;
  shown?: Pick<AgentInfo, "plan" | "name"> | null;
  account?: { plan?: AgentInfo["plan"]; maskedHandle?: string | null; label?: string | null } | null;
}): number {
  if (isApiKeyAccountLabel(row.account?.maskedHandle, row.account?.label, row.name, row.shown?.name, row.shown?.plan?.account?.label)) return -1;
  return leastLeft({ plan: row.shown?.plan ?? row.account?.plan ?? null }) ?? -1;
}

/**
 * Agents for the model picker: vendor order first, then remaining quota from high to low, then name.
 */
export function sortAgentsForPicker<T extends Pick<AgentInfo, "kind" | "name" | "plan">>(
  agents: readonly T[],
  order: readonly AgentCliKind[] = readCliOrder(),
): T[] {
  return [...agents].sort(
    (a, b) =>
      cliOrderIndex(a.kind, order) - cliOrderIndex(b.kind, order) ||
      accountQuotaLeft(b) - accountQuotaLeft(a) ||
      a.name.localeCompare(b.name),
  );
}

/** Rank of a model by its vendor's CLI order. */
export function modelVendorIndex(modelId: string, order: readonly AgentCliKind[] = readCliOrder()): number {
  const kind = modelVendorKind(modelId);
  if (kind === "antigravity") {
    const agy = cliOrderIndex("antigravity", order);
    const gemini = cliOrderIndex("gemini-cli", order);
    return Math.min(agy, gemini);
  }
  return kind ? cliOrderIndex(kind, order) : order.length + 2;
}
