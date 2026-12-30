import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isSafeBundlePath,
  skillCacheDirName,
  type SkillBundlePayload,
  type SkillsResponse,
} from "@nootion/shared";

const META_FILE = ".bundle-meta.json";
const EXEC_EXTS = new Set([".sh", ".bash", ".zsh", ".py", ".rb", ".pl", ".mjs", ".cjs", ".js", ".ts"]);

export interface CachedSkill {
  id: string;
  name: string;
  version: number;
  dirName: string;
  dirPath: string;
  hash: string;
  files: string[];
}

interface BundleMeta {
  skillId: string;
  version: number;
  hash: string;
  files: string[];
}

/** Local cache root for versioned skill bundles (defaults to `~/.nootion/skills`). */
export function skillsRootDir(dataDir?: string): string {
  return path.join(dataDir ?? path.join(os.homedir(), ".nootion"), "skills");
}

const sha256Of = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

const shouldBeExecutable = (relPath: string, buf: Buffer, explicit?: boolean): boolean => {
  if (explicit) return true;
  if (EXEC_EXTS.has(path.extname(relPath).toLowerCase())) return true;
  return buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21; // `#!`
};

function readMeta(dir: string): BundleMeta | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, META_FILE), "utf8")) as Partial<BundleMeta>;
    if (typeof parsed.skillId === "string" && typeof parsed.version === "number" && typeof parsed.hash === "string" && Array.isArray(parsed.files)) {
      return parsed as BundleMeta;
    }
  } catch {
    // Missing or unreadable metadata.
  }
  return null;
}

/** Atomically writes a downloaded skill bundle into `targetDir` with path traversal & sha256 integrity checks. */
function writeBundleAtomic(skillsDir: string, targetDir: string, payload: SkillBundlePayload): string[] {
  fs.mkdirSync(skillsDir, { recursive: true });
  const tmpDir = path.join(skillsDir, `.tmp-${payload.skillId.slice(0, 8)}-${randomUUID()}`);
  const tmpRoot = path.resolve(tmpDir);
  const written: string[] = [];
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    for (const file of payload.files) {
      if (!isSafeBundlePath(file.path)) throw new Error(`Unsafe skill bundle path: ${file.path}`);
      const dest = path.resolve(tmpRoot, file.path);
      if (!dest.startsWith(tmpRoot + path.sep)) throw new Error(`Skill bundle path escapes target: ${file.path}`);
      const buf = Buffer.from(file.contentBase64, "base64");
      if (file.sha256 && sha256Of(buf) !== file.sha256) {
        throw new Error(`Checksum mismatch for skill bundle file: ${file.path}`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const exec = shouldBeExecutable(file.path, buf, file.executable);
      fs.writeFileSync(dest, buf, { mode: exec ? 0o755 : 0o644 });
      if (exec && process.platform !== "win32") {
        fs.chmodSync(dest, 0o755);
      }
      written.push(file.path);
    }
    const meta: BundleMeta = {
      skillId: payload.skillId,
      version: payload.version,
      hash: payload.hash,
      files: written,
    };
    fs.writeFileSync(path.join(tmpDir, META_FILE), JSON.stringify(meta));
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, targetDir);
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
  return written;
}

/**
 * Synchronizes all enabled bundled skills from Nootion into `skillsDir/<slug>-<idPrefix>@v<version>/`,
 * skipping unchanged versions and removing stale version directories.
 */
export async function syncSkillBundles(opts: {
  baseUrl: string;
  agentToken: string;
  skillsDir: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}): Promise<CachedSkill[]> {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    authorization: `Bearer ${opts.agentToken}`,
    ...(opts.headers ?? {}),
  };

  const listRes = await doFetch(`${base}/api/skills`, { headers });
  if (!listRes.ok) {
    throw new Error(`Failed to list skills for bundle sync (HTTP ${listRes.status})`);
  }
  const { skills } = (await listRes.json()) as SkillsResponse;
  const bundled = (skills ?? []).filter((s) => s.enabled && (s.bundleFiles?.length ?? 0) > 0 && !!s.bundleHash);

  const cached: CachedSkill[] = [];
  for (const skill of bundled) {
    const dirName = skillCacheDirName(skill);
    const dirPath = path.join(opts.skillsDir, dirName);
    const existing = readMeta(dirPath);
    if (existing && existing.skillId === skill.id && existing.version === skill.version && existing.hash === skill.bundleHash) {
      cached.push({
        id: skill.id,
        name: skill.name,
        version: skill.version,
        dirName,
        dirPath,
        hash: skill.bundleHash,
        files: existing.files,
      });
      continue;
    }

    try {
      const bundleRes = await doFetch(`${base}/api/skills/${encodeURIComponent(skill.id)}/bundle`, { headers });
      if (!bundleRes.ok) {
        opts.log?.("warn", `Skipping skill bundle "${skill.name}" (HTTP ${bundleRes.status})`);
        continue;
      }
      const payload = (await bundleRes.json()) as SkillBundlePayload;
      const files = writeBundleAtomic(opts.skillsDir, dirPath, payload);
      cached.push({
        id: skill.id,
        name: skill.name,
        version: payload.version,
        dirName,
        dirPath,
        hash: payload.hash,
        files,
      });
      opts.log?.("info", `Cached skill bundle "${skill.name}" v${payload.version} (${files.length} files) at ${dirPath}`);
    } catch (err) {
      opts.log?.("warn", `Failed to cache skill bundle "${skill.name}": ${(err as Error).message}`);
    }
  }

  // Remove stale version directories (older versions or disabled/deleted skills).
  if (fs.existsSync(opts.skillsDir)) {
    const active = new Set(cached.map((c) => c.dirName));
    for (const entry of fs.readdirSync(opts.skillsDir)) {
      if (entry.startsWith(".tmp-") || active.has(entry)) continue;
      if (/@v\d+$/.test(entry)) {
        fs.rmSync(path.join(opts.skillsDir, entry), { recursive: true, force: true });
      }
    }
  }

  return cached;
}

/** Compact prompt lines listing locally cached skill bundle directories. */
export function formatCachedSkillsLines(skillsDir: string | undefined, cached: CachedSkill[] | undefined): string[] {
  if (!cached?.length) return [];
  return [
    ...(skillsDir ? [`Local skill bundles root (\`NOOTION_SKILLS_DIR\`): \`${skillsDir}\``] : []),
    ...cached.map((s) => `- **${s.name}** (v${s.version}, ${s.files.length} files): \`${s.dirPath}\``),
  ];
}
