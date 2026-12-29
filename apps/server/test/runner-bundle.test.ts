import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("agent runner standalone esbuild bundle", () => {
  it("bundles runner.mjs via @nootion/shared/agent-runner without missing exports or i18n bloat, and runs --help", async () => {
    const { bundleRunner } = (await import(new URL("../runner-bundle.mjs", import.meta.url).href)) as {
      bundleRunner: () => Promise<string>;
    };
    const code = await bundleRunner();
    expect(code.length).toBeGreaterThan(10_000);
    // Interface translation catalogues must stay out of the standalone runner bundle.
    expect(code).not.toContain("Tableau de bord des agents");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-runner-bundle-"));
    try {
      const bundlePath = path.join(tmpDir, "runner.mjs");
      fs.writeFileSync(bundlePath, code, "utf8");
      const out = execFileSync(process.execPath, [bundlePath, "--help"], { encoding: "utf8" });
      expect(out).toContain("Usage:");
      expect(out).toContain("accounts list");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
