import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import type { AgentKind, AgentPairing, AgentPairResponse, NewAgentPairing } from "@nootion/shared";
import { hashToken } from "./auth/tokens.js";
import { users, workspaces } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { canEditSpace } from "./permissions.js";

/** How long the command shown by "Connect agents" works. */
const PAIRING_MS = 15 * 60_000;
/** Letters and digits that can't be mistaken for one another: 32 of them, 5 bits each. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PAIRING_CODE = /^[A-Z2-9]{20}$/;

/** What agents of each kind are called: "claude-laptop". */
const SHORT: Record<AgentKind, string> = {
  "claude-code": "claude",
  codex: "codex",
  antigravity: "agy",
  "claude-desktop": "claude-desktop",
  "grok-build": "grok",
  other: "agent",
};

interface Pairing {
  id: string;
  codeHash: string;
  /** The space it was asked from. */
  spaceId: string;
  /** The spaces the agents are let in, and whether also in those the person gets later. */
  spaceIds: string[];
  newSpaces: boolean;
  /** What to call the computer, when the person said it. */
  machine: string;
  /** The command lines to connect; none named: all those found. */
  kinds: AgentKind[];
  userId: string;
  expiresAt: number;
  agents: AgentPairing["agents"] | null;
}

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");

/** The computer's name as part of an agent's: what can follow an "@", without the network it is on. */
const machineName = (machine: string) => slug(machine.split(".")[0]!);
/** The same, as it was made before: to rename the agents that still have it. */
const formerMachineName = (machine: string) => slug(machine.toLowerCase().replace(/\.(local|lan|home)$/, ""));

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
    spaceIds: p.spaceIds,
    newSpaces: p.newSpaces,
    agents: p.agents ?? [],
  });

  function create(
    spaceId: string,
    userId: string,
    now = Date.now(),
    chosen: { spaceIds?: string[]; newSpaces?: boolean; machine?: string; kinds?: AgentKind[] } = {},
  ): NewAgentPairing {
    forgetOld(now);
    const code = [...randomBytes(20)].map((b) => ALPHABET[b % 32]).join("");
    const pairing: Pairing = {
      id: randomUUID(),
      codeHash: hashToken(code),
      spaceId,
      spaceIds: chosen.spaceIds ?? [spaceId],
      newSpaces: chosen.newSpaces ?? false,
      machine: chosen.machine ?? "",
      kinds: chosen.kinds ?? [],
      userId,
      expiresAt: now + PAIRING_MS,
      agents: null,
    };
    pairings.set(pairing.id, pairing);
    const url = `${app.config.appUrl}/api/agents/connect/${code}`;
    return { ...view(pairing, now), command: `curl -fsSL ${url} | sh`, windowsCommand: `irm ${url}.ps1 | iex` };
  }

  function get(spaceId: string, userId: string, id: string, now = Date.now()): AgentPairing {
    const p = pairings.get(id);
    if (!p || p.spaceId !== spaceId || p.userId !== userId) throw notFound();
    return view(p, now);
  }

  /** Other spaces, or a name for the computer, chosen while the command is on the screen: it stays the same. */
  function choose(
    spaceId: string,
    userId: string,
    id: string,
    chosen: { spaceIds: string[]; newSpaces: boolean; machine?: string; kinds?: AgentKind[] },
    now = Date.now(),
  ): AgentPairing {
    const p = pairings.get(id);
    if (!p || p.spaceId !== spaceId || p.userId !== userId) throw notFound();
    if (!p.agents) Object.assign(p, chosen);
    return view(p, now);
  }

  function redeem(
    input: { code: string; machine: string; name?: string; agents: { kind: AgentKind; previousTokens: string[] }[] },
    now = Date.now(),
  ): AgentPairResponse {
    const hash = hashToken(input.code);
    const p = [...pairings.values()].find((x) => x.codeHash === hash);
    if (!p || p.agents || now >= p.expiresAt) {
      throw new HttpError(410, "pairing_expired", "This command was already used or has expired: get a new one in Nootion.");
    }
    // The person may have lost their access since they asked for the command.
    const user = db.select({ disabled: users.disabled }).from(users).where(eq(users.id, p.userId)).get();
    const spaceIds = p.spaceIds.filter((id) => canEditSpace(db, p.userId, id));
    if (!user || user.disabled || !spaceIds.length) throw new HttpError(403, "forbidden", "Editor or owner role in this space is required.");
    const kinds = new Map(input.agents.filter((a) => !p.kinds.length || p.kinds.includes(a.kind)).map((a) => [a.kind, a]));
    // Told in the terminal; the command still works once it is installed, or chosen otherwise.
    if (!kinds.size)
      throw new HttpError(
        400,
        "not_found_here",
        `Not found on this computer: ${p.kinds.join(", ")}. Install it, or choose another one in Nootion, then run the command again.`,
      );
    const said = p.machine || input.name;
    const machine = said ? "" : machineName(input.machine);
    const former = formerMachineName(input.machine);
    const nameOf = new Map(
      db
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .all()
        .map((w) => [w.id, w.name]),
    );
    const connected = [...kinds.values()].map((a) => {
      const { token, memberships } = app.agentCollab.connectAgent(spaceIds, p.userId, {
        kind: a.kind,
        // A name somebody chose stays as they wrote it, and is given also to an agent that had another one.
        name: said ? (kinds.size > 1 ? `${said}-${SHORT[a.kind]}` : said) : machine ? `${SHORT[a.kind]}-${machine}` : SHORT[a.kind],
        chosenName: !!said,
        formerName: former ? `${SHORT[a.kind]}-${former}` : undefined,
        previousTokens: a.previousTokens,
        newSpaces: p.newSpaces,
      });
      return {
        token,
        agent: memberships.find((m) => m.spaceId === p.spaceId) ?? memberships[0]!,
        spaces: memberships.map((m) => ({ id: m.spaceId, name: nameOf.get(m.spaceId) ?? "" })),
      };
    });
    p.agents = connected.map(({ agent }) => ({ id: agent.id, name: agent.name, kind: agent.kind }));
    for (const id of new Set([p.spaceId, ...connected.flatMap((c) => c.spaces.map((x) => x.id))])) app.liveEvents.notifyAgentsChanged(id);
    return { baseUrl: app.config.appUrl, agents: connected };
  }

  return { create, get, choose, redeem };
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
node "$dir/runner.mjs" connect --url "${appUrl}" --code "${code}" "$@"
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
