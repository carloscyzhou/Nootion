import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));

/** The agent runner as a single file without dependencies, that the server gives to the computers connecting agents. */
export async function bundleRunner() {
  const { outputFiles } = await build({
    entryPoints: [at("../../packages/agent-runner/src/cli.ts")],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    minify: true,
    legalComments: "none",
    write: false,
    // Only what agents share with the server, not the interface's texts in every language.
    alias: { "@nootion/shared": at("../../packages/shared/src/agent-runner.ts") },
  });
  return outputFiles[0].text;
}
