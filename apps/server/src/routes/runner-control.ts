import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  runnerAccountConnectInput,
  runnerBindCreateInput,
  runnerBindRedeemInput,
  runnerClaimInput,
  runnerCommandCreateInput,
  runnerCommandUpdateInput,
  runnerHeartbeatInput,
  runnerRenameInput,
} from "@nootion/shared";
import { createHash } from "node:crypto";
import { runnerSource } from "../agent-pairing.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { ackCliSessionCleanup } from "../cli-session-cleanups.js";
import { RUNNER_BIND_CODE, runnerBindScript } from "../runner-control.js";

/** Strictly requires an authenticated human web session (never an API token or agent token). */
function requireHumanOwner(req: FastifyRequest) {
  if (req.tokenScope) {
    throw new HttpError(403, "token_not_allowed", "Personal runner control is restricted to signed-in human sessions.");
  }
  return requireUser(req);
}

function extractBearer(req: FastifyRequest): string | undefined {
  return /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
}

export const runnerControlRoutes: FastifyPluginAsync = async (app) => {
  // --- Human Web UI Endpoints (/api/runner-control/*) — strictly ownerUserId-isolated ---

  app.get("/runner-control/runners", async (req) => {
    const user = requireHumanOwner(req);
    const listed = app.runnerControl.listForOwner(user.id);
    let servedRunnerVersion = "";
    try {
      const source = await runnerSource();
      servedRunnerVersion = createHash("sha256").update(source, "utf8").digest("hex").slice(0, 12);
    } catch {
      servedRunnerVersion = "";
    }
    return { ...listed, servedRunnerVersion };
  });

  app.patch<{ Params: { runnerId: string } }>("/runner-control/runners/:runnerId", async (req) => {
    const user = requireHumanOwner(req);
    const input = parseBody(runnerRenameInput, req.body ?? {});
    return { runner: app.runnerControl.renameRunner(user.id, req.params.runnerId, input.name) };
  });

  app.post("/runner-control/bind-codes", async (req) => {
    const user = requireHumanOwner(req);
    const input = parseBody(runnerBindCreateInput, req.body ?? {});
    return { binding: app.runnerControl.createBindCode(user.id, input) };
  });

  app.get<{ Params: { bindId: string } }>("/runner-control/bind-codes/:bindId", async (req) => {
    const user = requireHumanOwner(req);
    return { binding: app.runnerControl.getBindCode(user.id, req.params.bindId) };
  });

  app.post<{ Params: { runnerId: string } }>("/runner-control/runners/:runnerId/commands", async (req) => {
    const user = requireHumanOwner(req);
    const input = parseBody(runnerCommandCreateInput, req.body ?? {});
    return { command: app.runnerControl.enqueueCommand(user.id, req.params.runnerId, input) };
  });

  app.get<{ Params: { commandId: string } }>("/runner-control/commands/:commandId", async (req) => {
    const user = requireHumanOwner(req);
    return { command: app.runnerControl.getCommandForOwner(user.id, req.params.commandId) };
  });

  app.delete<{ Params: { runnerId: string } }>("/runner-control/runners/:runnerId", async (req) => {
    const user = requireHumanOwner(req);
    return app.runnerControl.unbindRunner(user.id, req.params.runnerId);
  });

  // --- Personal Runner Daemon Endpoints (/api/runner/*) — authenticated by bind code or `ntr_...` token ---

  app.get<{ Params: { file: string } }>("/runner/bind/:file", async (req, reply) => {
    const windows = req.params.file.endsWith(".ps1");
    const code = windows ? req.params.file.slice(0, -4) : req.params.file;
    if (!RUNNER_BIND_CODE.test(code)) throw notFound();
    return reply
      .type("text/plain; charset=utf-8")
      .header("cache-control", "no-store")
      .send(runnerBindScript(app.config.appUrl, code, windows ? "ps1" : "sh"));
  });

  app.post("/runner/bind", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const input = parseBody(runnerBindRedeemInput, req.body ?? {});
    return app.runnerControl.redeemBindCode(input);
  });

  app.post("/runner/claim", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const input = parseBody(runnerClaimInput, req.body ?? {});
    return app.runnerControl.claimWithAgentToken(extractBearer(req), input);
  });

  app.post("/runner/heartbeat", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const runner = app.runnerControl.authenticateRunner(extractBearer(req));
    const input = parseBody(runnerHeartbeatInput, req.body ?? {});
    return app.runnerControl.heartbeat(runner, input);
  });

  app.post<{ Body: { timeoutMs?: number } | null }>("/runner/poll", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const runner = app.runnerControl.authenticateRunner(extractBearer(req));
    const timeoutMs =
      typeof req.body?.timeoutMs === "number" && Number.isFinite(req.body.timeoutMs)
        ? Math.min(Math.max(Math.trunc(req.body.timeoutMs), 0), 25_000)
        : 20_000;
    const ac = new AbortController();
    reply.raw.on("close", () => !reply.raw.writableEnded && ac.abort());
    return app.runnerControl.pollCommands(runner, timeoutMs, ac.signal);
  });

  app.post<{ Params: { commandId: string } }>("/runner/commands/:commandId/update", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const runner = app.runnerControl.authenticateRunner(extractBearer(req));
    const input = parseBody(runnerCommandUpdateInput, req.body ?? {});
    return app.runnerControl.updateCommandFromRunner(runner, req.params.commandId, input);
  });

  app.post<{ Params: { cleanupId: string } }>("/runner/cli-session-cleanups/:cleanupId/ack", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const runner = app.runnerControl.authenticateRunner(extractBearer(req));
    return ackCliSessionCleanup(app, req.params.cleanupId, { runnerId: runner.id });
  });

  app.post("/runner/accounts/connect", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const runner = app.runnerControl.authenticateRunner(extractBearer(req));
    const input = parseBody(runnerAccountConnectInput, req.body ?? {});
    return app.runnerControl.connectRunnerAccount(runner, input);
  });
};
