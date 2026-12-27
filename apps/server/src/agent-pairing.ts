import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { atLeast, WORKSPACE_ROLE_TO_PAGE_ROLE, type AgentKind, type AgentPairing, type AgentPairResponse, type NewAgentPairing } from "@nootion/shared";
import { hashToken } from "./auth/tokens.js";
import { users, workspaces } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { getWorkspaceRole } from "./permissions.js";

/** How long the command shown by "Connect agents" works. */
const PAIRING_MS = 15 * 60_000;
/** Letters and digits that can't be mistaken for one another: 32 of them, 5 bits each. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PAIRING_CODE = /^[A-Z2-9]{20}$/;

/** What agents of each kind are called: "claude-laptop". */
const SHORT: Record<AgentKind, string> = { "claude-code": "claude", codex: "codex", antigravity: "agy", other: "agent" };

interface Pairing {
  id: string;
  codeHash: string;
  spaceId: string;
  userId: string;
  expiresAt: number;
  agents: AgentPairing["agents"] | null;
}

/** The computer's name as part of an agent's: what can follow an "@". */
function machineName(machine: string): string {
  return machine
    .toLowerCase()
    .replace(/\.(local|lan|home)$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/**
 * Connects the CLIs of a computer without anyone handling a key: a signed-in person asks for a command, pastes it in a
 * terminal, and the code in it is exchanged, once and within minutes, for one identity per CLI found there.
 * Kept in memory: a restart only means asking for another command.
 */
export function createAgentPairing(app: FastifyInstance) {
  const { db } = app;
  const pairings = new Map<string, Pairing>();

  const forgetOld = (now: number) => {
    // Kept a while after they end, for the page that waits for them.
    for (const [id, p] of pairings) if (now - p.expiresAt > PAIRING_MS) pairings.delete(id);
  };

  const view = (p: Pairing, now: number): AgentPairing => ({
    id: p.id,
    status: p.agents ? "connected" : now >= p.expiresAt ? "expired" : "waiting",
    expiresAt: new Date(p.expiresAt).toISOString(),
    agents: p.agents ?? [],
  });

  function create(spaceId: string, userId: string, now = Date.now()): NewAgentPairing {
    forgetOld(now);
    const code = [...randomBytes(20)].map((b) => ALPHABET[b % 32]).join("");
    const pairing: Pairing = { id: randomUUID(), codeHash: hashToken(code), spaceId, userId, expiresAt: now + PAIRING_MS, agents: null };
    pairings.set(pairing.id, pairing);
    const url = `${app.config.appUrl}/api/agents/connect/${code}`;
    return { ...view(pairing, now), command: `curl -fsSL ${url} | sh`, windowsCommand: `irm ${url}.ps1 | iex` };
  }

  function get(spaceId: string, userId: string, id: string, now = Date.now()): AgentPairing {
    const p = pairings.get(id);
    if (!p || p.spaceId !== spaceId || p.userId !== userId) throw notFound();
    return view(p, now);
  }

  function redeem(input: { code: string; machine: string; agents: { kind: AgentKind; previousTokens: string[] }[] }, now = Date.now()): AgentPairResponse {
    const hash = hashToken(input.code);
    const p = [...pairings.values()].find((x) => x.codeHash === hash);
    if (!p || p.agents || now >= p.expiresAt) {
      throw new HttpError(410, "pairing_expired", "This command was already used or has expired: get a new one in Nootion.");
    }
    // The person may have lost their access since they asked for the command.
    const user = db.select({ disabled: users.disabled }).from(users).where(eq(users.id, p.userId)).get();
    const role = getWorkspaceRole(db, p.userId, p.spaceId);
    const space = db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, p.spaceId)).get();
    if (!user || user.disabled || !space || !role || !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[role], "editor")) {
      throw new HttpError(403, "forbidden", "Editor or owner role in this space is required.");
    }
    const kinds = new Map(input.agents.map((a) => [a.kind, a]));
    const machine = machineName(input.machine);
    const connected = [...kinds.values()].map((a) =>
      app.agentCollab.connectAgent(p.spaceId, p.userId, {
        kind: a.kind,
        name: machine ? `${SHORT[a.kind]}-${machine}` : SHORT[a.kind],
        previousTokens: a.previousTokens,
      }),
    );
    p.agents = connected.map(({ agent }) => ({ id: agent.id, name: agent.name, kind: agent.kind }));
    app.liveEvents.notifyAgentsChanged(p.spaceId);
    return { baseUrl: app.config.appUrl, spaceId: p.spaceId, spaceName: space.name, agents: connected };
  }

  return { create, get, redeem };
}

export type AgentPairingService = ReturnType<typeof createAgentPairing>;

/** The script behind the command: fetches the runner, which finds the CLIs and connects them. */
export function connectScript(appUrl: string, code: string, shell: "sh" | "ps1"): string {
  if (shell === "ps1") {
    return `$ErrorActionPreference = "Stop"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Host "Node.js 20+ is required: https://nodejs.org"; return }
$dir = Join-Path $HOME ".nootion"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$runner = Join-Path $dir "runner.mjs"
Invoke-WebRequest -UseBasicParsing -Uri "${appUrl}/api/agents/runner.mjs" -OutFile $runner
node $runner connect --url "${appUrl}" --code "${code}"
`;
  }
  return `#!/bin/sh
set -eu
command -v node >/dev/null 2>&1 || { echo "Node.js 20+ is required: https://nodejs.org" >&2; exit 1; }
umask 077
dir="$HOME/.nootion"
mkdir -p "$dir"
curl -fsSL "${appUrl}/api/agents/runner.mjs" -o "$dir/runner.mjs.new"
mv "$dir/runner.mjs.new" "$dir/runner.mjs"
node "$dir/runner.mjs" connect --url "${appUrl}" --code "${code}"
`;
}

let bundled: Promise<string> | null = null;

/** The runner as one file: next to the built server, or bundled from its sources in development. */
export function runnerSource(): Promise<string> {
  bundled ??= (async () => {
    const built = new URL("./runner.mjs", import.meta.url);
    if (fs.existsSync(built)) return fs.readFileSync(built, "utf8");
    const { bundleRunner } = (await import(new URL("../runner-bundle.mjs", import.meta.url).href)) as { bundleRunner: () => Promise<string> };
    return bundleRunner();
  })().catch((err) => {
    bundled = null;
    throw err;
  });
  return bundled;
}
