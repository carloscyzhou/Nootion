// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentInfo, type PersonalRunnerInfo } from "@nootion/shared";
import { AgentBoardProvider, type AgentInSpaces, type AgentSpace } from "../src/agents/data";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.fn();
vi.mock("../src/lib/api", () => ({
  api: (...args: unknown[]) => api(...args),
}));

const { QuotaView } = await import("../src/agents/QuotaView");

const now = "2026-12-31T12:00:00Z";

/** Builds a CLI agent the accounts page can edit. */
function agent(extra: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id: "ag-1",
    identityId: "id-1",
    spaceId: "s1",
    ownerUserId: "u1",
    ownerName: "Carlos",
    name: "claude-macmini",
    kind: "claude-code",
    scope: "global",
    status: "online",
    listening: true,
    paused: false,
    pausedReason: null,
    quota: null,
    plan: { at: now, windows: [], account: { fingerprint: "fp-1", label: "ca***s" } },
    planCheckedAt: null,
    budget: { tokensUsedToday: 0, costCentsUsedToday: 0, usageResetDay: "2026-12-31" },
    runnerId: "r1",
    machine: "mac-a",
    model: "claude-opus-5-6",
    effort: "high",
    tasksAtOnce: 3,
    duty: "Keep the board",
    tuning: {
      model: true,
      models: [
        { id: "claude-opus-5-6", efforts: ["low", "high"] },
        { id: "claude-haiku-5-5", efforts: ["low"] },
      ],
      efforts: ["low", "medium", "high"],
    },
    ...extra,
  } as unknown as AgentInfo;
}

function teamOf(one: AgentInfo): AgentInSpaces[] {
  return [{ id: one.identityId, agent: one, members: [one], spaces: ["s1"] } as unknown as AgentInSpaces];
}

function spaceOf(agents: AgentInfo[]): AgentSpace {
  return {
    spaceId: "s1",
    name: "Personal",
    agents,
    others: [],
    showOthers: false,
    allAgents: agents,
    tasks: [],
    projects: [],
    settings: {} as AgentSpace["settings"],
    userId: "u1",
    isOwner: true,
    personal: true,
    canEdit: true,
    canComment: true,
    openTask: () => {},
    openChat: () => {},
    openAgent: () => {},
  };
}

function runner(extra: Partial<PersonalRunnerInfo> = {}): PersonalRunnerInfo {
  return {
    id: "r1",
    ownerUserId: "u1",
    machine: "mac-a",
    name: "Mac A",
    platform: "darwin",
    arch: "arm64",
    runnerVersion: "v1",
    status: "online",
    cliTools: [{ kind: "claude-code", installed: true, currentVersion: "1.0.0", latestVersion: "1.0.0", updateAvailable: false, installSupported: true, upgradeSupported: true, checkedAt: now }],
    lastSeenAt: now,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

let root: Root | null = null;
let host: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = () => {};
  api.mockReset();
  api.mockImplementation(async (path: string) => {
    if (path === "/runner-control/runners") return { runners: [runner()], commands: [], servedRunnerVersion: "v1" };
    if (String(path).includes("/runner-accounts")) return { accounts: [] };
    return {};
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  document.body.innerHTML = "";
  client.clear();
});

const click = (el: Element) =>
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderQuota(team: AgentInSpaces[], extra: { onOpenAgent?: (id: string) => void } = {}) {
  const agents = team.map((entry) => entry.agent);
  act(() => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          MemoryRouter,
          null,
          createElement(
            AgentBoardProvider,
            { value: [spaceOf(agents)] },
            createElement(QuotaView, {
              team,
              spaces: [spaceOf(agents)],
              onOpenAgent: extra.onOpenAgent ?? (() => {}),
            }),
          ),
        ),
      ),
    );
  });
}

describe("the accounts page", () => {
  it("disables copying when the runner has no working directory", async () => {
    const writeText = vi.fn();
    Object.assign(navigator, { clipboard: { writeText } });
    api.mockImplementation(async (path: string) => {
      if (path === "/runner-control/runners") return { runners: [runner({ workspaceConfig: null })], commands: [], servedRunnerVersion: "v1" };
      if (String(path).includes("/runner-accounts")) return { accounts: [] };
      return {};
    });
    renderQuota([]);
    await settle();
    await vi.waitFor(() => expect(host.querySelector("[data-workdir-copy]")).not.toBeNull());
    const copy = host.querySelector("[data-workdir-copy]") as HTMLButtonElement;
    expect(copy.disabled).toBe(true);
    click(copy);
    expect(writeText).not.toHaveBeenCalled();
    expect(host.querySelector("[data-workdir-summary]")?.textContent).toBeTruthy();
  });

  it("lists archived CLIs and leaves out the chat-agent block", async () => {
    const archived = agent({
      id: "ag-archived",
      identityId: "id-archived",
      name: "archived-cli",
      archived: true,
      status: "offline",
      plan: null,
    });
    renderQuota(teamOf(archived));
    await settle();
    expect(host.querySelector("[data-chat-agents]")).toBeNull();
    expect(host.querySelector("[data-chat-agents-empty]")).toBeNull();
    expect(host.querySelector("[data-archived-cli]")).not.toBeNull();
    click(host.querySelector("[data-archived-cli-toggle]")!);
    expect(host.querySelector("[data-archived-cli-row='id-archived']")?.textContent).toContain("archived-cli");
  });

  it("opens runner commands from the section header, and keeps MCP keys inside the access row", async () => {
    renderQuota(teamOf(agent()));
    await settle();
    expect(host.querySelector("[data-runner-commands]")).toBeNull();
    click(host.querySelector("[data-runner-commands-toggle]")!);
    expect(host.querySelector("[data-runner-commands]")).not.toBeNull();
    expect(host.querySelector("[data-manage-keys]")).toBeNull();
    click(host.querySelector("[data-mcp-toggle]")!);
    expect(host.querySelector("[data-manage-keys]")?.getAttribute("href")).toBe("/account#api");
  });

  it("opens the agent page from its account, links to the keys, and restores a disconnected agent by login", async () => {
    const gone = {
      id: "revoked-identity:id-old", accountId: "revoked-antigravity", ownerUserId: "u1", label: "agy-old", agentName: "agy-old", kind: "antigravity",
      environment: "host", machine: "", runnerId: null, agentId: "ag-old", identityId: "id-old", enabled: false, state: "stopped", desiredAction: null,
      maskedHandle: null, fingerprint: null, quota: null, plan: null, lastHeartbeatAt: now, deletedAt: now, createdAt: now, updatedAt: now,
    };
    const posted: unknown[] = [];
    api.mockImplementation(async (path: string, init?: { method?: string; body?: unknown }) => {
      if (path === "/runner-control/runners") return { runners: [runner()], commands: [], servedRunnerVersion: "v1" };
      if (init?.method === "POST") {
        posted.push(init.body);
        return { command: { id: "c1", type: "account_login_start", status: "pending", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } };
      }
      if (String(path).includes("/runner-accounts")) return { accounts: [gone] };
      return {};
    });
    const onOpenAgent = vi.fn();
    renderQuota(teamOf(agent()), { onOpenAgent });
    await settle();
    click(host.querySelector("[data-mcp-toggle]")!);
    expect(host.querySelector("[data-manage-keys]")?.getAttribute("href")).toBe("/account#api");
    if (!host.querySelector("[data-agent-manage]")) click(host.querySelector("[data-runner-cli='claude-code'] button[aria-expanded]")!);
    expect(host.querySelector("[data-cli-edit]")).toBeNull();
    click(host.querySelector("[data-agent-manage='id-1']")!);
    expect(onOpenAgent).toHaveBeenCalledWith("id-1");

    click(host.querySelector("[data-disconnected-toggle]")!);
    expect(host.querySelector("[data-disconnected-state]")?.getAttribute("data-disconnected-state")).toBe("disconnected");
    click(host.querySelector("[data-removed-restore]")!);
    click(document.querySelector("[data-remote-login-start]")!);
    await settle();
    expect(posted).toEqual([expect.objectContaining({ type: "account_login_start", kind: "antigravity", restoreIdentityId: "id-old" })]);
  });

  it("shows only Codex, Claude Code, Grok Build and Antigravity", async () => {
    const hidden = agent({
      id: "ag-gemini",
      identityId: "id-gemini",
      name: "gemini-hidden",
      kind: "gemini-cli",
    });
    api.mockImplementation(async (path: string) => {
      if (path === "/runner-control/runners") {
        return {
          runners: [
            runner({
              cliTools: [
                { kind: "claude-code", installed: true, currentVersion: "1.0.0", latestVersion: "1.0.0", updateAvailable: false, installSupported: true, upgradeSupported: true, checkedAt: now },
                { kind: "gemini-cli", installed: true, currentVersion: "1.0.0", latestVersion: "1.0.0", updateAvailable: false, installSupported: true, upgradeSupported: true, checkedAt: now },
                { kind: "opencode", installed: false, currentVersion: null, latestVersion: null, updateAvailable: false, installSupported: true, upgradeSupported: false, checkedAt: now },
              ],
            }),
          ],
          commands: [],
          servedRunnerVersion: "v1",
        };
      }
      if (String(path).includes("/runner-accounts")) {
        return {
          accounts: [
            { id: "acc-gemini", kind: "gemini-cli", label: "gemini-hidden", enabled: true, deletedAt: null },
          ],
        };
      }
      return {};
    });
    renderQuota([...teamOf(agent()), ...teamOf(hidden)]);
    await settle();
    await vi.waitFor(() => expect(host.querySelector("[data-runner-cli='claude-code']")).not.toBeNull());
    expect(host.querySelector("[data-runner-cli='codex']")).not.toBeNull();
    expect(host.querySelector("[data-runner-cli='grok-build']")).not.toBeNull();
    expect(host.querySelector("[data-runner-cli='antigravity']")).not.toBeNull();
    expect(host.querySelector("[data-runner-cli='gemini-cli']")).toBeNull();
    expect(host.querySelector("[data-runner-cli='opencode']")).toBeNull();
    expect(host.querySelector("[data-runner-cli='copilot']")).toBeNull();
    expect(host.querySelector("[data-runner-cli='qwen-code']")).toBeNull();
    expect(host.textContent).not.toContain("gemini-hidden");
    expect(host.textContent).not.toMatch(/更多 CLI|More CLI/i);
  });

  it("lists a revoked CLI that never had an account record", async () => {
    const revoked = agent({
      id: "ag-revoked",
      identityId: "id-revoked",
      name: "revoked-cli",
      revokedAt: now,
      status: "offline",
      plan: null,
    });
    renderQuota(teamOf(revoked));
    await settle();
    expect(host.querySelector("[data-archived-cli]")).not.toBeNull();
    click(host.querySelector("[data-archived-cli-toggle]")!);
    expect(host.querySelector("[data-archived-cli-row='id-revoked']")?.textContent).toContain("revoked-cli");
  });

  it("adds an optional compact proxy on the remote login form", async () => {
    const posted: unknown[] = [];
    api.mockImplementation(async (path: string, init?: { method?: string; body?: unknown }) => {
      if (path === "/runner-control/runners") return { runners: [runner()], commands: [], servedRunnerVersion: "v1" };
      if (init?.method === "POST") {
        posted.push(init.body);
        return { command: { id: "c-proxy", type: "account_login_start", status: "pending", createdAt: now, updatedAt: now } };
      }
      if (String(path).includes("/runner-accounts")) return { accounts: [] };
      return {};
    });
    renderQuota(teamOf(agent()));
    await settle();
    await vi.waitFor(() => expect(host.querySelector("[data-cli-login='claude-code']")).not.toBeNull());
    click(host.querySelector("[data-cli-login='claude-code']")!);
    await settle();
    expect(document.querySelector("[data-remote-login-proxy]")).not.toBeNull();
    expect(document.querySelector("[data-remote-login-proxy] select")).toBeNull();
    expect(document.querySelector("[data-remote-login-proxy-host]")).toBeNull();
    click(document.querySelector("[data-list-item='proxy-socks5']")!);
    await settle();
    const fill = (selector: string, value: string) => {
      const el = document.querySelector(selector) as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      act(() => {
        setter?.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    fill("[data-remote-login-proxy-host]", "127.0.0.1");
    fill("[data-remote-login-proxy-port]", "1080");
    fill("[data-remote-login-proxy-user]", "alice");
    fill("[data-remote-login-proxy-password]", "secret");
    expect((document.querySelector("[data-remote-login-proxy-password]") as HTMLInputElement).type).toBe("password");
    click(document.querySelector("[data-remote-login-start]")!);
    await settle();
    expect(posted.filter((body) => body && typeof body === "object" && (body as { type?: string }).type === "account_login_start")).toEqual([
      expect.objectContaining({
        type: "account_login_start",
        kind: "claude-code",
        proxy: { protocol: "socks5", host: "127.0.0.1", port: 1080, username: "alice", password: "secret" },
      }),
    ]);
  });

  it("lets an added account change or clear its proxy with the same four protocol segments", async () => {
    const account = {
      id: "ra-1",
      accountId: "claude-code-1",
      ownerUserId: "u1",
      label: "claude-macmini",
      kind: "claude-code",
      environment: "isolated",
      machine: "mac-a",
      runnerId: "r1",
      agentId: "ag-1",
      identityId: "id-1",
      enabled: true,
      state: "online",
      desiredAction: null,
      maskedHandle: "ca***s",
      fingerprint: "fp-1",
      quota: null,
      plan: null,
      lastHeartbeatAt: now,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      proxy: { protocol: "socks5", hostPort: "127.0.0.1:1080", hasAuth: true },
    };
    const puts: unknown[] = [];
    api.mockImplementation(async (path: string, init?: { method?: string; body?: unknown }) => {
      if (path === "/runner-control/runners") return { runners: [runner()], commands: [], servedRunnerVersion: "v1" };
      if (init?.method === "PUT") {
        puts.push({ path, body: init.body });
        return { account: { ...account, proxy: null } };
      }
      if (String(path).includes("/runner-accounts")) return { accounts: [account] };
      return {};
    });
    renderQuota(teamOf(agent()));
    await settle();
    await vi.waitFor(() => expect(host.querySelector("[data-runner-cli='claude-code']")).not.toBeNull());
    if (!host.querySelector("[data-account-proxy-btn]")) click(host.querySelector("[data-runner-cli='claude-code'] button[aria-expanded]")!);
    await vi.waitFor(() => expect(host.querySelector("[data-account-proxy-btn]")).not.toBeNull());
    expect(host.querySelector("[data-account-proxy-btn] select")).toBeNull();
    click(host.querySelector("[data-account-proxy-btn]")!);
    await settle();
    expect(document.querySelector("[data-proxy-modal]")).not.toBeNull();
    expect(document.querySelector("[data-proxy-modal] select")).toBeNull();
    expect((document.querySelector("[data-remote-login-proxy-host]") as HTMLInputElement).value).toBe("127.0.0.1");
    click(document.querySelector("[data-list-item='proxy-none']")!);
    await settle();
    click(document.querySelector("[data-proxy-save-btn]")!);
    await settle();
    expect(puts).toEqual([
      expect.objectContaining({
        path: "/spaces/s1/agents/runner-accounts/ra-1/proxy",
        body: { proxy: { protocol: "none" } },
      }),
    ]);
  });
});
