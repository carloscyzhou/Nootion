import { z } from "zod";

/** Proxy protocols an isolated runner account may use. Empty / omitted means no proxy. */
export const RUNNER_ACCOUNT_PROXY_PROTOCOLS = ["http", "https", "socks5", "socks5h"] as const;
export type RunnerAccountProxyProtocol = (typeof RUNNER_ACCOUNT_PROXY_PROTOCOLS)[number];

/** Full proxy settings, including the optional password that never leaves the owner runner or encrypted storage. */
export interface RunnerAccountProxyConfig {
  protocol: RunnerAccountProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

/** Sanitized proxy status for the web UI, logs, and MCP: no username or password. */
export interface RunnerAccountProxyInfo {
  protocol: RunnerAccountProxyProtocol;
  hostPort: string;
  hasAuth: boolean;
}

const HOSTNAME =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*$/;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^\[?[0-9a-fA-F:]+\]?$/;

/**
 * True when `host` is a hostname, IPv4 address, or IPv6 address without a scheme or path.
 * @param host Candidate proxy host.
 */
export function isRunnerAccountProxyHost(host: string): boolean {
  const value = host.trim();
  if (!value || value.length > 253) return false;
  if (IPV4.test(value)) return value.split(".").every((part) => Number(part) <= 255);
  if (value.includes(":")) return IPV6.test(value);
  return HOSTNAME.test(value);
}

/** Optional proxy on add/restore login. `null`, omitted, or protocol `none` means no proxy. */
export const runnerAccountProxyInput = z
  .union([
    z.null(),
    z.object({
      protocol: z.enum(["none", ...RUNNER_ACCOUNT_PROXY_PROTOCOLS]),
      host: z.string().trim().max(253).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      username: z.string().trim().max(120).optional(),
      password: z.string().max(200).optional(),
    }),
  ])
  .optional()
  .refine(
    (value) =>
      value == null ||
      value.protocol === "none" ||
      (Boolean(value.host && isRunnerAccountProxyHost(value.host)) &&
        typeof value.port === "number" &&
        value.port >= 1 &&
        value.port <= 65535),
    { message: "Proxy host and port (1-65535) are required." },
  );

export type RunnerAccountProxyInput = z.infer<typeof runnerAccountProxyInput>;

/** Owner update of an existing account proxy. `null` or protocol `none` clears it. */
export const runnerAccountProxyUpdateInput = z.object({
  proxy: z.union([
    z.null(),
    z.object({
      protocol: z.enum(["none", ...RUNNER_ACCOUNT_PROXY_PROTOCOLS]),
      host: z.string().trim().max(253).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      username: z.string().trim().max(120).optional(),
      password: z.string().max(200).optional(),
    }),
  ]),
}).refine(
  (value) =>
    value.proxy == null ||
    value.proxy.protocol === "none" ||
    (Boolean(value.proxy.host && isRunnerAccountProxyHost(value.proxy.host)) &&
      typeof value.proxy.port === "number" &&
      value.proxy.port >= 1 &&
      value.proxy.port <= 65535),
  { message: "Proxy host and port (1-65535) are required." },
);

export type RunnerAccountProxyUpdateInput = z.infer<typeof runnerAccountProxyUpdateInput>;

/**
 * Normalizes login/form proxy input. Returns null when no proxy should be used.
 * @param raw Untrusted proxy payload.
 */
export function parseRunnerAccountProxy(raw: unknown): RunnerAccountProxyConfig | null {
  if (raw == null || raw === "") return null;
  if (typeof raw !== "object") return null;
  const input = raw as Record<string, unknown>;
  const protocol = typeof input.protocol === "string" ? input.protocol.trim().toLowerCase() : "";
  if (!protocol || protocol === "none") return null;
  if (!(RUNNER_ACCOUNT_PROXY_PROTOCOLS as readonly string[]).includes(protocol)) return null;
  const host = typeof input.host === "string" ? input.host.trim() : "";
  const port = typeof input.port === "number" ? input.port : typeof input.port === "string" ? Number(input.port) : NaN;
  if (!isRunnerAccountProxyHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const username = typeof input.username === "string" ? input.username.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";
  return {
    protocol: protocol as RunnerAccountProxyProtocol,
    host,
    port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

function hostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * Builds a proxy URL. SOCKS5 uses `socks5h` so hostnames resolve through the proxy.
 * User and password are URL-encoded.
 * @param proxy Validated proxy settings.
 */
export function runnerAccountProxyUrl(proxy: RunnerAccountProxyConfig | null | undefined): string | null {
  if (!proxy) return null;
  const scheme = proxy.protocol === "socks5" ? "socks5h" : proxy.protocol;
  const auth = proxy.username
    ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password ?? "")}@`
    : "";
  return `${scheme}://${auth}${hostForUrl(proxy.host)}:${proxy.port}`;
}

/**
 * Standard proxy environment variables for a configured account. Empty when no proxy is set.
 * @param proxy Validated proxy settings.
 */
export function runnerAccountProxyEnv(proxy: RunnerAccountProxyConfig | null | undefined): Record<string, string> {
  const url = runnerAccountProxyUrl(proxy);
  if (!url) return {};
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
  };
}

/**
 * Public proxy status: protocol, `host:port`, and whether authentication is set.
 * @param proxy Stored or submitted proxy settings.
 */
export function sanitizeRunnerAccountProxy(
  proxy:
        | (Partial<Omit<RunnerAccountProxyConfig, "username" | "password">> & {
            username?: string | null;
            password?: string | null;
            hasAuth?: boolean;
          })
    | null
    | undefined,
): RunnerAccountProxyInfo | null {
  if (!proxy?.protocol || !proxy.host || !proxy.port) return null;
  if (!(RUNNER_ACCOUNT_PROXY_PROTOCOLS as readonly string[]).includes(proxy.protocol)) return null;
  return {
    protocol: proxy.protocol,
    hostPort: `${proxy.host}:${proxy.port}`,
    hasAuth: Boolean(proxy.hasAuth || proxy.username || proxy.password),
  };
}

/** Drops the password from a command payload proxy object. */
export function publicRunnerAccountProxy(raw: unknown): Record<string, unknown> | null {
  const proxy = parseRunnerAccountProxy(raw);
  if (!proxy) return raw && typeof raw === "object" && (raw as { protocol?: string }).protocol === "none" ? { protocol: "none" } : null;
  const { password: _password, ...rest } = proxy;
  return rest;
}
