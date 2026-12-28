import { z } from "zod";

/** The MCP servers a person connects for their agents: reached through Nootion, which keeps the keys. */

export const MAX_CONNECTORS = 30;

export interface ConnectorTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** It only reads, by its own account. */
  readOnly: boolean;
  /** Taken away from the agents. */
  off: boolean;
}

/**
 * ok; signin: its person has to sign in; or why it doesn't work: unreachable, refused (the key), token_needed (it lets
 * nobody sign in by themselves), private (an address of the server's own network), unreadable (APP_SECRET changed),
 * failed (`error` tells what it said).
 */
export const CONNECTOR_STATES = ["ok", "signin", "unreachable", "refused", "token_needed", "private", "unreadable", "failed"] as const;
export type ConnectorState = (typeof CONNECTOR_STATES)[number];

export interface ConnectorInfo {
  id: string;
  name: string;
  /** Only for its owner in Nootion, never for an agent: it may hold a key. */
  url: string | null;
  enabled: boolean;
  state: ConnectorState;
  error: string;
  /** The header its key goes in; empty without one. */
  header: string;
  /** Uses a loopback OAuth redirect URI (127.0.0.1) where the person pastes the callback URL back into Nootion. */
  loopback: boolean;
  tools: ConnectorTool[];
}

export interface ConnectorsResponse {
  connectors: ConnectorInfo[];
}
export interface ConnectorResponse {
  connector: ConnectorInfo;
  /** Where its person signs in. */
  authorizeUrl?: string;
}
export interface ConnectorCallResponse {
  content: unknown[];
  isError: boolean;
}

const name = z.string().trim().min(1).max(60);
const url = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => {
    try {
      const u = new URL(v);
      return /^https?:$/.test(u.protocol) && !u.username && !u.password;
    } catch {
      return false;
    }
  }, "http(s)://…");
const token = z
  .string()
  .trim()
  .max(8000)
  .regex(/^[\x20-\x7e]*$/);
// Not those the protocol itself uses.
const header = z
  .string()
  .trim()
  .max(80)
  .regex(/^(?!(?:host|content-length|content-type|accept|cookie|connection|transfer-encoding|mcp-.*)$)[A-Za-z0-9-]*$/i);

export const createConnectorSchema = z.object({
  name,
  url,
  token: token.optional(),
  header: header.optional(),
  loopback: z.boolean().optional(),
});
export const updateConnectorSchema = z.object({
  name: name.optional(),
  enabled: z.boolean().optional(),
  /** Empty: none any more. */
  token: token.optional(),
  header: header.optional(),
  loopback: z.boolean().optional(),
  toolsOff: z.array(z.string().max(200)).max(1000).optional(),
});
export const connectorCallbackSchema = z
  .object({
    callbackUrl: z.string().trim().min(1).max(8000).optional(),
    connectorId: z.string().trim().min(1).max(100).optional(),
    state: z.string().max(300).optional(),
    code: z.string().max(4000).optional(),
    error: z.string().max(500).optional(),
  })
  .refine((v) => Boolean(v.callbackUrl || v.state), "state or callbackUrl required");
export const connectorCallSchema = z.object({ tool: z.string().min(1).max(200), arguments: z.record(z.string(), z.unknown()).optional() });
export type CreateConnectorInput = z.infer<typeof createConnectorSchema>;
export type UpdateConnectorInput = z.infer<typeof updateConnectorSchema>;

/** Extracts OAuth callback parameters from a pasted loopback callback URL (or query string). */
export function parseConnectorCallbackUrl(raw: string): { state?: string; code?: string; error?: string } | null {
  const trimmed = raw
    .trim()
    .replace(/^<(.+)>$/, "$1")
    .trim();
  if (!trimmed) return null;
  let params: URLSearchParams;
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      params = new URL(trimmed).searchParams;
    } else if (trimmed.startsWith("?")) {
      params = new URLSearchParams(trimmed.slice(1));
    } else if (trimmed.includes("code=") || trimmed.includes("state=") || trimmed.includes("error=")) {
      params = new URLSearchParams(trimmed);
    } else {
      return null;
    }
  } catch {
    return null;
  }
  const state = params.get("state") ?? undefined;
  const code = params.get("code") ?? undefined;
  const error = params.get("error_description") ?? params.get("error") ?? undefined;
  if (!state && !code && !error) return null;
  return { state, code, error };
}
