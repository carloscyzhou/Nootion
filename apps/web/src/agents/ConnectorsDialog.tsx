import { useEffect, useRef, useState } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CheckCircle2, Copy, LoaderCircle, LogIn, Plug, Plus, RotateCw, Trash2 } from "lucide-react";
import { t, type ConnectorInfo, type ConnectorResponse, type ConnectorsResponse, type ConnectorState, type CreateConnectorInput } from "@nootion/shared";
import { AuthCard, ErrorText, Modal } from "../components/ui";
import { GithubTokenGuide } from "../components/GithubTokenGuide";
import { ApiError, api } from "../lib/api";
import { copyText } from "../lib/browser";
import { SwapLabel } from "../ui/swap";
import { ask } from "../lib/confirm";
import { externalAddress, openExternal } from "../lib/externalLinks";
import { useSession } from "../lib/session";
import { Button, inputClass, Switch, titleClass } from "./parts";
import { Pane, PaneBody, PaneFoot, Section, Side } from "./Split";

const KEY = ["connectors"];
const ADD = "add";

const GITHUB_MCP_URL = "https://api.githubcopilot.com/mcp/";
const isGithubMcpUrl = (url: string | null | undefined) => !!url && /^https:\/\/api\.githubcopilot\.com\/mcp\/?$/i.test(url.trim());

/** Services whose own server is known: one signs in there, or `key` is asked for. */
const KNOWN: { name: string; url: string; key?: boolean; githubShared?: boolean }[] = [
  { name: "Notion", url: "https://mcp.notion.com/mcp" },
  { name: "Linear", url: "https://mcp.linear.app/mcp" },
  { name: "Sentry", url: "https://mcp.sentry.dev/mcp" },
  { name: "Canva", url: "https://mcp.canva.com/mcp" },
  { name: "GitHub", url: GITHUB_MCP_URL, githubShared: true },
  { name: "Hugging Face", url: "https://huggingface.co/mcp" },
  { name: "Context7", url: "https://mcp.context7.com/mcp" },
  { name: "DeepWiki", url: "https://mcp.deepwiki.com/mcp" },
];

const DOT: Record<ConnectorState, string> = {
  ok: "bg-[#34c759]",
  signin: "bg-[#ff9500]",
  unreachable: "bg-bad",
  refused: "bg-bad",
  token_needed: "bg-[#ff9500]",
  private: "bg-bad",
  unreadable: "bg-bad",
  failed: "bg-bad",
};
const stateText = (c: ConnectorInfo) =>
  !c.enabled
    ? t("connectors.off")
    : c.state === "ok"
      ? t("connectors.tools", { count: c.tools.filter((x) => !x.off).length })
      : t(`connectors.state.${c.state}`);

const hostOf = (url: string | null) => {
  try {
    return new URL(url ?? "").hostname;
  } catch {
    return "";
  }
};

/** The services a person connects once, for all of their agents. */
export function ConnectorsDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  // One signs in elsewhere, maybe in another browser: looked at again until it is done.
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const list = useQuery({
    queryKey: KEY,
    queryFn: () => api<ConnectorsResponse>("/connectors"),
    refetchInterval: (q) => (q.state.data?.connectors.some((c) => c.id === signingIn && c.state === "signin") ? 2000 : false),
  });
  const connectors = list.data?.connectors ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const [addedAuth, setAddedAuth] = useState<{ id: string; url: string } | null>(null);
  const chosen = picked === ADD ? undefined : (connectors.find((c) => c.id === picked) ?? connectors[0]);
  const put = ({ connector }: ConnectorResponse) =>
    qc.setQueryData<ConnectorsResponse>(KEY, (old) => {
      const rest = old?.connectors ?? [];
      return { connectors: rest.some((c) => c.id === connector.id) ? rest.map((c) => (c.id === connector.id ? connector : c)) : [...rest, connector] };
    });
  return (
    <Modal title={t("connectors.title")} onClose={onClose} flush>
      <div className="flex min-h-0 flex-1 flex-col max-md:overflow-y-auto md:flex-row" data-connectors>
        <Side title={t("connectors.title")}>
          <div className="space-y-0.5 md:min-h-0 md:overflow-y-auto">
            {connectors.map((c) => (
              <Item key={c.id} active={c.id === chosen?.id} onClick={() => setPicked(c.id)} data={c.name}>
                <span className={`size-2 shrink-0 rounded-full ${c.enabled ? DOT[c.state] : "bg-dim/50"}`} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{c.name}</span>
                  <span className="block truncate text-[13px] text-dim">{stateText(c)}</span>
                </span>
              </Item>
            ))}
            {connectors.length > 0 && (
              <Item active={!chosen} onClick={() => setPicked(ADD)} data={ADD}>
                <Plus size={16} className="-mx-1 shrink-0 text-link" />
                <span className="text-link">{t("connectors.add")}</span>
              </Item>
            )}
          </div>
          {!connectors.length && <p className="text-[15px] leading-relaxed text-dim">{t("connectors.what")}</p>}
        </Side>
        <Pane onClose={onClose}>
          <ErrorText error={list.error} />
          {chosen ? (
            <Connector
              key={chosen.id}
              connector={chosen}
              initialAuthorizeUrl={addedAuth?.id === chosen.id ? addedAuth.url : undefined}
              onChange={put}
              onSignIn={() => setSigningIn(chosen.id)}
              onRemoved={() => setPicked(null)}
              onCloseDialog={onClose}
            />
          ) : (
            list.data && (
              <Add
                have={connectors.map((c) => c.url)}
                onCloseDialog={onClose}
                onAdded={(made) => {
                  put(made);
                  setAddedAuth(made.authorizeUrl ? { id: made.connector.id, url: made.authorizeUrl } : null);
                  setPicked(made.connector.id);
                }}
              />
            )
          )}
        </Pane>
      </div>
    </Modal>
  );
}

const Item = ({ active, onClick, data, children }: { active: boolean; onClick: () => void; data: string; children: React.ReactNode }) => (
  <button
    type="button"
    onClick={onClick}
    aria-current={active || undefined}
    data-connector={data}
    className={`flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-[15px] leading-snug outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${
      active ? "bg-card font-medium" : "hover:bg-fill"
    }`}
  >
    {children}
  </button>
);

function Add({
  have,
  onCloseDialog,
  onAdded,
}: {
  have: (string | null)[];
  onCloseDialog: () => void;
  onAdded: (made: ConnectorResponse) => void;
}) {
  const navigate = useNavigate();
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [key, setKey] = useState({ token: "", header: "" });
  const keyInput = useRef<HTMLInputElement>(null);
  const isGithub = isGithubMcpUrl(url);
  const githubTokens = useQuery({
    queryKey: ["github", "tokens", "status"],
    queryFn: () => api<{ all: boolean; repos: string[] }>("/github/tokens"),
    enabled: isGithub,
  });
  const hasGithubToken = Boolean(githubTokens.data?.all);
  const add = useMutation({
    mutationFn: (body: CreateConnectorInput) => api<ConnectorResponse>("/connectors", { method: "POST", body }),
    onSuccess: onAdded,
  });
  const known = KNOWN.filter((k) => !have.includes(k.url));
  const goGithubSettings = () => {
    onCloseDialog();
    navigate("/account#github-tokens");
  };
  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        if (isGithub && !hasGithubToken) return;
        const token = isGithub ? "" : key.token.trim();
        add.mutate({
          name: name.trim() || hostOf(url).replace(/^(mcp|api|www)\./, "") || "MCP",
          url: url.trim(),
          ...(token ? { token, header: key.header.trim() } : {}),
        });
      }}
      data-connector-add
    >
      <PaneBody>
        {known.length > 0 && (
          <Section title={t("connectors.known")}>
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1 pr-6">
              {known.map((k) => (
                <button
                  key={k.name}
                  type="button"
                  disabled={add.isPending}
                  onClick={() => {
                    if (k.githubShared) {
                      setUrl(k.url);
                      setName(k.name);
                      setKey({ token: "", header: "" });
                      return;
                    }
                    if (!k.key) return add.mutate({ name: k.name, url: k.url });
                    setUrl(k.url);
                    setName(k.name);
                    keyInput.current?.focus();
                  }}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-line bg-fill/60 px-3 text-[13px] font-medium whitespace-nowrap text-ink outline-none enabled:hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                  data-known={k.name}
                >
                  {add.isPending && add.variables?.url === k.url && <LoaderCircle size={13} className="animate-spin" />}
                  {k.name}
                </button>
              ))}
            </div>
          </Section>
        )}
        <Section title={t("connectors.url")}>
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://mcp.example.com/mcp"
            aria-label={t("connectors.url")}
            maxLength={2000}
            className={inputClass}
            data-connector-url
          />
        </Section>
        <Section title={t("connectors.name")}>
          <input
            name="connector-name"
            autoComplete="off"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={hostOf(url).replace(/^(mcp|api|www)\./, "")}
            aria-label={t("connectors.name")}
            maxLength={60}
            className={inputClass}
          />
        </Section>
        {isGithub ? (
          <Section title={t("connectors.key")}>
            <GithubTokenGuide configured={hasGithubToken} onGoSettings={goGithubSettings} />
          </Section>
        ) : (
          <Section title={t("connectors.key")}>
            <KeyFields value={key} onChange={setKey} placeholder={t("connectors.key.optional")} input={keyInput} />
          </Section>
        )}
        <ErrorText error={add.error} />
      </PaneBody>
      <PaneFoot>
        <span className="flex-1" />
        <Button type="submit" disabled={!hostOf(url) || add.isPending || (isGithub && !hasGithubToken)} data-connector-save>
          {add.isPending && <LoaderCircle size={16} className="animate-spin" />}
          {t("connectors.connect")}
        </Button>
      </PaneFoot>
    </form>
  );
}

function KeyFields({
  value,
  onChange,
  placeholder,
  input,
  action,
}: {
  value: { token: string; header: string };
  onChange: (value: { token: string; header: string }) => void;
  placeholder: string;
  input?: React.Ref<HTMLInputElement>;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
      <input
        ref={input}
        name="connector-access-token"
        type="password"
        autoComplete="new-password"
        value={value.token}
        onChange={(e) => onChange({ ...value, token: e.target.value })}
        placeholder={placeholder}
        aria-label={t("connectors.key")}
        className={`${inputClass} min-w-0 flex-1`}
        data-connector-key
      />
      <input
        name="connector-auth-header"
        autoComplete="off"
        value={value.header}
        onChange={(e) => onChange({ ...value, header: e.target.value })}
        placeholder="Authorization"
        aria-label={t("connectors.header")}
        title={t("connectors.header")}
        maxLength={80}
        className={`${inputClass} w-full shrink-0 sm:w-40`}
      />
      {action}
    </div>
  );
}

function Connector({
  connector: c,
  initialAuthorizeUrl,
  onChange,
  onSignIn,
  onRemoved,
  onCloseDialog,
}: {
  connector: ConnectorInfo;
  initialAuthorizeUrl?: string;
  onChange: (answer: ConnectorResponse) => void;
  onSignIn: () => void;
  onRemoved: () => void;
  onCloseDialog: () => void;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const isGithub = isGithubMcpUrl(c.url);
  const githubTokens = useQuery({
    queryKey: ["github", "tokens", "status"],
    queryFn: () => api<{ all: boolean; repos: string[] }>("/github/tokens"),
    enabled: isGithub,
  });
  const goGithubSettings = () => {
    onCloseDialog();
    navigate("/account#github-tokens");
  };
  const path = `/connectors/${c.id}`;
  const [authorizeUrl, setAuthorizeUrl] = useState<string | undefined>(initialAuthorizeUrl);
  const [copiedLink, setCopiedLink] = useState(false);
  const [callbackUrl, setCallbackUrl] = useState("");
  const apply = (answer: ConnectorResponse) => {
    if (answer.authorizeUrl) setAuthorizeUrl(answer.authorizeUrl);
    else if (answer.connector.state === "ok") setAuthorizeUrl(undefined);
    onChange(answer);
  };
  const update = useMutation({ mutationFn: (body: Record<string, unknown>) => api<ConnectorResponse>(path, { method: "PATCH", body }), onSuccess: apply });
  const check = useMutation({ mutationFn: () => api<ConnectorResponse>(`${path}/check`, { method: "POST" }), onSuccess: apply });
  const finishCallback = useMutation({
    mutationFn: (raw: string) => api<ConnectorResponse>("/connectors/callback", { method: "POST", body: { callbackUrl: raw, connectorId: c.id } }),
    onSuccess: (answer) => {
      setCallbackUrl("");
      apply(answer);
    },
  });
  const remove = useMutation({
    mutationFn: () => api(path, { method: "DELETE" }),
    onSuccess: () => {
      onRemoved();
      void qc.invalidateQueries({ queryKey: KEY });
    },
  });
  const [name, setName] = useState(c.name);
  const [key, setKey] = useState({ token: "", header: c.header === "Authorization" ? "" : c.header });
  const askKey = c.state === "token_needed" || c.state === "refused" || !!c.header;
  const busy = check.isPending || update.isPending || finishCallback.isPending;
  const rename = () =>
    name.trim() && name.trim() !== c.name ? update.mutate({ name: name.trim() }, { onSuccess: (a) => setName(a.connector.name) }) : setName(c.name);
  const openUrl = (url: string | undefined) => {
    const to = url && externalAddress(url, location.origin);
    if (to) openExternal(to);
  };
  const signIn = () => {
    onSignIn();
    // The address was asked for as this was shown, so that the click itself opens it.
    if (authorizeUrl) openUrl(authorizeUrl);
    else check.mutate(undefined, { onSuccess: (answer) => openUrl(answer.authorizeUrl) });
  };
  const copySignInLink = () => {
    const copy = (url: string | undefined) => {
      if (!url) return;
      void copyText(url).then((ok) => {
        if (!ok) return;
        setCopiedLink(true);
        window.setTimeout(() => setCopiedLink(false), 1800);
      });
    };
    if (authorizeUrl) copy(authorizeUrl);
    else check.mutate(undefined, { onSuccess: (answer) => copy(answer.authorizeUrl) });
  };
  const toggleLoopback = (loopback: boolean) => {
    setAuthorizeUrl(undefined);
    setCallbackUrl("");
    finishCallback.reset();
    update.mutate({ loopback });
  };
  const { mutate: prepare } = check;
  const asked = useRef(!!initialAuthorizeUrl);
  useEffect(() => {
    if (c.state !== "signin" || asked.current) return;
    asked.current = true;
    prepare();
  }, [c.state, prepare]);
  return (
    <>
      <PaneBody>
        <div>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={rename}
            onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && e.currentTarget.blur()}
            maxLength={60}
            aria-label={t("connectors.name")}
            className={titleClass}
          />
          <p className="mt-1 truncate text-[15px] text-dim">{hostOf(c.url)}</p>
        </div>
        {c.state !== "ok" && (
          <div className="rounded-2xl bg-fill p-5" data-connector-state={c.state}>
            <p className="text-[17px] font-semibold tracking-tight">{t(`connectors.state.${c.state}`)}</p>
            {c.error && <p className="mt-1 text-[14px] [overflow-wrap:anywhere] text-dim">{c.error}</p>}
            {c.state === "signin" && (
              <div className="mt-4 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button onClick={signIn} disabled={busy} data-connector-signin>
                    {check.isPending || update.isPending ? <LoaderCircle size={16} className="animate-spin" /> : <LogIn size={16} />}
                    {t("connectors.signIn", { name: c.name })}
                  </Button>
                  <Button variant="plain" onClick={copySignInLink} disabled={busy} data-connector-copy-link>
                    <SwapLabel
                      swapped={copiedLink}
                      idle={
                        <>
                          <Copy size={15} />
                          {t("connectors.copyLink")}
                        </>
                      }
                      done={
                        <>
                          <Check size={15} />
                          {t("common.copied")}
                        </>
                      }
                    />
                  </Button>
                </div>
                {c.loopback ? (
                  <div className="space-y-2.5 pt-1" data-connector-loopback>
                    <p className="text-[13.5px] leading-relaxed text-dim">{t("connectors.loopbackHint")}</p>
                    <form
                      className="flex flex-wrap items-center gap-2 sm:flex-nowrap"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!callbackUrl.trim()) return;
                        finishCallback.mutate(callbackUrl.trim());
                      }}
                    >
                      <input
                        value={callbackUrl}
                        onChange={(e) => setCallbackUrl(e.target.value)}
                        placeholder={t("connectors.callbackPlaceholder")}
                        aria-label={t("connectors.callbackPlaceholder")}
                        autoComplete="off"
                        className="min-w-0 flex-1 rounded-xl bg-card px-3.5 py-2.5 text-[14px] text-ink shadow-[0_1px_2px_rgb(15_23_42/0.05),0_0_0_1px_var(--ag-line)] outline-none placeholder:text-dim focus:ring-2 focus:ring-accent"
                        data-connector-callback-url
                      />
                      <Button type="submit" disabled={!callbackUrl.trim() || busy} className="h-[42px] shrink-0" data-connector-callback-submit>
                        {finishCallback.isPending && <LoaderCircle size={15} className="animate-spin" />}
                        {t("connectors.completeSignIn")}
                      </Button>
                    </form>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => toggleLoopback(false)}
                      className="text-[13px] text-dim underline-offset-2 hover:text-ink hover:underline disabled:opacity-50"
                      data-connector-toggle-loopback
                    >
                      {t("connectors.useStandardCallback")}
                    </button>
                  </div>
                ) : (
                  <div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => toggleLoopback(true)}
                      className="text-[13px] text-dim underline-offset-2 hover:text-ink hover:underline disabled:opacity-50"
                      data-connector-toggle-loopback
                    >
                      {t("connectors.useLoopback")}
                    </button>
                  </div>
                )}
              </div>
            )}
            {["unreachable", "failed", "private"].includes(c.state) && (
              <Button variant="plain" className="mt-4" onClick={() => check.mutate()} disabled={busy}>
                <RotateCw size={15} className={check.isPending ? "animate-spin" : ""} /> {t("connectors.retry")}
              </Button>
            )}
          </div>
        )}
        {isGithub ? (
          <Section title={t("connectors.key")}>
            <GithubTokenGuide configured={Boolean(githubTokens.data?.all)} onGoSettings={goGithubSettings} />
          </Section>
        ) : (
          askKey && (
            <Section title={t("connectors.key")}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!key.token.trim()) return;
                  update.mutate({ token: key.token.trim(), header: key.header.trim() }, { onSuccess: () => setKey((k) => ({ ...k, token: "" })) });
                }}
              >
                <KeyFields
                  value={key}
                  onChange={setKey}
                  placeholder={c.header ? "••••••••" : ""}
                  action={
                    <Button type="submit" disabled={!key.token.trim() || busy} className="h-[42px] shrink-0 px-4">
                      {t("common.save")}
                    </Button>
                  }
                />
              </form>
            </Section>
          )
        )}
        {c.tools.length > 0 && (
          <Section title={t("connectors.toolsTitle")}>
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-canvas/50">
              {c.tools.map((tool) => (
                <li key={tool.name} className="px-4 py-3 transition-colors hover:bg-fill/40">
                  <Switch
                    label={
                      <span className="min-w-0 pr-2">
                        <span className="block truncate text-[14px] font-medium text-ink">{tool.title || tool.name}</span>
                        {tool.description && <span className="mt-0.5 line-clamp-2 block text-[12.5px] leading-relaxed text-dim">{tool.description}</span>}
                      </span>
                    }
                    checked={!tool.off}
                    disabled={busy}
                    onChange={(on) => update.mutate({ toolsOff: c.tools.filter((x) => (x.name === tool.name ? !on : x.off)).map((x) => x.name) })}
                  />
                </li>
              ))}
            </ul>
          </Section>
        )}
        <ErrorText error={finishCallback.error ?? update.error ?? check.error ?? remove.error} />
      </PaneBody>
      <PaneFoot>
        <Button
          variant="danger"
          className="md:-ml-5"
          disabled={remove.isPending}
          onClick={async () => (await ask(t("connectors.confirmRemove", { name: c.name }))) && remove.mutate()}
        >
          <Trash2 size={16} /> {t("connectors.remove")}
        </Button>
        {c.state === "ok" && (
          <Button variant="plain" onClick={() => check.mutate()} disabled={busy} data-connector-refresh>
            <RotateCw size={15} className={check.isPending ? "animate-spin" : ""} /> {t("connectors.refresh")}
          </Button>
        )}
        <span className="flex-1" />
        <span className="shrink-0" data-connector-enabled>
          <Switch label={t("connectors.enabled")} checked={c.enabled} disabled={busy} onChange={(enabled) => update.mutate({ enabled })} />
        </span>
      </PaneFoot>
    </>
  );
}

/** Where a service sends its person back after signing in, maybe in another browser than the one they started from. */
export function ConnectorCallbackPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useSession();
  const [given] = useState(() => ({
    state: params.get("state") ?? "",
    code: params.get("code") ?? undefined,
    error: params.get("error_description") ?? params.get("error") ?? undefined,
  }));
  const done = useMutation({ mutationFn: () => api<ConnectorResponse>("/connectors/callback", { method: "POST", body: given }) });
  const { mutate } = done;
  // The code is good once.
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current || !given.state) return;
    sent.current = true;
    mutate();
  }, [mutate, given.state]);
  if (!given.state) return <Navigate to="/agents" replace />;
  if (done.error instanceof ApiError && done.error.status === 401)
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  const ok = done.data?.connector.state === "ok";
  return (
    <AuthCard title={t("connectors.title")}>
      <div className="flex flex-col items-center gap-4 py-2 text-center text-[15px]" data-connector-callback={done.status}>
        {done.isSuccess ? (
          ok ? (
            <CheckCircle2 size={44} className="text-good" />
          ) : (
            <Plug size={44} className="text-warn" />
          )
        ) : (
          !done.error && <LoaderCircle size={32} className="animate-spin text-dim" />
        )}
        {done.data && (
          <p className="text-[17px] font-semibold">
            {ok ? t("connectors.connected", { name: done.data.connector.name }) : t(`connectors.state.${done.data.connector.state}`)}
          </p>
        )}
        <ErrorText error={done.error} />
        {user && !done.isPending && <Button onClick={() => void navigate("/agents?connectors=1", { replace: true })}>{t("connectors.back")}</Button>}
      </div>
    </AuthCard>
  );
}
