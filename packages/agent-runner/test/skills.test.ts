import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { skillCacheDirName, type SkillBundlePayload, type SkillInfo } from "@nootion/shared";
import { buildAgentPrompt, buildCliInvocation } from "../src/adapters.js";
import { syncSkillBundles } from "../src/skills.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("runner skill bundle sync", () => {
  const dirs: string[] = [];
  const makeTmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-skills-test-"));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("downloads versioned bundles atomically, caches unchanged versions, preserves executable mode, and cleans stale versions", async () => {
    const skillsDir = path.join(makeTmp(), "skills");
    const scriptV1 = "#!/usr/bin/env bash\necho v1\n";
    const scriptV2 = "#!/usr/bin/env bash\necho v2\n";
    const tpl = '{"ok":true}\n';

    let version = 1;
    let hash = "hash-v1";
    let script = scriptV1;
    let bundleFetches = 0;

    const makeSkill = (): SkillInfo => ({
      id: "12345678-aaaa-bbbb-cccc-1234567890ab",
      name: "CVPR Figure",
      description: "Diagram generator",
      instructions: "Run scripts/gen.sh",
      tags: ["figure"],
      enabled: true,
      version,
      bundleFiles: [
        { path: "scripts/gen.sh", size: Buffer.byteLength(script), sha256: sha256(script), executable: true },
        { path: "templates/base.json", size: Buffer.byteLength(tpl), sha256: sha256(tpl) },
      ],
      bundleHash: hash,
      bundleSize: Buffer.byteLength(script) + Buffer.byteLength(tpl),
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    });

    const mockFetch = (async (url: string) => {
      if (url.endsWith("/api/skills")) {
        return new Response(JSON.stringify({ skills: [makeSkill()] }), { status: 200 });
      }
      if (url.endsWith(`/api/skills/${makeSkill().id}/bundle`)) {
        bundleFetches++;
        const payload: SkillBundlePayload = {
          skillId: makeSkill().id,
          version,
          hash,
          totalSize: Buffer.byteLength(script) + Buffer.byteLength(tpl),
          files: [
            { path: "scripts/gen.sh", size: Buffer.byteLength(script), sha256: sha256(script), executable: true, contentBase64: Buffer.from(script).toString("base64") },
            { path: "templates/base.json", size: Buffer.byteLength(tpl), sha256: sha256(tpl), contentBase64: Buffer.from(tpl).toString("base64") },
          ],
        };
        return new Response(JSON.stringify(payload), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    // 1. Initial sync downloads v1.
    const first = await syncSkillBundles({ baseUrl: "http://nootion.local", agentToken: "nta_test", skillsDir, fetchImpl: mockFetch });
    expect(bundleFetches).toBe(1);
    expect(first).toHaveLength(1);
    const v1Dir = path.join(skillsDir, skillCacheDirName(makeSkill()));
    expect(first[0]!.dirPath).toBe(v1Dir);
    expect(fs.readFileSync(path.join(v1Dir, "scripts/gen.sh"), "utf8")).toBe(scriptV1);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(v1Dir, "scripts/gen.sh")).mode & 0o111).toBeGreaterThan(0);
    }

    // 2. Second sync is a cache hit (no bundle download).
    const second = await syncSkillBundles({ baseUrl: "http://nootion.local", agentToken: "nta_test", skillsDir, fetchImpl: mockFetch });
    expect(bundleFetches).toBe(1);
    expect(second[0]!.dirPath).toBe(v1Dir);

    // 3. Upgrade to v2 downloads v2 and removes stale v1 directory.
    version = 2;
    hash = "hash-v2";
    script = scriptV2;
    const third = await syncSkillBundles({ baseUrl: "http://nootion.local", agentToken: "nta_test", skillsDir, fetchImpl: mockFetch });
    expect(bundleFetches).toBe(2);
    const v2Dir = path.join(skillsDir, skillCacheDirName(makeSkill()));
    expect(third[0]!.dirPath).toBe(v2Dir);
    expect(fs.existsSync(v1Dir)).toBe(false);
    expect(fs.readFileSync(path.join(v2Dir, "scripts/gen.sh"), "utf8")).toBe(scriptV2);

    // 4. Prompt & CLI invocation expose NOOTION_SKILLS_DIR and local cached path.
    const spec = buildCliInvocation(
      {
        kind: "codex",
        mode: "implement",
        worktreePath: "/tmp/repo",
        branch: "develop",
        mcpUrl: "http://nootion.local/mcp",
        agentToken: "nta_test",
        skillsDir,
        cachedSkills: third,
        contextPack: {
          task: {
            id: "t1",
            title: "Make figure",
            description: "Desc",
            acceptanceCriteria: "- [ ] ok",
            priority: "medium",
            status: "in_progress",
            attemptCount: 0,
            version: 1,
          } as never,
          rules: "",
          skills: [{ name: "CVPR Figure", description: "Diagram generator", tags: ["figure"] }],
          connectors: [],
          dependencies: [],
          relatedPages: [],
          memory: [],
          discussionSummary: { recentMessages: [] },
        } as never,
      },
      "prompt",
    );
    expect(spec.env?.NOOTION_SKILLS_DIR).toBe(skillsDir);
    const prompt = buildAgentPrompt({
      kind: "codex",
      mode: "implement",
      worktreePath: "/tmp/repo",
      branch: "develop",
      mcpUrl: "http://nootion.local/mcp",
      agentToken: "nta_test",
      skillsDir,
      cachedSkills: third,
      contextPack: {
        task: {
          id: "t1",
          title: "Make figure",
          description: "Desc",
          acceptanceCriteria: "- [ ] ok",
          priority: "medium",
          status: "in_progress",
          attemptCount: 0,
          version: 1,
        } as never,
        rules: "",
        skills: [{ name: "CVPR Figure", description: "Diagram generator", tags: ["figure"] }],
        connectors: [],
        dependencies: [],
        relatedPages: [],
        memory: [],
        discussionSummary: { recentMessages: [] },
      } as never,
    });
    expect(prompt).toContain(v2Dir);
    expect(prompt).toContain("NOOTION_SKILLS_DIR");
    const named = buildAgentPrompt({
      kind: "codex",
      mode: "implement",
      worktreePath: "/tmp/repo",
      branch: "develop",
      mcpUrl: "http://nootion.local/mcp",
      agentToken: "nta_test",
      contextPack: {
        task: {
          id: "t1",
          title: "Make figure",
          description: "Desc",
          acceptanceCriteria: "- [ ] ok",
          priority: "medium",
          status: "in_progress",
          attemptCount: 0,
          version: 1,
        } as never,
        rules: "",
        skills: [{ name: "CVPR Figure", description: "Diagram generator", tags: ["figure"] }],
        requestedSkills: [{ id: "sk1", name: "CVPR Figure", description: "Diagram generator", instructions: "Run scripts/gen.sh" }],
        connectors: [],
        dependencies: [],
        relatedPages: [],
        memory: [],
        discussionSummary: { recentMessages: [] },
      } as never,
    });
    expect(named).toContain("Skills named for this turn");
    expect(named).toContain("Run scripts/gen.sh");
  });

  it("rejects path traversal entries without writing outside target directory", async () => {
    const skillsDir = path.join(makeTmp(), "skills");
    const warnings: string[] = [];
    const skill: SkillInfo = {
      id: "99999999-aaaa-bbbb-cccc-1234567890ab",
      name: "Evil",
      description: "",
      instructions: "test",
      tags: [],
      enabled: true,
      version: 1,
      bundleFiles: [{ path: "../evil.sh", size: 4, sha256: sha256("evil") }],
      bundleHash: "h1",
      bundleSize: 4,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    };

    const mockFetch = (async (url: string) => {
      if (url.endsWith("/api/skills")) return new Response(JSON.stringify({ skills: [skill] }), { status: 200 });
      return new Response(
        JSON.stringify({
          skillId: skill.id,
          version: 1,
          hash: "h1",
          totalSize: 4,
          files: [{ path: "../evil.sh", size: 4, sha256: sha256("evil"), contentBase64: Buffer.from("evil").toString("base64") }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const res = await syncSkillBundles({
      baseUrl: "http://nootion.local",
      agentToken: "nta_test",
      skillsDir,
      fetchImpl: mockFetch,
      log: (_lvl, msg) => warnings.push(msg),
    });
    expect(res).toEqual([]);
    expect(warnings.some((w) => w.includes("Unsafe skill bundle path"))).toBe(true);
    expect(fs.existsSync(path.join(path.dirname(skillsDir), "evil.sh"))).toBe(false);
    expect(fs.existsSync(path.join(skillsDir, skillCacheDirName(skill)))).toBe(false);
  });
});
