import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** "3.1.0" from "v3.1.0", "3.1.0-beta.1"…; null when it isn't a version. */
export function parseVersion(
  v: string | undefined | null,
): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v?.trim() ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function isNewer(candidate: string, than: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(than);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  // Same upstream version: the fork's own number ("6.2.0-fork.2" over "6.2.0-fork.1").
  const [x, y] = [forkNumber(candidate), forkNumber(than)];
  return x !== null && y !== null && x > y;
}

/** The fork's own number: 4 in "6.2.0-fork.4", null for upstream's versions. */
export function forkNumber(v: string): number | null {
  const m = /-fork\.(\d+)$/.exec(v.trim());
  return m ? Number(m[1]) : null;
}

/** How the server is installed: a git checkout is updated from Administration, an image by pulling it again. */
export function installKind(sourceCheckout: boolean): "source" | "docker" | "other" {
  if (sourceCheckout) return "source";
  return process.env.NOOTION_VERSION || fs.existsSync("/.dockerenv") ? "docker" : "other";
}

/** Where a fork's builds look for the next one: the version written on its branch (GitHub's API, as for releases). */
export const FORK_VERSION_URL = "https://api.github.com/repos/carloscyzhou/Nootion/contents/apps/server/package.json?ref=develop";
const FORK_CHANGES = "https://github.com/carloscyzhou/Nootion/commits/develop";

/**
 * The running version: the image's (NOOTION_VERSION, set from the release tag), or else the one in package.json
 * followed by "-dev" (development, or an image built from a branch), unless it is already a pre-release (this fork's).
 */
export function currentVersion(): string {
  const env = process.env.NOOTION_VERSION;
  if (parseVersion(env)) return env!.replace(/^v/, "");
  try {
    const pkg = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    );
    const version = (
      JSON.parse(fs.readFileSync(pkg, "utf8")) as { version?: string }
    ).version;
    // This fork's builds ("5.0.0-fork.4": upstream's version, then its own number) are shown as they are.
    if (parseVersion(version)) return version!.includes("-") ? version! : `${version}-dev`;
  } catch {
    // No package.json next to the code.
  }
  return "dev";
}

/**
 * A stamp that changes when this server's code changes, even if package.json stays on the same fork version.
 * Clients compare it to decide whether to show the refresh banner.
 */
export function clientBuild(): string {
  const fromEnv = process.env.NOOTION_BUILD?.trim();
  if (fromEnv) return fromEnv;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const roots = [path.resolve(here, "../../.."), path.resolve(here, "../../../.."), process.cwd()];
  for (const root of roots) {
    const commit = readGitHead(root);
    if (commit) return commit;
  }
  for (const candidate of [
    path.join(here, "../../web/dist/index.html"),
    path.join(here, "../../../web/dist/index.html"),
    path.join(process.cwd(), "apps/web/dist/index.html"),
  ]) {
    try {
      const stat = fs.statSync(candidate);
      return `web-${Math.trunc(stat.mtimeMs)}-${stat.size}`;
    } catch {
      // The built client is not next to this process.
    }
  }
  return currentVersion();
}

/** Reads the current commit from a git checkout, including worktrees that point at a gitdir file. */
function readGitHead(root: string): string | null {
  try {
    const gitPath = path.join(root, ".git");
    const gitStat = fs.statSync(gitPath);
    const gitDir = gitStat.isDirectory()
      ? gitPath
      : path.resolve(root, fs.readFileSync(gitPath, "utf8").replace(/^gitdir:\s*/, "").trim());
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 12);
    const ref = /^ref:\s*(.+)$/.exec(head)?.[1];
    if (!ref) return null;
    const refFile = path.join(gitDir, ref);
    if (fs.existsSync(refFile)) return fs.readFileSync(refFile, "utf8").trim().slice(0, 12);
    const packed = fs.readFileSync(path.join(gitDir, "packed-refs"), "utf8");
    const line = packed.split("\n").find((row) => row.endsWith(` ${ref}`));
    return line ? line.slice(0, 12) : null;
  } catch {
    return null;
  }
}

export interface LatestRelease {
  version: string;
  url: string;
  publishedAt: string | null;
}

const EVERY_MS = 12 * 3600_000;

/** Asks GitHub for the latest release, at start and twice a day, for administrators. */
export function createUpdates(opts: {
  enabled: boolean;
  /** Upstream's latest release. */
  url: string;
  /** The version on the fork's branch, asked by the fork's builds only. */
  forkUrl?: string;
  current?: () => string;
  log: { warn: (o: unknown, msg: string) => void };
}) {
  const current = opts.current ?? currentVersion;
  let latest: LatestRelease | null = null;
  let upstream: LatestRelease | null = null;
  let error: string | null = null;
  let checkedAt: Date | null = null;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;

  async function ask(url: string, accept: string): Promise<unknown> {
    const res = await fetch(url, { headers: { accept, "user-agent": "Nootion update check" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  /** Upstream's latest release. */
  async function release(): Promise<LatestRelease | null> {
    const body = (await ask(opts.url, "application/vnd.github+json")) as {
      tag_name?: string;
      html_url?: string;
      published_at?: string;
      draft?: boolean;
      prerelease?: boolean;
    };
    if (!body.tag_name || !parseVersion(body.tag_name) || body.draft || body.prerelease) return null;
    return { version: body.tag_name.replace(/^v/, ""), url: body.html_url ?? "", publishedAt: body.published_at ?? null };
  }
  /** The version the fork's branch is at. */
  async function forkVersion(): Promise<LatestRelease | null> {
    const { version } = (await ask(opts.forkUrl!, "application/vnd.github.raw+json")) as { version?: string };
    return version && parseVersion(version) ? { version, url: FORK_CHANGES, publishedAt: null } : null;
  }

  async function check(): Promise<void> {
    if (!opts.enabled) return;
    running ??= (async () => {
      const fork = !!opts.forkUrl && forkNumber(current()) !== null;
      try {
        latest = (await (fork ? forkVersion() : release())) ?? latest;
        error = null;
        checkedAt = new Date();
      } catch (err) {
        error = err instanceof Error ? ((err.cause as Error | undefined)?.message ?? err.message) : String(err);
        opts.log.warn({ err }, "Couldn't check for a new Nootion release");
      }
      // Only to know what the fork has still to merge: failing here says nothing of this server's updates.
      if (fork) upstream = await release().catch(() => upstream);
      running = null;
    })();
    return running;
  }

  return {
    start() {
      if (!opts.enabled || timer) return;
      // A little after start, so that it never slows it down.
      setTimeout(() => void check(), 10_000).unref();
      timer = setInterval(() => void check(), EVERY_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    check,
    enabled: () => opts.enabled,
    latest: () => latest,
    /** Upstream's release that neither this build nor the fork's latest has. */
    upstream: () => (upstream && isNewer(upstream.version, current()) && !(latest && !isNewer(upstream.version, latest.version)) ? upstream : null),
    error: () => error,
    checkedAt: () => checkedAt,
  };
}

export type Updates = ReturnType<typeof createUpdates>;
