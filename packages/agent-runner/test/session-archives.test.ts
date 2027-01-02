import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { codexArchiveFiles, sessionUsage } from "../src/session-archives.js";

it("measures recordings and only offers old files from the explicit archive", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-session-archive-"));
  try {
    const archive = path.join(home, "archived_sessions");
    const active = path.join(home, "sessions");
    fs.mkdirSync(archive);
    fs.mkdirSync(active);
    const name = (n: number) => `rollout-2026-12-01T01-23-45-00000000-0000-0000-0000-00000000000${n}.jsonl`;
    const old = path.join(archive, name(1));
    const linked = path.join(archive, name(2));
    const current = path.join(active, name(3));
    const recent = path.join(archive, name(4));
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    for (const file of [old, current, recent]) fs.writeFileSync(file, "{}");
    fs.utimesSync(old, longAgo, longAgo);
    fs.utimesSync(current, longAgo, longAgo);
    fs.symlinkSync(current, linked);
    expect(sessionUsage(active)).toEqual({ files: 1, bytes: fs.statSync(current).blocks * 512 });
    expect(sessionUsage(archive).files).toBe(2);
    expect(codexArchiveFiles(archive).map((entry) => entry.name)).toEqual([name(1)]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
