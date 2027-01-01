import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  isSafeBundlePath,
  MAX_SKILL_INSTRUCTIONS_CHARS,
  MAX_SKILLS,
  SKILL_BUNDLE_MAX_FILE_BYTES,
  SKILL_BUNDLE_MAX_FILES,
  SKILL_BUNDLE_MAX_TOTAL_BYTES,
  skillFilesIn,
  clipSkillInstructions,
  extractReferencedSkillIds,
  REQUESTED_SKILL_MAX,
  t,
  type CreateSkillInput,
  type ImportSkillInput,
  type RequestedSkill,
  type SkillBundleEntry,
  type SkillBundleFile,
  type SkillBundlePayload,
  type SkillInfo,
  type SkillResponse,
  type UpdateSkillInput,
} from "@nootion/shared";
import { agentSkills } from "./db/schema.js";
import { HttpError } from "./http.js";
import { outboundRequest, PrivateAddressError } from "./net.js";
import { savedGithubTokens, savedProxyAgent } from "./routes/github.js";
import { getInstanceSettings } from "./settings.js";

export interface Skills {
  list(userId: string): SkillInfo[];
  create(userId: string, input: CreateSkillInput): SkillResponse;
  importFromUrl(userId: string, input: ImportSkillInput): Promise<SkillResponse>;
  getBundle(userId: string, id: string, onlyEnabled?: boolean): SkillBundlePayload;
  update(userId: string, id: string, input: UpdateSkillInput): SkillResponse;
  remove(userId: string, id: string): void;
}

/**
 * Skills named with `@` in the given texts, enabled ones only, with instructions for the executing agent.
 * @param skills Skill store of the owner.
 * @param userId Owner whose installed skills may be named.
 * @param texts Message, task or discussion texts to scan.
 */
export function requestedSkillsOf(skills: Skills, userId: string | null | undefined, texts: readonly string[]): RequestedSkill[] {
  if (!userId) return [];
  const ids = [...new Set(texts.flatMap((text) => extractReferencedSkillIds(text)))].slice(0, REQUESTED_SKILL_MAX);
  if (!ids.length) return [];
  const byId = new Map(skills.list(userId).filter((s) => s.enabled).map((s) => [s.id, s]));
  return ids.flatMap((id) => {
    const skill = byId.get(id);
    if (!skill) return [];
    const clip = clipSkillInstructions(skill.instructions);
    return [{ id: skill.id, name: skill.name, description: skill.description, instructions: clip.instructions, ...(clip.truncated ? { truncated: true } : {}) }];
  });
}

interface RawBundleFile {
  path: string;
  content: Buffer;
  sha256: string;
  executable?: boolean;
}

interface GithubSkillRef {
  owner: string;
  repo: string;
  ref?: string;
  dirPath: string;
  skillFile: string;
}

const SKIP_NAMES = new Set([".git", "node_modules", "__pycache__", ".DS_Store", "Thumbs.db"]);
const SKIP_BINARY_EXTS = new Set([
  ".exe", ".dll", ".so", ".dylib", ".bin", ".dmg", ".pkg", ".iso",
  ".zip", ".tar", ".gz", ".tgz", ".7z", ".rar", ".mp4", ".mov", ".avi", ".mkv", ".wasm", ".pyc", ".o", ".a",
]);
const EXEC_EXTS = new Set([".sh", ".bash", ".zsh", ".py", ".rb", ".pl", ".mjs", ".cjs", ".js", ".ts"]);
const MAX_GITHUB_DEPTH = 8;

const sha256Of = (buf: Buffer | string) => createHash("sha256").update(buf).digest("hex");

const isExecutableFile = (relPath: string, content: Buffer): boolean => {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (EXEC_EXTS.has(ext)) return true;
  return content.length >= 2 && content[0] === 0x23 && content[1] === 0x21; // `#!`
};

const toInfo = (row: typeof agentSkills.$inferSelect): SkillInfo => ({
  id: row.id,
  name: row.name,
  description: row.description,
  instructions: row.instructions,
  tags: Array.isArray(row.tags) ? row.tags : [],
  enabled: row.enabled,
  version: row.version,
  bundleFiles: Array.isArray(row.bundleFiles) ? row.bundleFiles : [],
  bundleHash: row.bundleHash ?? null,
  bundleSize: row.bundleSize ?? 0,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** Extracts GitHub owner/repo/ref/directory/file from blob, tree, repo root, or raw.githubusercontent.com URLs. */
function parseGithubSkillUrl(rawUrl: string): GithubSkillRef | null {
  try {
    const u = new URL(rawUrl);
    if (u.hostname === "github.com") {
      const blob = u.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
      if (blob) {
        const filePath = blob[4]!.replace(/^\/+|\/+$/g, "");
        const dirPath = path.posix.dirname(filePath);
        return {
          owner: blob[1]!,
          repo: blob[2]!.replace(/\.git$/, ""),
          ref: blob[3]!,
          dirPath: dirPath === "." ? "" : dirPath,
          skillFile: path.posix.basename(filePath),
        };
      }
      const tree = u.pathname.match(/^\/([^/]+)\/([^/]+)\/tree\/([^/]+)(?:\/(.*))?$/);
      if (tree) {
        return {
          owner: tree[1]!,
          repo: tree[2]!.replace(/\.git$/, ""),
          ref: tree[3]!,
          dirPath: (tree[4] ?? "").replace(/^\/+|\/+$/g, ""),
          skillFile: "SKILL.md",
        };
      }
      const repoRoot = u.pathname.match(/^\/([^/]+)\/([^/]+)\/?$/);
      if (repoRoot) {
        return { owner: repoRoot[1]!, repo: repoRoot[2]!.replace(/\.git$/, ""), dirPath: "", skillFile: "SKILL.md" };
      }
    }
    if (u.hostname === "raw.githubusercontent.com") {
      const raw = u.pathname.match(/^\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
      if (raw) {
        const filePath = raw[4]!.replace(/^\/+|\/+$/g, "");
        const dirPath = path.posix.dirname(filePath);
        return {
          owner: raw[1]!,
          repo: raw[2]!,
          ref: raw[3]!,
          dirPath: dirPath === "." ? "" : dirPath,
          skillFile: path.posix.basename(filePath),
        };
      }
    }
  } catch {
    // Not a valid URL.
  }
  return null;
}

/** Normalize GitHub blob/tree URLs to raw file URLs so agents/users can paste normal GitHub links directly. */
function normalizeSkillUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.hostname === "github.com") {
      const blob = u.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
      if (blob) return `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}`;
      const tree = u.pathname.match(/^\/([^/]+)\/([^/]+)\/tree\/(.+?)\/?$/);
      if (tree) return `https://raw.githubusercontent.com/${tree[1]}/${tree[2]}/${tree[3]}/SKILL.md`;
    }
  } catch {
    // Keep original URL.
  }
  return rawUrl;
}

/** Parse optional YAML frontmatter (`name`, `description`, `tags`) and Markdown body from a fetched skill document. */
function parseSkillDocument(url: string, raw: string): { name: string; description: string; tags: string[]; instructions: string } {
  const pathPart = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "Skill";
  const fallbackName = pathPart.replace(/\.(md|markdown|txt)$/i, "").replace(/[-_]+/g, " ").trim() || "Skill";
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fm) {
    const header = fm[1]!;
    const body = fm[2]!.trim();
    const name = header.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || fallbackName;
    const description = header.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || "";
    const tagMatch = header.match(/^tags:\s*\[([^\]]*)\]/m)?.[1];
    const tags = tagMatch
      ? tagMatch
          .split(",")
          .map((x) => x.trim().replace(/^['"]|['"]$/g, ""))
          .filter(Boolean)
      : [];
    return { name, description, tags, instructions: body || raw.trim() };
  }
  const heading = raw.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return {
    name: heading || fallbackName,
    description: "",
    tags: [],
    instructions: raw.trim(),
  };
}

export function createSkills(app: FastifyInstance): Skills {
  const { db } = app;
  const skillsRoot = () => path.join(app.config.dataDir, "skills");
  const skillDir = (skillId: string) => path.join(skillsRoot(), skillId);
  const versionDir = (skillId: string, version: number) => path.join(skillDir(skillId), `v${version}`);

  /** Safely resolves a bundle-relative path inside `baseDir`, preventing path escape. */
  function safeResolveInside(baseDir: string, relPath: string): string {
    if (!isSafeBundlePath(relPath)) throw new HttpError(400, "invalid_bundle_path", `Unsafe bundle path: ${relPath}`);
    const root = path.resolve(baseDir);
    const full = path.resolve(root, relPath);
    if (!full.startsWith(root + path.sep)) {
      throw new HttpError(400, "invalid_bundle_path", `Path escapes skill bundle directory: ${relPath}`);
    }
    return full;
  }

  /** Atomically writes a skill's bundle files to `dataDir/skills/<skillId>/v<version>/` and removes stale version dirs. */
  function writeBundleFiles(skillId: string, version: number, files: RawBundleFile[]): { manifest: SkillBundleFile[]; hash: string; totalSize: number } {
    const root = skillDir(skillId);
    fs.mkdirSync(root, { recursive: true });
    const tmp = path.join(root, `.tmp-v${version}-${randomUUID()}`);
    const target = versionDir(skillId, version);
    const manifest: SkillBundleFile[] = [];
    let totalSize = 0;
    try {
      fs.mkdirSync(tmp, { recursive: true });
      for (const file of files) {
        const dest = safeResolveInside(tmp, file.path);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, file.content, { mode: file.executable ? 0o755 : 0o644 });
        manifest.push({ path: file.path, size: file.content.length, sha256: file.sha256, ...(file.executable ? { executable: true } : {}) });
        totalSize += file.content.length;
      }
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(tmp, target);
    } catch (err) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
    // Remove older version directories for this skill.
    for (const entry of fs.readdirSync(root)) {
      if (entry !== `v${version}` && /^v\d+$/.test(entry)) {
        fs.rmSync(path.join(root, entry), { recursive: true, force: true });
      }
    }
    manifest.sort((a, b) => a.path.localeCompare(b.path));
    const hash = sha256Of(manifest.map((f) => `${f.path}:${f.sha256}`).join("\n"));
    return { manifest, hash, totalSize };
  }

  /** Moves existing bundle files forward when a skill's metadata/instructions are edited without replacing the bundle. */
  function carryBundleForward(skillId: string, fromVersion: number, toVersion: number): void {
    const fromDir = versionDir(skillId, fromVersion);
    const toDir = versionDir(skillId, toVersion);
    if (fromVersion === toVersion || !fs.existsSync(fromDir)) return;
    fs.rmSync(toDir, { recursive: true, force: true });
    fs.renameSync(fromDir, toDir);
  }

  const list = (userId: string): SkillInfo[] =>
    db
      .select()
      .from(agentSkills)
      .where(eq(agentSkills.ownerUserId, userId))
      .orderBy(asc(agentSkills.createdAt))
      .all()
      .map(toInfo);

  const sameName = (userId: string, name: string) => list(userId).find((s) => s.name.toLowerCase() === name.trim().toLowerCase());
  /** Agents call a skill by its name: two of one name, and one is never read. */
  const requireFree = (userId: string, name: string, id?: string) => {
    const other = sameName(userId, name);
    if (other && other.id !== id) throw new HttpError(409, "skill_exists", t("skills.error.exists", { name: other.name }));
  };

  const create = (userId: string, input: CreateSkillInput): SkillResponse => {
    requireFree(userId, input.name);
    const existing = list(userId);
    if (existing.length >= MAX_SKILLS) {
      throw new HttpError(400, "too_many_skills", t("skills.error.many", { max: MAX_SKILLS }));
    }
    const now = new Date();
    const row = db
      .insert(agentSkills)
      .values({
        id: randomUUID(),
        ownerUserId: userId,
        name: input.name.trim(),
        description: (input.description ?? "").trim(),
        instructions: input.instructions.trim(),
        tags: [...new Set((input.tags ?? []).map((x) => x.trim()).filter(Boolean))],
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    return { skill: toInfo(row) };
  };

  /** Fetches companion files in the same GitHub directory via Contents API (respecting token, proxy, and safety limits). */
  async function fetchGithubCompanionFiles(gh: GithubSkillRef, userId: string): Promise<RawBundleFile[]> {
    const apiBase = (process.env.NOOTION_GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");
    const tokens = savedGithubTokens(app.config.dataDir, app.config.appSecret, userId, gh.owner, gh.repo);
    const agent = savedProxyAgent(app.config.dataDir, app.config.appSecret);
    const allowPrivate = getInstanceSettings(app.db).webhookPrivateNetworks || !!app.config.desktop;

    type GhItem = {
      type: "file" | "dir" | string;
      name: string;
      path: string;
      size?: number;
      download_url?: string | null;
      url?: string;
      content?: string;
      encoding?: string;
    };

    let activeToken: string | null = tokens[0] ?? null;
    const requestGithub = async (url: string, accept: string, maxBytes: number) => {
      const candidates = [activeToken, ...tokens.filter((tok) => tok !== activeToken)];
      let lastRes: Awaited<ReturnType<typeof outboundRequest>> | null = null;
      for (const tok of candidates) {
        const res = await outboundRequest(url, {
          method: "GET",
          headers: {
            "user-agent": "Nootion/1.0",
            accept,
            ...(tok ? { authorization: `Bearer ${tok}` } : {}),
          },
          timeoutMs: 20_000,
          maxRedirects: 5,
          maxBytes,
          agent,
          allowPrivate,
        });
        lastRes = res;
        if (res.ok) {
          activeToken = tok;
          return res;
        }
        if (res.status !== 401 && res.status !== 403 && res.status !== 404) return res;
      }
      return lastRes!;
    };

    const collected: RawBundleFile[] = [];
    let totalBytes = 0;
    const prefix = gh.dirPath ? `${gh.dirPath}/` : "";

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_GITHUB_DEPTH || collected.length >= SKILL_BUNDLE_MAX_FILES || totalBytes >= SKILL_BUNDLE_MAX_TOTAL_BYTES) return;
      const encodedDir = dir ? `/${dir.split("/").map(encodeURIComponent).join("/")}` : "";
      const qs = gh.ref ? `?ref=${encodeURIComponent(gh.ref)}` : "";
      const res = await requestGithub(`${apiBase}/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}/contents${encodedDir}${qs}`, "application/vnd.github+json", 2 * 1024 * 1024);
      if (!res.ok) return;
      let items: unknown;
      try {
        items = JSON.parse(res.body.toString("utf8"));
      } catch {
        return;
      }
      if (!Array.isArray(items)) return;

      for (const rawItem of items as GhItem[]) {
        if (collected.length >= SKILL_BUNDLE_MAX_FILES || totalBytes >= SKILL_BUNDLE_MAX_TOTAL_BYTES) break;
        if (!rawItem?.name || SKIP_NAMES.has(rawItem.name)) continue;
        if (rawItem.type === "dir") {
          await walk(rawItem.path, depth + 1);
          continue;
        }
        if (rawItem.type !== "file") continue;
        const relPath = prefix && rawItem.path.startsWith(prefix) ? rawItem.path.slice(prefix.length) : rawItem.path;
        if (relPath === gh.skillFile || !isSafeBundlePath(relPath)) continue;
        const ext = path.posix.extname(relPath).toLowerCase();
        if (SKIP_BINARY_EXTS.has(ext)) continue;
        if (typeof rawItem.size === "number" && (rawItem.size > SKILL_BUNDLE_MAX_FILE_BYTES || totalBytes + rawItem.size > SKILL_BUNDLE_MAX_TOTAL_BYTES)) {
          continue;
        }

        let content: Buffer | null = null;
        if (typeof rawItem.content === "string" && rawItem.encoding === "base64") {
          content = Buffer.from(rawItem.content.replace(/\s+/g, ""), "base64");
        } else if (rawItem.download_url) {
          const dl = await requestGithub(rawItem.download_url, "*/*", SKILL_BUNDLE_MAX_FILE_BYTES + 1);
          if (dl.ok) content = dl.body;
        } else if (rawItem.url) {
          const itemRes = await requestGithub(rawItem.url, "application/vnd.github+json", SKILL_BUNDLE_MAX_FILE_BYTES * 2);
          if (itemRes.ok) {
            try {
              const parsed = JSON.parse(itemRes.body.toString("utf8")) as { content?: string; encoding?: string };
              if (typeof parsed.content === "string" && parsed.encoding === "base64") {
                content = Buffer.from(parsed.content.replace(/\s+/g, ""), "base64");
              }
            } catch {
              // Skip unreadable item.
            }
          }
        }
        if (!content || content.length > SKILL_BUNDLE_MAX_FILE_BYTES || totalBytes + content.length > SKILL_BUNDLE_MAX_TOTAL_BYTES) {
          continue;
        }
        totalBytes += content.length;
        collected.push({
          path: relPath,
          content,
          sha256: sha256Of(content),
          ...(isExecutableFile(relPath, content) ? { executable: true } : {}),
        });
      }
    };

    await walk(gh.dirPath, 0);
    return collected;
  }

  /** Fetches the primary SKILL.md document, using GitHub Contents API when configured or needed for private repos. */
  async function fetchSkillMarkdown(targetUrl: string, gh: GithubSkillRef | null, userId: string): Promise<string> {
    const agent = savedProxyAgent(app.config.dataDir, app.config.appSecret);
    const allowPrivate = getInstanceSettings(app.db).webhookPrivateNetworks || !!app.config.desktop;
    const maxBytes = MAX_SKILL_INSTRUCTIONS_CHARS * 4 + 4;
    const apiBase = process.env.NOOTION_GITHUB_API_BASE?.replace(/\/+$/, "");

    const fetchFromGithubApi = async (refInfo: GithubSkillRef): Promise<string | null> => {
      const base = apiBase || "https://api.github.com";
      const filePath = refInfo.dirPath ? `${refInfo.dirPath}/${refInfo.skillFile}` : refInfo.skillFile;
      const encoded = filePath.split("/").map(encodeURIComponent).join("/");
      const qs = refInfo.ref ? `?ref=${encodeURIComponent(refInfo.ref)}` : "";
      const url = `${base}/repos/${encodeURIComponent(refInfo.owner)}/${encodeURIComponent(refInfo.repo)}/contents/${encoded}${qs}`;
      for (const tok of savedGithubTokens(app.config.dataDir, app.config.appSecret, userId, refInfo.owner, refInfo.repo)) {
        const res = await outboundRequest(url, {
          method: "GET",
          headers: {
            "user-agent": "Nootion/1.0",
            accept: "application/vnd.github+json",
            ...(tok ? { authorization: `Bearer ${tok}` } : {}),
          },
          timeoutMs: 20_000,
          maxRedirects: 5,
          maxBytes: maxBytes * 2,
          agent,
          allowPrivate,
        });
        if (!res.ok) continue;
        try {
          const item = JSON.parse(res.body.toString("utf8")) as { content?: string; encoding?: string };
          if (typeof item.content === "string" && item.encoding === "base64") {
            return Buffer.from(item.content.replace(/\s+/g, ""), "base64").toString("utf8").trim();
          }
        } catch {
          return res.body.toString("utf8").trim();
        }
      }
      return null;
    };

    if (gh && (apiBase || !gh.ref)) {
      const viaApi = await fetchFromGithubApi(gh);
      if (viaApi !== null) return viaApi;
    }

    let res;
    try {
      res = await outboundRequest(targetUrl, {
        method: "GET",
        headers: { "user-agent": "Nootion/1.0", accept: "text/markdown, text/plain, */*" },
        timeoutMs: 20_000,
        maxRedirects: 5,
        // More than fits, whatever its characters: too long is said, never cut.
        maxBytes,
        agent,
        allowPrivate,
      });
    } catch (err) {
      if (err instanceof PrivateAddressError) {
        throw new HttpError(403, "private_address", "Private network addresses are not allowed.");
      }
      if (gh) {
        const viaApi = await fetchFromGithubApi(gh).catch(() => null);
        if (viaApi !== null) return viaApi;
      }
      throw new HttpError(502, "skill_fetch_failed", `Failed to fetch skill from URL: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      if (gh) {
        const viaApi = await fetchFromGithubApi(gh).catch(() => null);
        if (viaApi !== null) return viaApi;
      }
      throw new HttpError(502, "skill_fetch_failed", `Skill URL returned HTTP ${res.status}.`);
    }
    return res.body.toString("utf8").trim();
  }

  const importFromUrl = async (userId: string, input: ImportSkillInput): Promise<SkillResponse> => {
    const gh = parseGithubSkillUrl(input.url);
    const targetUrl = normalizeSkillUrl(input.url);
    const raw = await fetchSkillMarkdown(targetUrl, gh, userId);
    if (!raw) {
      throw new HttpError(400, "empty_skill", "The fetched skill document is empty.");
    }

    let bundleFiles: RawBundleFile[] = [];
    if (gh) {
      try {
        bundleFiles = await fetchGithubCompanionFiles(gh, userId);
      } catch (err) {
        app.log.warn({ err, url: input.url }, "Failed to fetch GitHub skill companion files; importing SKILL.md only");
      }
    }

    const parsed = parseSkillDocument(targetUrl, raw);
    const beside = skillFilesIn(parsed.instructions);
    const instructions =
      beside.length && bundleFiles.length === 0
        ? `Files named below without a full address (${beside[0]}${beside.length > 1 ? ", …" : ""}) are read from ${new URL(".", targetUrl).href}\n\n${parsed.instructions}`
        : parsed.instructions;
    if (instructions.length > MAX_SKILL_INSTRUCTIONS_CHARS) {
      throw new HttpError(400, "skill_too_long", t("skills.error.long", { length: instructions.length, max: MAX_SKILL_INSTRUCTIONS_CHARS }));
    }
    const name = (input.name ?? parsed.name).slice(0, 80);
    const old = input.replace ? sameName(userId, name) : undefined;
    // What the person wrote about it stays, unless something else is said now.
    const saved = old
      ? update(userId, old.id, { instructions, description: input.description, tags: input.tags, enabled: input.enabled })
      : create(userId, {
          name,
          description: (input.description ?? parsed.description).slice(0, 300),
          tags: input.tags?.length ? input.tags : parsed.tags,
          instructions,
          enabled: input.enabled ?? true,
        });

    if (bundleFiles.length > 0) {
      const { manifest, hash, totalSize } = writeBundleFiles(saved.skill.id, saved.skill.version, bundleFiles);
      const row = db
        .update(agentSkills)
        .set({ bundleFiles: manifest, bundleHash: hash, bundleSize: totalSize })
        .where(eq(agentSkills.id, saved.skill.id))
        .returning()
        .get();
      return { skill: toInfo(row) };
    }

    // If replacing an existing bundled skill with one that no longer has companion files, clear stale bundle metadata.
    if (old && old.bundleFiles.length > 0) {
      fs.rmSync(skillDir(saved.skill.id), { recursive: true, force: true });
      const row = db
        .update(agentSkills)
        .set({ bundleFiles: [], bundleHash: null, bundleSize: 0 })
        .where(eq(agentSkills.id, saved.skill.id))
        .returning()
        .get();
      return { skill: toInfo(row) };
    }

    return saved;
  };

  const getBundle = (userId: string, id: string, onlyEnabled = false): SkillBundlePayload => {
    const row = db
      .select()
      .from(agentSkills)
      .where(and(eq(agentSkills.id, id), eq(agentSkills.ownerUserId, userId)))
      .get();
    if (!row || (onlyEnabled && !row.enabled)) throw new HttpError(404, "not_found", "Skill not found.");
    const manifest = Array.isArray(row.bundleFiles) ? row.bundleFiles : [];
    if (!manifest.length || !row.bundleHash) {
      throw new HttpError(404, "bundle_not_found", "This skill has no bundled companion files.");
    }
    const baseDir = versionDir(row.id, row.version);
    const files: SkillBundleEntry[] = [];
    for (const meta of manifest) {
      const full = safeResolveInside(baseDir, meta.path);
      if (!fs.existsSync(full)) {
        throw new HttpError(404, "bundle_file_missing", `Bundled file missing on server: ${meta.path}`);
      }
      const content = fs.readFileSync(full);
      files.push({
        path: meta.path,
        size: content.length,
        sha256: meta.sha256,
        ...(meta.executable ? { executable: true } : {}),
        contentBase64: content.toString("base64"),
      });
    }
    return {
      skillId: row.id,
      version: row.version,
      hash: row.bundleHash,
      totalSize: row.bundleSize,
      files,
    };
  };

  const update = (userId: string, id: string, input: UpdateSkillInput): SkillResponse => {
    const found = db
      .select()
      .from(agentSkills)
      .where(and(eq(agentSkills.id, id), eq(agentSkills.ownerUserId, userId)))
      .get();
    if (!found) throw new HttpError(404, "not_found", "Skill not found.");
    if (input.name !== undefined) requireFree(userId, input.name, id);
    const nextVersion = found.version + 1;
    const row = db
      .update(agentSkills)
      .set({
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description.trim() } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions.trim() } : {}),
        ...(input.tags !== undefined ? { tags: [...new Set(input.tags.map((x) => x.trim()).filter(Boolean))] } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        version: nextVersion,
        updatedAt: new Date(),
      })
      .where(eq(agentSkills.id, id))
      .returning()
      .get();
    if (Array.isArray(found.bundleFiles) && found.bundleFiles.length > 0) {
      carryBundleForward(found.id, found.version, nextVersion);
    }
    return { skill: toInfo(row) };
  };

  const remove = (userId: string, id: string): void => {
    const res = db
      .delete(agentSkills)
      .where(and(eq(agentSkills.id, id), eq(agentSkills.ownerUserId, userId)))
      .run();
    if (!res.changes) throw new HttpError(404, "not_found", "Skill not found.");
    fs.rmSync(skillDir(id), { recursive: true, force: true });
  };

  return { list, create, importFromUrl, getBundle, update, remove };
}
