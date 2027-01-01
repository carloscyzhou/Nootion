import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { cliEnv, findCli, isolatedCliSpawnEnv } from "./clis.js";

/** A start ack only queues work. Require a matching compact item and completed turn. */
export async function compactCodex(threadId: string, cwd: string, signal: AbortSignal, model?: string) {
  signal.throwIfAborted();
  const file = findCli("codex");
  if (!file) throw new Error("Codex CLI unavailable");
  const child = spawn(file, ["app-server"], {
    cwd, env: isolatedCliSpawnEnv("codex", undefined, cliEnv()), signal,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await new Promise<void>((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    timer = setTimeout(() => reject(new Error("Codex compact timeout")), 120_000);
    const send = (id: number | undefined, method: string, params: object) =>
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    child.once("error", reject);
    child.stdin.on("error", reject);
    child.once("close", () => reject(new Error("Codex exited before compact completed")));
    let turnId: string | undefined;
    lines.on("line", (line) => {
      try {
        const { id, result, error, method, params } = JSON.parse(line);
        if (error) return reject(new Error("Codex RPC " + error.code));
        if (id === 1 && result) {
          send(undefined, "initialized", {});
          send(2, "thread/resume", { threadId, cwd, model });
        } else if (id === 2 && result) {
          if (result.thread?.id !== threadId) return reject(new Error("Codex thread mismatch"));
          send(3, "thread/compact/start", { threadId });
        } else if (params?.threadId === threadId) {
          if (method === "item/completed" && params.item?.type === "contextCompaction") turnId = params.turnId;
          if (method === "turn/completed") {
            if (!turnId || params.turn?.id !== turnId || params.turn.status !== "completed")
              return reject(new Error("Codex compact unconfirmed"));
            resolve();
          }
        }
      } catch {
        reject(new Error("Invalid Codex response"));
      }
    });
    send(1, "initialize", { clientInfo: { name: "nootion", version: "1.0.0" } });
  }).finally(() => {
    clearTimeout(timer);
    child.stdin.end();
    child.kill();
  });
}
