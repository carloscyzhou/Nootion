import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { AGENT_CLI_KINDS, isBuiltInCli, type AgentKind, type AgentPairing, type AgentPairResponse, type NewAgentPairing } from "@nootion/shared";
import { hashToken } from "./auth/tokens.js";
import { agentComputers, agentIdentities, agents, users, workspaces } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { getWorkspaceRole } from "./permissions.js";

/** How long the command shown by "Connect agents" works. */
const PAIRING_MS = 15 * 60_000;
/** Max redemptions for a multi-use account pairing within its 15-minute window. */
const MAX_MULTI_USES = 20;
/** Letters and digits that can't be mistaken for one another: 32 of them, 5 bits each. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PAIRING_CODE = /^[A-Z2-9]{20}$/;

/** What agents of each kind are called: "claude-laptop". */
const SHORT: Record<string, string> = {
  "claude-code": "claude",
  antigravity: "agy",
  "gemini-cli": "gemini",
  "grok-build": "grok",
  "qwen-code": "qwen",
  "kimi-code": "kimi",
  other: "agent",
};
const shortOf = (kind: AgentKind) => SHORT[kind] ?? kind;
/** The most command lines of one computer. */
const PER_COMPUTER = 20;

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
  multiUse: boolean;
  uses: number;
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
    status:
      now >= p.expiresAt
        ? "expired"
        : p.multiUse
          ? p.uses >= MAX_MULTI_USES
            ? "connected"
            : "waiting"
          : p.agents
            ? "connected"
            : "waiting",
    expiresAt: new Date(p.expiresAt).toISOString(),
    spaceIds: p.spaceIds,
    newSpaces: p.newSpaces,
    agents: p.agents ?? [],
  });

  function create(
    spaceId: string,
    userId: string,
    now = Date.now(),
    chosen: { spaceIds?: string[]; newSpaces?: boolean; multiUse?: boolean; machine?: string; kinds?: AgentKind[] } = {},
  ): NewAgentPairing {
    forgetOld(now);
    const code = [...randomBytes(20)].map((b) => ALPHABET[b % 32]).join("");
    const pairing: Pairing = {
      id: randomUUID(),
      codeHash: hashToken(code),
      spaceId,
      spaceIds: chosen.spaceIds ?? [spaceId],
      newSpaces: chosen.newSpaces ?? true,
      machine: chosen.machine ?? "",
      kinds: chosen.kinds ?? [],
      userId,
      expiresAt: now + PAIRING_MS,
      multiUse: chosen.multiUse ?? false,
      uses: 0,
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

  const connectError = () => new HttpError(403, "forbidden", "Membership in this space is required.");
  const spaceNames = () =>
    new Map(
      db
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .all()
        .map((w) => [w.id, w.name]),
    );
  const newComputerToken = () => `ntc_${randomBytes(32).toString("base64url")}`;

  function redeem(
    input: {
      code: string;
      machine: string;
      name?: string;
      agents: { kind: AgentKind; previousTokens: string[]; accountFingerprint?: string; accountId?: string; name?: string }[];
      computerToken?: string;
    },
    now = Date.now(),
  ): AgentPairResponse {
    const hash = hashToken(input.code);
    const p = [...pairings.values()].find((x) => x.codeHash === hash);
    if (!p) {
      throw new HttpError(410, "pairing_not_found", "This pairing code is no longer valid (the server may have restarted): get a new one in Nootion.");
    }
    if (now >= p.expiresAt) {
      throw new HttpError(410, "pairing_expired", "This command has expired: get a new one in Nootion.");
    }
    if (p.multiUse ? p.uses >= MAX_MULTI_USES : !!p.agents) {
      throw new HttpError(410, "pairing_used", "This command was already used: get a new one in Nootion.");
    }
    // The person may have lost their access since they asked for the command.
    const user = db.select({ disabled: users.disabled }).from(users).where(eq(users.id, p.userId)).get();
    const spaceIds = p.spaceIds.filter((id) => getWorkspaceRole(db, p.userId, id));
    if (!user || user.disabled || !spaceIds.length) throw connectError();
    // Those added by hand on the computer were chosen there.
    // Deduplicate by (kind, accountId) and also by (kind, accountFingerprint) so the same CLI account never creates two agents.
    const entries = new Map<string, (typeof input.agents)[number]>();
    const seenFingerprints = new Set<string>();
    for (const a of input.agents) {
      if (p.kinds.length && !p.kinds.includes(a.kind) && isBuiltInCli(a.kind)) continue;
      const fp = a.accountFingerprint?.trim();
      if (fp) {
        const fpKey = `${a.kind}::${fp}`;
        if (seenFingerprints.has(fpKey)) continue;
        seenFingerprints.add(fpKey);
      }
      const key = `${a.kind}::${a.accountId ?? ""}`;
      if (!entries.has(key)) entries.set(key, a);
    }
    // Told in the terminal; the command still works once it is installed, or chosen otherwise.
    if (!entries.size)
      throw new HttpError(
        400,
        "not_found_here",
        `Not found on this computer: ${p.kinds.join(", ")}. Install it, or choose another one in Nootion, then run the command again.`,
      );
    const said = p.machine || input.name;
    const machine = said ? "" : machineName(input.machine);
    const former = formerMachineName(input.machine);
    const nameOf = spaceNames();
    const computerToken = newComputerToken();
    const about = {
      tokenHash: hashToken(computerToken),
      machine: input.machine,
      name: said ?? "",
      skippedKinds: p.kinds.length ? AGENT_CLI_KINDS.filter((k) => !p.kinds.includes(k)) : [],
    };
    const known = input.computerToken
      ? db
          .select()
          .from(agentComputers)
          .where(eq(agentComputers.tokenHash, hashToken(input.computerToken)))
          .get()
      : undefined;
    const computer =
      known?.ownerUserId === p.userId
        ? db.update(agentComputers).set(about).where(eq(agentComputers.id, known.id)).returning().get()
        : db
            .insert(agentComputers)
            .values({ id: randomUUID(), ownerUserId: p.userId, ...about, createdAt: new Date(now) })
            .returning()
            .get();
    const mainCount = [...entries.values()].filter((a) => !a.accountId).length;
    const connected = [...entries.values()].map((a) => {
      const entryName = a.name?.trim();
      const resolvedName = entryName
        ? entryName
        : said
          ? mainCount > 1
            ? `${said}-${shortOf(a.kind)}`
            : said
          : machine
            ? `${shortOf(a.kind)}-${machine}`
            : shortOf(a.kind);
      const { token, memberships } = app.agentCollab.connectAgent(spaceIds, p.userId, {
        kind: a.kind,
        // A name somebody chose stays as they wrote it, and is given also to an agent that had another one.
        name: resolvedName,
        chosenName: !!(entryName || said),
        formerName: !entryName && former ? `${shortOf(a.kind)}-${former}` : undefined,
        previousTokens: a.previousTokens,
        newSpaces: p.newSpaces,
        computerId: a.accountId ? undefined : computer.id,
        accountFingerprint: a.accountFingerprint,
      });
      return {
        token,
        agent: memberships.find((m) => m.spaceId === p.spaceId) ?? memberships[0]!,
        spaces: memberships.map((m) => ({ id: m.spaceId, name: nameOf.get(m.spaceId) ?? "" })),
        ...(a.accountId ? { accountId: a.accountId } : {}),
      };
    });
    p.uses += 1;
    const added = connected.map(({ agent }) => ({ id: agent.id, name: agent.name, kind: agent.kind }));
    p.agents = p.multiUse && p.agents ? [...p.agents, ...added] : added;
    for (const id of new Set([p.spaceId, ...connected.flatMap((c) => c.spaces.map((x) => x.id))])) app.liveEvents.notifyAgentsChanged(id);
    return { baseUrl: app.config.appUrl, computerToken, agents: connected };
  }

  /**
   * Command lines installed on a connected computer since: agents like those it has, in the same spaces. Never one the
   * person left out, or disconnected: only they bring it back, by connecting the computer again.
   */
  function addFound(input: { computerToken: string; kinds: AgentKind[] }): AgentPairResponse {
    const computer = db
      .select()
      .from(agentComputers)
      .where(eq(agentComputers.tokenHash, hashToken(input.computerToken)))
      .get();
    const its = computer ? db.select().from(agentIdentities).where(eq(agentIdentities.computerId, computer.id)).all() : [];
    const there = its.filter((i) => !i.revokedAt);
    if (!computer || !there.length) throw new HttpError(410, "computer_disconnected", "This computer was disconnected in Nootion: connect it again there.");
    const user = db.select({ disabled: users.disabled }).from(users).where(eq(users.id, computer.ownerUserId)).get();
    const spaceIds = [
      ...new Set(
        there.flatMap((i) =>
          db
            .select()
            .from(agents)
            .where(eq(agents.identityId, i.id))
            .all()
            .flatMap((m) => (m.revokedAt ? [] : [m.spaceId])),
        ),
      ),
    ].filter((id) => getWorkspaceRole(db, computer.ownerUserId, id));
    if (!user || user.disabled || !spaceIds.length) throw connectError();
    const had = new Set(its.map((i) => i.kind));
    const kinds = [...new Set(input.kinds)].filter((k) => !had.has(k) && !computer.skippedKinds.includes(k)).slice(0, Math.max(0, PER_COMPUTER - there.length));
    const nameOf = spaceNames();
    const machine = machineName(computer.machine);
    const connected = kinds.map((kind) => {
      const { token, memberships } = app.agentCollab.connectAgent(spaceIds, computer.ownerUserId, {
        kind,
        name: computer.name ? `${computer.name}-${shortOf(kind)}` : machine ? `${shortOf(kind)}-${machine}` : shortOf(kind),
        previousTokens: [],
        newSpaces: there.some((i) => i.newSpaces),
        computerId: computer.id,
      });
      return { token, agent: memberships[0]!, spaces: memberships.map((m) => ({ id: m.spaceId, name: nameOf.get(m.spaceId) ?? "" })) };
    });
    if (connected.length) for (const id of spaceIds) app.liveEvents.notifyAgentsChanged(id);
    return { baseUrl: app.config.appUrl, computerToken: input.computerToken, agents: connected };
  }

  return { create, get, choose, redeem, addFound };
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
