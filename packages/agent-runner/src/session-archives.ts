import fs from "node:fs";
import path from "node:path";

const ARCHIVE_NAME = /^rollout-[0-9T:-]+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jsonl$/i;
const ARCHIVE_MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function directoryEntries(dir: string): fs.Dirent[] {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return [];
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Count local recording files without traversing symbolic links or reading their contents. */
export function sessionUsage(root: string): { files: number; bytes: number } {
  const usage = { files: 0, bytes: 0 };
  const folders = [root];
  while (folders.length) {
    const folder = folders.pop()!;
    for (const entry of directoryEntries(folder)) {
      const filename = path.join(folder, entry.name);
      if (entry.isDirectory()) folders.push(filename);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const stat = fs.lstatSync(filename);
        if (!stat.isFile()) continue;
        usage.files++;
        usage.bytes += stat.blocks * 512;
      }
    }
  }
  return usage;
}

/** Only old files in the CLI's explicit archive are eligible for cleanup. */
export function codexArchiveFiles(root: string, now = Date.now()) {
  return directoryEntries(root).flatMap((entry) => {
    if (!entry.isFile() || !ARCHIVE_NAME.test(entry.name)) return [];
    const stat = fs.lstatSync(path.join(root, entry.name));
    if (!stat.isFile() || stat.nlink !== 1 || now - stat.mtimeMs < ARCHIVE_MIN_AGE_MS) return [];
    return [{ name: entry.name, bytes: stat.blocks * 512, inode: stat.ino, device: stat.dev, updatedAt: stat.mtimeMs }];
  });
}
