// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { AgentsPage } from "../src/agents/AgentsPage";

vi.mock("../src/lib/session", async (real) => ({ ...(await real<object>()), useSession: () => ({ user: { id: "u" } }) }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

it("goes from loading to the board without changing its hooks", async () => {
  const answers: [RegExp, unknown][] = [
    [/\/workspaces$/, { workspaces: [{ id: "s", name: "Team", kind: "team", role: "owner" }] }],
    [/\/agents\/tasks/, { tasks: [] }],
    [/\/agents\/projects/, { projects: [] }],
    [/\/agents\/chats/, { chats: [] }],
    [/\/agents\?/, { agents: [], settings: {} }],
  ];
  vi.stubGlobal("fetch", vi.fn(async (input: string) =>
    new Response(JSON.stringify(answers.find(([at]) => at.test(String(input)))?.[1] ?? {}), { headers: { "content-type": "application/json" } })));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const host = document.createElement("div");
  document.body.append(host);
  const errors: unknown[] = [];
  const root = createRoot(host, { onUncaughtError: (e) => errors.push(e) });
  await act(async () => root.render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
    createElement(MemoryRouter, { initialEntries: ["/agents"] }, createElement(AgentsPage)))));
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  expect(errors).toEqual([]);
  expect(host.querySelector("[data-agents-page]")).not.toBeNull();
  act(() => root.unmount());
  host.remove();
});
