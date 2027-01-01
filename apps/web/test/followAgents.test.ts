import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { followAgents } from "../src/lib/live";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("shows news while they come faster than the server answers, and ends on the last one", async () => {
  const qc = new QueryClient();
  let server = 0;
  let asked = 0;
  let shown = -1;
  const stop = new QueryObserver(qc, {
    queryKey: ["agents", "s", "chat", "c"],
    queryFn: async () => {
      asked++;
      const answer = server;
      await new Promise((r) => setTimeout(r, 1000));
      return answer;
    },
  }).subscribe((r) => void (shown = r.data ?? shown));
  await vi.advanceTimersByTimeAsync(1100);

  for (let i = 0; i < 40; i++) {
    server++;
    followAgents(qc, "s");
    await vi.advanceTimersByTimeAsync(150);
  }
  expect(shown).toBeGreaterThan(25);
  expect(asked).toBeLessThan(10);

  await vi.advanceTimersByTimeAsync(3000);
  expect(shown).toBe(40);
  const settled = asked;
  await vi.advanceTimersByTimeAsync(5000);
  expect(asked).toBe(settled);
  stop();
  qc.clear();
});
