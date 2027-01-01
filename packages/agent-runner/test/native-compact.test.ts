import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { compactCodex } from "../src/native-compact.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("../src/clis.js", () => ({ findCli: () => "codex", isolatedCliSpawnEnv: () => ({}), cliEnv: () => ({}) }));

it.each(["completed", "failed", "wrong thread", "ack only"])("checks Codex native compact %s", async (status) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: vi.fn(() => stdout.end()) });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  const calls: string[] = [];
  stdin.on("data", (chunk) => {
    const { id, method } = JSON.parse(chunk.toString());
    calls.push(method);
    const send = (value: object) => stdout.write(JSON.stringify(value) + "\n");
    if (id === 1) send({ id, result: {} });
    if (id === 2) send({ id, result: { thread: { id: status === "wrong thread" ? "other" : "t" } } });
    if (id === 3) {
      send({ id, result: {} });
      if (status === "ack only") return child.emit("close");
      send({ method: "item/completed", params: { threadId: "t", turnId: "a", item: { type: "contextCompaction" } } });
      send({ method: "turn/completed", params: { threadId: "t", turn: { id: "a", status } } });
    }
  });
  const result = compactCodex("t", "/tmp", new AbortController().signal);
  if (status === "completed") await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toThrow();
  expect(calls.includes("thread/compact/start")).toBe(status !== "wrong thread");
  expect(child.kill).toHaveBeenCalled();
});
