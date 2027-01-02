import type { FastifyPluginAsync } from "fastify";
import { asrSettingsInput, asrTestInput, type AsrServerMessage } from "@nootion/shared";
import { findTokenUser } from "../api-tokens.js";
import { audit, changedKeys, settingsTarget } from "../audit.js";
import { parseBody, requireAdmin, requireUser } from "../http.js";

function sendJson(socket: { readyState: number; send: (data: string) => void }, msg: AsrServerMessage) {
  if (socket.readyState === 1) socket.send(JSON.stringify(msg));
}

export const asrRoutes: FastifyPluginAsync = async (app) => {
  const { db, asr } = app;

  app.get("/admin/asr", async (req) => {
    requireAdmin(req);
    return { settings: asr.get() };
  });

  app.put("/admin/asr", async (req) => {
    requireAdmin(req);
    const before = asr.get();
    const settings = asr.save(parseBody(asrSettingsInput, req.body ?? {}));
    // Never log the key itself, only which fields changed.
    const keys = changedKeys(before, settings);
    if (keys.length) audit(db, req, { action: "settings.changed", target: settingsTarget("asr"), details: { keys } });
    return { settings };
  });

  app.post("/admin/asr/test", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    requireAdmin(req);
    const input = parseBody(asrTestInput, req.body ?? {});
    const result = await asr.test(input);
    audit(db, req, { action: "settings.changed", target: settingsTarget("asr"), details: { tested: true, model: result.model } });
    return result;
  });

  app.get("/asr/status", async (req) => {
    requireUser(req);
    return { status: asr.status() };
  });

  app.get<{ Querystring: { token?: string } }>("/asr/ws", { websocket: true }, (socket, req) => {
    if (!req.user && req.query.token) {
      const found = findTokenUser(db, req.query.token);
      if (found) {
        req.user = found.user;
        req.tokenScope = found.scope;
      }
    }
    if (!req.user) {
      socket.close(4401, "Unauthorized");
      return;
    }

    const session = asr.openSession({
      onReady: () => sendJson(socket, { type: "ready" }),
      onPartial: (text) => sendJson(socket, { type: "partial", text }),
      onFinal: (text) => sendJson(socket, { type: "final", text }),
      onFinished: () => {
        sendJson(socket, { type: "finished" });
        try {
          socket.close(1000, "Finished");
        } catch {
          // Ignore.
        }
      },
      onError: (code, message) => {
        sendJson(socket, { type: "error", code, message });
        try {
          socket.close(1011, code);
        } catch {
          // Ignore.
        }
      },
    });
    if (!session) return;

    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        session.sendAudio(buf);
        return;
      }
      try {
        const parsed = JSON.parse(data.toString()) as { type?: string };
        if (parsed.type === "stop") session.stop();
      } catch {
        // Ignore malformed control frames.
      }
    });

    socket.on("close", () => session.close());
    socket.on("error", () => session.close());
  });
};
