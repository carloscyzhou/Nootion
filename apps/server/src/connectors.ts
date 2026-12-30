import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { auth, extractWWWAuthenticateParams, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  MAX_CONNECTORS,
  t,
  type ConnectorCallResponse,
  type ConnectorInfo,
  type ConnectorState,
  type ConnectorTool,
  type CreateConnectorInput,
  type UpdateConnectorInput,
} from "@nootion/shared";
import { connectors } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { outboundRequest, PrivateAddressError } from "./net.js";
import { savedGithubTokens, savedProxyAgent } from "./routes/github.js";
import { decryptSecret, encryptSecret, secretKey } from "./secrets.js";

const isGithubMcpUrl = (url: string) => /^https:\/\/api\.githubcopilot\.com\/mcp\/?$/i.test(url.trim());
import { getInstanceSettings } from "./settings.js";

/**
 * The MCP servers of a person, for all of their agents: conversations and command lines call their tools through
 * Nootion's own MCP server, so that a server is connected once, and no key ever reaches an agent.
 */

/** What is kept encrypted. */
interface Secret {
  url: string;
  header?: string;
  token?: string;
  /** Older servers, that speak over server-sent events. */
  sse?: boolean;
  /** Use a loopback redirect URI (127.0.0.1) so the person pastes the callback URL back into Nootion. */
  loopback?: boolean;
  tokens?: OAuthTokens & { expiresAt?: number };
  client?: OAuthClientInformationMixed;
  discovery?: OAuthDiscoveryState;
  /** Sign-ins under way: the latest few, as looking at it again must not end the one a person is in. */
  logins?: { state: string; verifier: string; until: number; redirectUri?: string }[];
}
type Row = typeof connectors.$inferSelect;

/** A connection is kept for a while: some servers remember what was done before in it. */
const KEEP_MS = 5 * 60_000;
const CONNECT_MS = 20_000;
const CALL_MS = 5 * 60_000;
const LOGIN_MS = 15 * 60_000;
const MAX_TOOLS = 500;
const MAX_TEXT = 200_000;
/** Loopback callback URI (RFC 8252) for OAuth servers that reject non-loopback redirect domains. */
const LOOPBACK_REDIRECT = "http://127.0.0.1:19471/connectors/callback";

class Unauthorized extends Error {}

const cut = (text: unknown, max: number) => {
  const said = typeof text === "string" ? text : "";
  return said.length > max ? `${said.slice(0, max)}…` : said;
};

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

function isRedirectUriText(text: string): boolean {
  return /redirect[_\s-]*uri/i.test(text) && /invalid|not allowed|disallow|reject|localhost|loopback|mismatch|unregistered/i.test(text);
}

function isRedirectUriError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { errorCode?: unknown; name?: unknown; message?: unknown };
  if (e.errorCode === "invalid_redirect_uri" || e.name === "InvalidRedirectUriError") return true;
  return typeof e.message === "string" && isRedirectUriText(e.message);
}

export function createConnectors(app: FastifyInstance) {
  const key = secretKey(app.config.appSecret, "nootion-connectors");
  const live = new Map<string, { client: Client; timer: NodeJS.Timeout }>();
  /** One at a time for each connector: a key that renews another is good once. */
  const queues = new Map<string, Promise<unknown>>();
  const redirect = `${app.config.appUrl}/connectors/callback`;

  const find = (userId: string, id: string): Row => {
    const row = app.db
      .select()
      .from(connectors)
      .where(and(eq(connectors.id, id), eq(connectors.ownerUserId, userId)))
      .get();
    if (!row) throw notFound();
    return row;
  };
  const secretOf = (id: string): Secret | null => {
    const row = app.db.select({ secret: connectors.secret }).from(connectors).where(eq(connectors.id, id)).get();
    const text = row && decryptSecret(key, row.secret);
    return text ? (JSON.parse(text) as Secret) : null;
  };
  const keep = (id: string, change: Partial<Secret>) => {
    const now = secretOf(id);
    if (now)
      app.db
        .update(connectors)
        .set({ secret: encryptSecret(key, JSON.stringify({ ...now, ...change })) })
        .where(eq(connectors.id, id))
        .run();
  };
  const setState = (id: string, state: ConnectorState, error = "") => app.db.update(connectors).set({ state, error }).where(eq(connectors.id, id)).run();

  const infoOf = (row: Row): ConnectorInfo => {
    const secret = secretOf(row.id);
    return {
      id: row.id,
      name: row.name,
      url: secret?.url ?? "",
      enabled: row.enabled,
      state: secret ? row.state : "unreadable",
      error: row.error,
      header: secret?.token ? (secret.header ?? "Authorization") : "",
      loopback: !!secret?.loopback,
      tools: row.tools.map((tool) => ({ ...tool, off: row.toolsOff.includes(tool.name) })),
    };
  };

  function alone<T>(id: string, run: () => Promise<T>): Promise<T> {
    const next = (queues.get(id) ?? Promise.resolve()).then(run, run);
    const settled = next.catch(() => undefined);
    queues.set(id, settled);
    void settled.then(() => queues.get(id) === settled && queues.delete(id));
    return next;
  }

  /** fetch, as the protocol's client wants it, that never reaches the server's own network unless allowed. */
  const request: FetchLike = async (target, init = {}) => {
    const body = init.body == null ? undefined : typeof init.body === "string" ? init.body : String(init.body as URLSearchParams);
    const headers = Object.fromEntries(new Headers(init.headers as HeadersInit));
    if (!headers["user-agent"]) headers["user-agent"] = "Nootion/1.0";
    const signal = init.signal;
    signal?.throwIfAborted();
    const res = await outboundRequest(target, {
      method: init.method ?? "GET",
      headers,
      body,
      stream: true,
      timeoutMs: CALL_MS,
      idleMs: CALL_MS,
      agent: savedProxyAgent(app.config.dataDir, app.config.appSecret),
      allowPrivate: getInstanceSettings(app.db).webhookPrivateNetworks || !!app.config.desktop,
    });
    const stream = res.stream!;
    if (signal?.aborted) {
      stream.destroy();
      signal.throwIfAborted();
    }
    signal?.addEventListener("abort", () => stream.destroy(), { once: true });
    const given = new Headers();
    for (const [name, value] of Object.entries(res.headers)) for (const v of [value].flat()) if (v !== undefined) given.append(name, v);
    const empty = [204, 205, 304].includes(res.status);
    if (empty) stream.resume();
    return new Response(empty ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>), { status: res.status, headers: given });
  };

  const known = (err: unknown): [ConnectorState, string] => {
    for (let e: unknown = err; e instanceof Error; e = e.cause) if (e instanceof PrivateAddressError) return ["private", ""];
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && /^(ENOTFOUND|ECONN|EAI_|EHOST|ENET|ETIMEDOUT|CERT_|ERR_TLS|DEPTH_|UNABLE_)/.test(code)) return ["unreachable", code];
    const said = err instanceof Error ? err.message : String(err);
    if (said === "timeout" || said === "address not found") return ["unreachable", said];
    return ["failed", cut(said, 500)];
  };

  async function rejectsRedirectUri(url: URL): Promise<boolean> {
    try {
      const res = await outboundRequest(url, {
        method: "GET",
        headers: { "user-agent": "Nootion/1.0", accept: "text/html,application/json,*/*" },
        timeoutMs: 5_000,
        maxRedirects: 0,
        maxBytes: 4096,
        agent: savedProxyAgent(app.config.dataDir, app.config.appSecret),
        allowPrivate: getInstanceSettings(app.db).webhookPrivateNetworks || !!app.config.desktop,
      });
      return res.status === 400 && isRedirectUriText(res.body.toString("utf8"));
    } catch {
      return false;
    }
  }

  function provider(id: string, login?: { state: string; url?: URL; redirectUri?: string }): OAuthClientProvider {
    const redirectUrl = login?.redirectUri ?? (secretOf(id)?.loopback ? LOOPBACK_REDIRECT : redirect);
    return {
      redirectUrl,
      clientMetadata: {
        client_name: "Nootion",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      state: () => login?.state ?? "",
      clientInformation: () => {
        const client = secretOf(id)?.client;
        if (!client) return undefined;
        // A dynamically registered client bound to a different redirect URI cannot be reused for this sign-in.
        if (login && "redirect_uris" in client && Array.isArray(client.redirect_uris) && !client.redirect_uris.includes(redirectUrl)) {
          return undefined;
        }
        return client;
      },
      saveClientInformation: (client) => keep(id, { client }),
      tokens: () => secretOf(id)?.tokens,
      saveTokens: (tokens) =>
        keep(id, {
          // A renewed key may come without another to renew it: the one before stays.
          tokens: {
            ...tokens,
            refresh_token: tokens.refresh_token ?? secretOf(id)?.tokens?.refresh_token,
            expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
          },
        }),
      redirectToAuthorization: (url) => {
        if (login) login.url = url;
      },
      saveCodeVerifier: (verifier) => {
        if (login) {
          const prev = (secretOf(id)?.logins ?? []).filter((l) => l.state !== login.state);
          keep(id, { logins: [{ state: login.state, verifier, redirectUri: redirectUrl, until: Date.now() + LOGIN_MS }, ...prev].slice(0, 5) });
        }
      },
      codeVerifier: () => secretOf(id)?.logins?.find((l) => l.state === login?.state)?.verifier ?? "",
      discoveryState: () => secretOf(id)?.discovery,
      saveDiscoveryState: (discovery) => keep(id, { discovery }),
      invalidateCredentials: (scope) =>
        keep(id, {
          ...(scope === "all" || scope === "tokens" ? { tokens: undefined } : {}),
          ...(scope === "all" || scope === "client" ? { client: undefined } : {}),
          ...(scope === "all" || scope === "discovery" ? { discovery: undefined } : {}),
        }),
    };
  }

  async function forget(id: string) {
    const open = live.get(id);
    live.delete(id);
    if (!open) return;
    clearTimeout(open.timer);
    await open.client.close().catch(() => undefined);
  }

  /** Another connection is made for the next call; what is under way in this one may end. */
  function retire(id: string, client?: Client) {
    const open = live.get(id);
    if (!open || (client && open.client !== client)) return;
    live.delete(id);
    clearTimeout(open.timer);
    setTimeout(() => void open.client.close().catch(() => undefined), CALL_MS).unref();
  }

  /** Connects; what a refusal says about signing in is left in `asked`. */
  async function connect(secret: Secret, asked: { resourceMetadataUrl?: URL; scope?: string }): Promise<{ client: Client; sse: boolean }> {
    const bearer = secret.token ?? secret.tokens?.access_token;
    const header = (secret.token && secret.header) || "Authorization";
    const value = header.toLowerCase() === "authorization" && bearer && !/\s/.test(bearer) ? `Bearer ${bearer}` : bearer;
    const attempt = async (sse: boolean) => {
      const fetch: FetchLike = async (target, init) => {
        // Nothing is awaited from the server between calls.
        if (!sse && (init?.method ?? "GET") === "GET") return new Response(null, { status: 405 });
        const res = await request(target, init);
        if (res.status === 401) {
          Object.assign(asked, extractWWWAuthenticateParams(res));
          await res.body?.cancel();
          throw new Unauthorized();
        }
        return res;
      };
      const options = { fetch, requestInit: value ? { headers: { [header]: value } } : undefined };
      const url = new URL(secret.url);
      const client = new Client({ name: "nootion", version: "1" });
      try {
        await client.connect(sse ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options), { timeout: CONNECT_MS });
        return client;
      } catch (err) {
        await client.close().catch(() => undefined);
        throw err;
      }
    };
    if (secret.sse) return { client: await attempt(true), sse: true };
    try {
      return { client: await attempt(false), sse: false };
    } catch (err) {
      if (![400, 404, 405].includes((err as { code?: number }).code ?? 0)) throw err;
      return { client: await attempt(true).catch((e: unknown) => Promise.reject(e instanceof Unauthorized ? e : err)), sse: true };
    }
  }

  async function readTools(id: string, client: Client) {
    const tools: Omit<ConnectorTool, "off">[] = [];
    if (client.getServerCapabilities()?.tools) {
      for (let cursor: string | undefined, page = 0; page < 20 && tools.length < MAX_TOOLS; page++) {
        const answer = await client.listTools(cursor ? { cursor } : undefined, { timeout: CONNECT_MS });
        for (const tool of answer.tools)
          tools.push({
            name: tool.name,
            title: cut(tool.title ?? tool.annotations?.title, 200),
            description: cut(tool.description, 4000),
            inputSchema: tool.inputSchema,
            readOnly: tool.annotations?.readOnlyHint === true,
          });
        cursor = answer.nextCursor;
        if (!cursor) break;
      }
    }
    app.db
      .update(connectors)
      .set({ tools: tools.slice(0, MAX_TOOLS), state: "ok", error: "" })
      .where(eq(connectors.id, id))
      .run();
  }

  /** A connection to it, made if there is none, with the key renewed when it is time. Within `alone`. */
  async function opened(id: string, login?: { state: string; url?: URL }): Promise<Client | null> {
    const have = live.get(id);
    if (have) {
      have.timer.refresh();
      return have.client;
    }
    const asked: { resourceMetadataUrl?: URL; scope?: string } = {};
    /** Renews the key, or finds where its person signs in: true once there is a key. */
    const authorize = async (secret: Secret) => {
      if (!login && !secret.tokens?.refresh_token) return false;
      const canAutoLoopback = !!login && secret.loopback === undefined && !isLoopbackUrl(redirect);
      const fallbackToLoopback = async () => {
        keep(id, { loopback: true, client: undefined });
        login!.url = undefined;
        const retry = await auth(provider(id, login), { serverUrl: secret.url, ...asked, fetchFn: request });
        return retry === "AUTHORIZED";
      };
      let done: "AUTHORIZED" | "REDIRECT";
      try {
        done = await auth(provider(id, login), { serverUrl: secret.url, ...asked, fetchFn: request });
      } catch (e) {
        if (canAutoLoopback && isRedirectUriError(e)) return fallbackToLoopback();
        throw e;
      }
      if (done === "REDIRECT" && canAutoLoopback && login?.url && (await rejectsRedirectUri(login.url))) {
        return fallbackToLoopback();
      }
      return done === "AUTHORIZED";
    };
    for (let round = 0; ; round++) {
      const secret = secretOf(id);
      if (!secret) {
        setState(id, "unreadable");
        return null;
      }
      const withSharedGithub = (s: Secret): Secret => {
        if (!isGithubMcpUrl(s.url) || s.token || s.tokens?.access_token) return s;
        const owner = app.db.select({ ownerUserId: connectors.ownerUserId }).from(connectors).where(eq(connectors.id, id)).get()?.ownerUserId;
        const shared = owner ? savedGithubTokens(app.config.dataDir, app.config.appSecret, owner, "*", "*")[0] : null;
        return shared ? { ...s, token: shared, header: "Authorization" } : s;
      };
      const effectiveSecret = withSharedGithub(secret);
      if (isGithubMcpUrl(secret.url) && !effectiveSecret.token && !effectiveSecret.tokens?.access_token) {
        setState(id, "token_needed");
        return null;
      }
      try {
        const old = !effectiveSecret.token && !!effectiveSecret.tokens?.expiresAt && effectiveSecret.tokens.expiresAt < Date.now() + 60_000;
        if (old && !round && !(await authorize(effectiveSecret))) {
          setState(id, "signin");
          return null;
        }
        const { client, sse } = await connect(withSharedGithub(secretOf(id) ?? secret), asked);
        if (sse !== !!secret.sse) keep(id, { sse });
        await readTools(id, client);
        const timer = setTimeout(() => void forget(id), KEEP_MS);
        timer.unref();
        live.set(id, { client, timer });
        client.onclose = () => {
          if (live.get(id)?.client === client) live.delete(id);
          clearTimeout(timer);
        };
        return client;
      } catch (err) {
        if (!(err instanceof Unauthorized)) {
          setState(id, ...known(err));
          return null;
        }
        if (effectiveSecret.token) {
          setState(id, "refused");
          return null;
        }
        try {
          if (!round && (await authorize(secret))) continue;
          setState(id, "signin");
        } catch (e) {
          // It has nowhere to sign in, or takes no app it doesn't know: a key is needed.
          const [state, said] = known(e);
          setState(id, state === "failed" ? "token_needed" : state, state === "failed" ? "" : said);
        }
        return null;
      }
    }
  }

  /** Tries it now; with where to sign in, if its person must. */
  const check = (userId: string, id: string) =>
    alone(id, async () => {
      find(userId, id);
      retire(id);
      const login: { state: string; url?: URL } = { state: `${id}.${randomBytes(24).toString("base64url")}` };
      await opened(id, login);
      const connector = infoOf(find(userId, id));
      const url = connector.state === "signin" && login.url && /^https?:$/.test(login.url.protocol) ? login.url.href : undefined;
      return { connector, ...(url ? { authorizeUrl: url } : {}) };
    });

  return {
    list: (userId: string): ConnectorInfo[] =>
      app.db.select().from(connectors).where(eq(connectors.ownerUserId, userId)).orderBy(connectors.createdAt).all().map(infoOf),

    check,

    async create(userId: string, input: CreateConnectorInput) {
      const own = app.db.select({ name: connectors.name }).from(connectors).where(eq(connectors.ownerUserId, userId)).all();
      if (own.length >= MAX_CONNECTORS) throw new HttpError(400, "too_many_connectors", t("connectors.error.many", { max: MAX_CONNECTORS }));
      const id = randomUUID();
      const secret: Secret = {
        url: input.url,
        ...(input.token ? { token: input.token, header: input.header || "Authorization" } : {}),
        ...(input.loopback !== undefined ? { loopback: input.loopback } : {}),
      };
      app.db
        .insert(connectors)
        .values({ id, ownerUserId: userId, name: freeName(input.name, own), secret: encryptSecret(key, JSON.stringify(secret)) })
        .run();
      return check(userId, id);
    },

    async update(userId: string, id: string, input: UpdateConnectorInput) {
      find(userId, id);
      const others = app.db
        .select({ id: connectors.id, name: connectors.name })
        .from(connectors)
        .where(eq(connectors.ownerUserId, userId))
        .all()
        .filter((c) => c.id !== id);
      const set = {
        ...(input.name !== undefined ? { name: freeName(input.name, others) } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.toolsOff ? { toolsOff: input.toolsOff } : {}),
      };
      if (Object.keys(set).length) app.db.update(connectors).set(set).where(eq(connectors.id, id)).run();
      if (input.enabled === false) await alone(id, () => forget(id));
      if (input.token === undefined && input.loopback === undefined) return { connector: infoOf(find(userId, id)) };
      await alone(id, async () => {
        const change: Partial<Secret> = {};
        if (input.token !== undefined) {
          change.token = input.token || undefined;
          change.header = input.token ? input.header || "Authorization" : undefined;
          change.tokens = undefined;
        }
        if (input.loopback !== undefined) {
          change.loopback = input.loopback;
          change.client = undefined;
          change.logins = undefined;
        }
        keep(id, change);
      });
      return check(userId, id);
    },

    async remove(userId: string, id: string) {
      find(userId, id);
      app.db.delete(connectors).where(eq(connectors.id, id)).run();
      await alone(id, () => forget(id));
    },

    /** Its person comes back from signing in. */
    async signedIn(userId: string | null, state: string, code: string, expectedId?: string) {
      const id = state.split(".")[0]!;
      if (expectedId && id !== expectedId) throw new HttpError(400, "login_mismatch", t("connectors.error.loginMismatch"));
      // The desktop app's own server: the browser one signs in with knows nobody there, and there is one person.
      if (!userId && app.config.desktop) userId = app.db.select({ id: connectors.ownerUserId }).from(connectors).where(eq(connectors.id, id)).get()?.id ?? null;
      if (!userId) throw notFound();
      find(userId, id);
      await alone(id, async () => {
        const secret = secretOf(id);
        const login = secret?.logins?.find((l) => l.state === state && l.until > Date.now());
        if (!login) throw new HttpError(400, "login_expired", t("connectors.error.loginExpired"));
        try {
          await auth(provider(id, { state, redirectUri: login.redirectUri }), {
            serverUrl: secret!.url,
            authorizationCode: code,
            fetchFn: request,
          });
        } catch (err) {
          throw new HttpError(400, "login_failed", cut(err instanceof Error ? err.message : String(err), 300));
        } finally {
          // Good once, whatever came of it.
          keep(id, { logins: secretOf(id)?.logins?.filter((l) => l.state !== state) });
        }
      });
      return check(userId, id);
    },

    async call(userId: string, id: string, tool: string, args: Record<string, unknown>): Promise<ConnectorCallResponse> {
      const row = find(userId, id);
      if (!row.enabled) throw new HttpError(409, "connector_off", `${row.name} is turned off.`);
      const ready = async () => {
        const client = await alone(id, () => opened(id));
        const now = find(userId, id);
        if (!client) {
          throw new HttpError(
            409,
            `connector_${now.state}`,
            now.state === "signin"
              ? `Your person has to sign in to ${now.name} again, in Nootion under AI agents › Connectors.`
              : `${now.name} doesn't answer (${[now.state, now.error].filter(Boolean).join(": ")}).`,
          );
        }
        if (!now.tools.some((x) => x.name === tool))
          throw new HttpError(404, "unknown_tool", `${now.name} has no tool "${cut(tool, 80)}": see connector_list.`);
        if (now.toolsOff.includes(tool)) throw new HttpError(403, "tool_off", `Your person turned "${tool}" of ${now.name} off.`);
        return client;
      };
      for (let round = 0; ; round++) {
        const client = await ready();
        try {
          const answer = await client.callTool({ name: tool, arguments: args }, undefined, {
            timeout: CALL_MS,
            resetTimeoutOnProgress: true,
            maxTotalTimeout: CALL_MS,
          });
          return readable(answer);
        } catch (err) {
          const code = (err as { code?: unknown }).code;
          // The key ran out, or the server forgot the connection: neither did anything yet. Anything else may have.
          if (!round && (err instanceof Unauthorized || code === 404)) {
            if (err instanceof Unauthorized) await alone(id, async () => expire(id, client));
            retire(id, client);
            continue;
          }
          if (typeof code === "number" && code < 0 && code !== -32001) {
            return { isError: true, content: [{ type: "text", text: cut((err as Error).message, 4000) }] };
          }
          retire(id, client);
          throw new HttpError(502, "connector_failed", `${row.name}: ${known(err).filter(Boolean).join(": ")}`);
        }
      }
    },

    async stop() {
      await Promise.all([...live.keys()].map(forget));
    },
  };

  /** The key was refused before its time: it is renewed as the next connection is made, once. */
  function expire(id: string, client: Client) {
    if (live.get(id)?.client !== client) return;
    const tokens = secretOf(id)?.tokens;
    if (tokens) keep(id, { tokens: { ...tokens, expiresAt: 1 } });
  }
}
export type Connectors = ReturnType<typeof createConnectors>;

function freeName(wanted: string, others: { name: string }[]) {
  const taken = new Set(others.map((o) => o.name.toLocaleLowerCase()));
  let name = wanted;
  for (let n = 2; taken.has(name.toLocaleLowerCase()); n++) name = `${wanted} ${n}`;
  return name;
}

/** What a tool answered, in the kinds every app shows, and not longer than one can read. */
function readable(answer: Record<string, unknown>): ConnectorCallResponse {
  const parts = (Array.isArray(answer.content) ? answer.content : []) as { type: string; text?: string }[];
  const given = parts.length ? parts : [{ type: "text", text: JSON.stringify(answer.structuredContent ?? answer.toolResult ?? {}) }];
  let room = MAX_TEXT;
  const content = given.map((part) => {
    if (part.type !== "text") return part;
    const said = part.text ?? "";
    const text = said.length > room ? `${said.slice(0, room)}\n… (${said.length - room} characters more)` : said;
    room = Math.max(0, room - said.length);
    return { type: "text", text };
  });
  return { content, isError: answer.isError === true };
}
