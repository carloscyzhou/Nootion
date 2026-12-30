import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Copy, KeyRound, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { Link } from "react-router-dom";
import { intlLocale, t, type AgentActivity, type ApiToken } from "@nootion/shared";
import { api } from "../lib/api";
import { useWorkspaces } from "../lib/queries";
import { workspaceName } from "../lib/labels";
import { Button, ErrorText, Field, Select } from "./ui";
import { copyText } from "../lib/browser";
import { SwapLabel } from "../ui/swap";
import { ask } from "../lib/confirm";

const DOCS_URL = "https://github.com/btronquo/Nootion/blob/main/docs/API.md";
const MCP_DOCS_URL = "https://github.com/btronquo/Nootion/blob/main/docs/MCP.md";
const EXPIRY_DAYS = [30, 90, 365] as const;
const day = (iso: string) => new Date(iso).toLocaleDateString(intlLocale(), { dateStyle: "medium" });

/** Personal tokens for the API: made with a name, spaces and an access, shown once, revoked here. */
export function ApiTokens() {
  const qc = useQueryClient();
  const workspaces = useWorkspaces();
  const tokens = useQuery({ queryKey: ["api-tokens"], queryFn: async () => (await api<{ tokens: ApiToken[] }>("/tokens")).tokens });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const names = new Map((workspaces.data ?? []).map((w) => [w.id, workspaceName(w)]));

  async function revoke(token: ApiToken) {
    if (!(await ask(t("tokens.confirmRevoke", { name: token.name })))) return;
    await api(`/tokens/${token.id}`, { method: "DELETE" });
    await qc.invalidateQueries({ queryKey: ["api-tokens"] });
  }

  return (
    <div className="space-y-4" data-api-tokens>
      <div className="flex items-start gap-3">
        <p className="min-w-0 flex-1 text-sm text-neutral-600 dark:text-neutral-400">
          {t("tokens.intro")}{" "}
          <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline dark:text-blue-400">
            {t("tokens.docs")}
          </a>
        </p>
        {!creating && (
          <Button onClick={() => setCreating(true)} className="shrink-0" data-token-new>
            <Plus size={14} /> {t("tokens.new")}
          </Button>
        )}
      </div>
      {created && <NewToken token={created} onDone={() => setCreated(null)} />}
      {creating && (
        <TokenForm
          onCancel={() => setCreating(false)}
          onCreated={(token) => {
            setCreating(false);
            setCreated(token);
            void qc.invalidateQueries({ queryKey: ["api-tokens"] });
          }}
        />
      )}
      {tokens.data && tokens.data.length > 0 && (
        <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
          {tokens.data.map((tk) => {
            // An app's access is renewed by the app itself: its expiry means nothing to the user.
            const expired = !tk.app && tk.expiresAt && new Date(tk.expiresAt) < new Date();
            return editing === tk.id ? (
              <li key={tk.id} className="p-2" data-token={tk.id}>
                <TokenForm
                  token={tk}
                  onCancel={() => setEditing(null)}
                  onCreated={() => {
                    setEditing(null);
                    void qc.invalidateQueries({ queryKey: ["api-tokens"] });
                  }}
                />
              </li>
            ) : (
              <li key={tk.id} className="flex items-start gap-3 px-3 py-2 text-sm" data-token={tk.id}>
                <KeyRound size={16} className="mt-0.5 shrink-0 text-neutral-400" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">
                    {tk.name}{" "}
                    {tk.app ? (
                      <span className="ml-1 rounded bg-blue-50 px-1.5 py-0.5 text-xs text-blue-700 dark:bg-blue-950 dark:text-blue-300">{t("tokens.app")}</span>
                    ) : (
                      <code className="ml-1 text-xs text-neutral-500">{tk.prefix}…</code>
                    )}
                  </div>
                  <div className="text-xs text-neutral-500">
                    {tk.readOnly ? t("tokens.readOnly") : t("tokens.readWrite")} · {tk.workspaceIds.map((id) => names.get(id) ?? "?").join(", ")}
                    {tk.newSpaces && ` · ${t("tokens.newSpaces")}`}
                  </div>
                  <div className={`text-xs ${expired ? "text-red-600 dark:text-red-400" : "text-neutral-500"}`}>
                    {tk.lastUsedAt ? t("tokens.lastUsed", { date: day(tk.lastUsedAt) }) : t("tokens.neverUsed")}
                    {tk.expiresAt && !tk.app && ` · ${expired ? t("tokens.expired") : t("tokens.expiresOn", { date: day(tk.expiresAt) })}`}
                  </div>
                </div>
                <Button variant="ghost" onClick={() => setEditing(tk.id)} title={t("tokens.edit")} aria-label={t("tokens.edit")} data-token-edit>
                  <Pencil size={14} />
                </Button>
                <Button variant="danger" onClick={() => revoke(tk)} title={t("tokens.revoke")} aria-label={t("tokens.revoke")}>
                  <Trash2 size={14} />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {tokens.isSuccess && !tokens.data.length && !creating && <p className="text-sm text-neutral-500">{t("tokens.empty")}</p>}
    </div>
  );
}

/** A new token, or (`token`) one changed: its name, spaces, access and expiry. */
function TokenForm({ token, onCancel, onCreated }: { token?: ApiToken; onCancel: () => void; onCreated: (token: string) => void }) {
  const workspaces = useWorkspaces();
  const [name, setName] = useState(token?.name ?? "");
  const [spaces, setSpaces] = useState<string[]>(token?.workspaceIds ?? []);
  const [readOnly, setReadOnly] = useState(token?.readOnly ?? true);
  const [newSpaces, setNewSpaces] = useState(token?.newSpaces ?? false);
  const [expires, setExpires] = useState<string>(token ? "keep" : "90");
  const [error, setError] = useState<unknown>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!spaces.length) return setError(new Error(t("tokens.pickSpace")));
    setError(null);
    try {
      const expiresInDays = expires === "keep" ? undefined : expires === "never" ? null : Number(expires);
      if (token) {
        await api(`/tokens/${token.id}`, { method: "PATCH", body: { name, workspaceIds: spaces, newSpaces, readOnly, expiresInDays } });
        return onCreated("");
      }
      const res = await api<{ token: string }>("/tokens", { method: "POST", body: { name, workspaceIds: spaces, newSpaces, readOnly, expiresInDays } });
      onCreated(res.token);
    } catch (err) {
      setError(err);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3 rounded-lg border border-neutral-200 p-3 dark:border-neutral-800" data-token-form>
      <Field
        label={t("tokens.name")}
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t("tokens.namePlaceholder")}
        required
        maxLength={100}
      />
      <div>
        <span className="mb-1 block text-sm font-medium">{t("tokens.spaces")}</span>
        <SpacePicker spaces={(workspaces.data ?? []).map((w) => ({ id: w.id, name: workspaceName(w) }))} value={spaces} onChange={setSpaces} />
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="h-4 w-4 accent-blue-600"
            checked={newSpaces}
            onChange={(e) => setNewSpaces(e.target.checked)}
            data-token-new-spaces
          />
          {t("tokens.newSpaces")}
        </label>
      </div>
      <fieldset>
        <legend className="mb-1 text-sm font-medium">{t("tokens.access")}</legend>
        {[true, false].map((ro) => (
          <label key={String(ro)} className="flex items-center gap-2 py-0.5 text-sm">
            <input type="radio" name="access" className="h-4 w-4 accent-blue-600" checked={readOnly === ro} onChange={() => setReadOnly(ro)} />
            {ro ? t("tokens.readOnly") : t("tokens.readWrite")}
          </label>
        ))}
      </fieldset>
      {/* An app renews its own access: no expiry to choose. */}
      {!token?.app && (
        <label className="block text-sm">
          <span className="mb-1 block font-medium">{t("tokens.expires")}</span>
          <Select value={expires} onChange={(e) => setExpires(e.target.value)}>
            {token && (
              <option value="keep">
                {t("tokens.keepExpiry")} ({token.expiresAt ? day(token.expiresAt) : t("tokens.never")})
              </option>
            )}
            {EXPIRY_DAYS.map((d) => (
              <option key={d} value={d}>
                {t("tokens.days", { count: d })}
              </option>
            ))}
            <option value="never">{t("tokens.never")}</option>
          </Select>
        </label>
      )}
      <ErrorText error={error} />
      <div className="flex gap-2">
        <Button type="submit">{token ? t("tokens.save") : t("tokens.create")}</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

/** Spaces to pick several of: the chosen ones as chips, the rest in a list to search, as the other pickers. */
function SpacePicker({ spaces, value, onChange }: { spaces: { id: string; name: string }[]; value: string[]; onChange: (ids: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  const q = query.trim().toLowerCase();
  const shown = spaces.filter((w) => !q || w.name.toLowerCase().includes(q));
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  const all = spaces.length > 0 && spaces.every((w) => value.includes(w.id));

  return (
    <div ref={box} className="relative" data-space-picker onKeyDown={(e) => e.key === "Escape" && open && (e.stopPropagation(), setOpen(false))}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border bg-white px-2 py-1 text-left text-sm dark:bg-neutral-900 ${
          open ? "border-blue-500" : "border-neutral-300 dark:border-neutral-700"
        }`}
      >
        {value.length === 0 && <span className="text-neutral-400">{t("tokens.searchSpaces")}</span>}
        {spaces
          .filter((w) => value.includes(w.id))
          .map((w) => (
            <span key={w.id} className="flex items-center gap-1 rounded bg-neutral-100 px-1.5 py-0.5 text-xs dark:bg-neutral-800">
              {w.name}
              <span
                role="button"
                tabIndex={-1}
                aria-label={t("common.remove")}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(w.id);
                }}
                className="text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200"
              >
                <X size={11} />
              </span>
            </span>
          ))}
        <ChevronDown size={14} className="ml-auto shrink-0 text-neutral-400" />
      </button>
      {open && (
        <div className="absolute z-20 mt-1 w-full overflow-hidden rounded-md border border-neutral-200 bg-white shadow-lg dark:border-neutral-700 dark:bg-neutral-900">
          <div className="flex items-center gap-2 border-b border-neutral-200 px-2 dark:border-neutral-700">
            <Search size={14} className="text-neutral-400" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                if (shown.length === 1) toggle(shown[0]!.id);
              }}
              placeholder={t("tokens.searchSpaces")}
              aria-label={t("tokens.searchSpaces")}
              className="min-w-0 flex-1 bg-transparent py-2 text-sm outline-none"
            />
          </div>
          <ul role="listbox" aria-multiselectable className="max-h-60 overflow-y-auto py-1 text-sm">
            {!q && spaces.length > 1 && (
              <li>
                <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5 font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800">
                  <input type="checkbox" className="h-4 w-4 accent-blue-600" checked={all} onChange={() => onChange(all ? [] : spaces.map((w) => w.id))} />
                  {t("tokens.allSpaces")}
                </label>
              </li>
            )}
            {shown.map((w) => (
              <li key={w.id} role="option" aria-selected={value.includes(w.id)}>
                <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800">
                  <input type="checkbox" className="h-4 w-4 accent-blue-600" checked={value.includes(w.id)} onChange={() => toggle(w.id)} />
                  <span className="truncate">{w.name}</span>
                </label>
              </li>
            ))}
            {!shown.length && <li className="px-3 py-1.5 text-neutral-500">{t("tokens.noSpaceFound")}</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

/** The token just made, shown this once. */
function NewToken({ token, onDone }: { token: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      setCopied(await copyText(token));
    } catch {
      // Without clipboard access (http), the token stays selectable.
    }
  }
  return (
    <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-700 dark:bg-amber-950/40" data-new-token>
      <p className="font-medium text-amber-900 dark:text-amber-200">{t("tokens.copyNow")}</p>
      <div className="flex items-center gap-2">
        <input
          readOnly
          value={token}
          onFocus={(e) => e.target.select()}
          className="min-w-0 flex-1 rounded border border-neutral-300 bg-white px-2 py-1 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-900"
        />
        <Button type="button" variant="ghost" onClick={copy}>
          <SwapLabel
            swapped={copied}
            idle={
              <>
                <Copy size={14} />
                {t("tokens.copy")}
              </>
            }
            done={
              <>
                <Check size={14} />
                {t("tokens.copied")}
              </>
            }
          />
        </Button>
      </div>
      <Button type="button" variant="ghost" onClick={onDone}>
        {t("common.close")}
      </Button>
    </div>
  );
}

/** How to connect an AI agent to Nootion's MCP server. */
export function McpConnect() {
  const url = `${window.location.origin}/mcp`;
  const [copied, setCopied] = useState(false);
  const command = `claude mcp add --transport http nootion ${url} --header "Authorization: Bearer nt_…"`;
  return (
    <div className="space-y-3 text-sm" data-mcp>
      <p className="text-neutral-600 dark:text-neutral-400">
        {t("mcp.intro")}{" "}
        <a href={MCP_DOCS_URL} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline dark:text-blue-400">
          {t("mcp.docs")}
        </a>
      </p>
      <div>
        <span className="mb-1 block font-medium">{t("mcp.address")}</span>
        <div className="flex items-center gap-2">
          <input
            readOnly
            value={url}
            onFocus={(e) => e.target.select()}
            className="min-w-0 flex-1 rounded border border-neutral-300 bg-white px-2 py-1 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-900"
            data-mcp-url
          />
          <Button type="button" variant="ghost" onClick={() => void copyText(url).then(setCopied)}>
            <SwapLabel
              swapped={copied}
              idle={
                <>
                  <Copy size={14} />
                  {t("tokens.copy")}
                </>
              }
              done={
                <>
                  <Check size={14} />
                  {t("tokens.copied")}
                </>
              }
            />
          </Button>
        </div>
      </div>
      <p>{t("mcp.claudeAi")}</p>
      <p className={window.location.protocol === "https:" ? "text-xs text-neutral-500" : "text-xs text-amber-700 dark:text-amber-400"}>
        {window.location.protocol === "https:" ? t("mcp.public") : t("mcp.notHttps")}
      </p>
      <p>{t("mcp.claudeCode")}</p>
      <pre className="rounded bg-neutral-100 px-2 py-1.5 font-mono text-xs break-all whitespace-pre-wrap dark:bg-neutral-800">{command}</pre>
    </div>
  );
}

/** What apps and agents changed with the user's tokens, latest first. */
export function AgentActivityList() {
  const activity = useQuery({ queryKey: ["agent-activity"], queryFn: async () => (await api<{ activity: AgentActivity[] }>("/tokens/activity")).activity });
  const when = (iso: string) => new Date(iso).toLocaleString(intlLocale(), { dateStyle: "medium", timeStyle: "short" });
  return (
    <div data-agent-activity>
      <h3 className="mb-2 text-sm font-medium">{t("activity.title")}</h3>
      {activity.isSuccess && !activity.data.length && <p className="text-sm text-neutral-500">{t("activity.empty")}</p>}
      <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
        {activity.data?.map((a) => (
          <li key={a.id} className="flex gap-2" data-activity={a.action}>
            <span className="shrink-0 text-xs leading-5 text-neutral-500">{when(a.createdAt)}</span>
            <span className="min-w-0">
              <span className="font-medium">{a.agent}</span> {t(`activity.${a.action}`)}{" "}
              {a.pageId && a.pageTitle !== null ? (
                <Link to={`/page/${a.pageId}`} className="text-blue-600 hover:underline dark:text-blue-400">
                  {a.pageIcon ? `${a.pageIcon} ` : ""}
                  {a.pageTitle || t("common.untitled")}
                </Link>
              ) : (
                <span className="text-neutral-500">{t("activity.gone")}</span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
