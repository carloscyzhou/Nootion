#!/usr/bin/env node
/**
 * Delta-only i18n checker:
 * Compares en.ts against all other locale files and reports ONLY missing/extra keys
 * (and optionally keys modified vs git base) so agents never rewrite full locale files.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const dir = path.resolve("packages/shared/src/i18n");
const locales = ["de", "es", "fr", "it", "zh"];

function extractKeys(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  const keys = new Set();
  for (const m of text.matchAll(/^\s*["']([^"']+)["']\s*:/gm)) {
    keys.add(m[1]);
  }
  return keys;
}

const enPath = path.join(dir, "en.ts");
const enKeys = extractKeys(enPath);
let changedEnKeys = [];
try {
  const diff = execFileSync("git", ["diff", "HEAD", "--", enPath], { encoding: "utf8" });
  changedEnKeys = [...new Set([...diff.matchAll(/^\+\s*["']([^"']+)["']\s*:/gm)].map((m) => m[1]))];
} catch {
  // Ignore git diff errors outside a git repo.
}

let hasIssues = false;
console.log(`[i18n:diff] en.ts keys=${enKeys.size}, newly added/edited in working tree=${changedEnKeys.length}`);
if (changedEnKeys.length) {
  console.log(`  delta keys: ${changedEnKeys.join(", ")}`);
}

for (const loc of locales) {
  const locKeys = extractKeys(path.join(dir, `${loc}.ts`));
  const missing = [...enKeys].filter((k) => !locKeys.has(k));
  const extra = [...locKeys].filter((k) => !enKeys.has(k));
  if (missing.length || extra.length) {
    hasIssues = true;
    console.log(`  ${loc}.ts: missing=${missing.length} [${missing.slice(0, 20).join(", ")}] extra=${extra.length} [${extra.slice(0, 20).join(", ")}]`);
  } else {
    console.log(`  ${loc}.ts: OK (0 missing, 0 extra)`);
  }
}

process.exit(hasIssues ? 1 : 0);
