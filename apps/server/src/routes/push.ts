import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { pushDeviceInput, t } from "@nootion/shared";
import { z } from "zod";
import { notFound, parseBody, requireUser, unauthorized } from "../http.js";

const PING = ": ping\n\n";

/** The phones that receive notifications (see push.ts). */
export const pushRoutes: FastifyPluginAsync = async (app) => {
  const { devices } = app.notifier;

  app.get("/devices", async (req) => ({ devices: devices.list(requireUser(req).id) }));

  app.post("/devices", async (req) => devices.register(requireUser(req).id, parseBody(pushDeviceInput, req.body)));

  app.delete<{ Params: { id: string } }>("/devices/:id", async (req) => {
    if (!devices.remove(requireUser(req).id, req.params.id)) throw notFound();
    return { ok: true };
  });

  // To every device of the person who asks, browsers too.
  app.post("/test", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    await app.notifier.push(requireUser(req).id, { title: "Nootion", body: t("push.test"), url: "/reminders", tag: `test:${randomUUID()}` });
    return { ok: true };
  });

  // --- Asked by the app itself, which has no session, only what it was given when it was registered ---

  const deviceOf = (req: FastifyRequest) => {
    const found = devices.authenticate(req.headers["x-nootion-device"]);
    if (!found) throw unauthorized();
    return found;
  };

  /** Its FCM token, new or renewed. */
  app.put("/device", async (req) => {
    const device = deviceOf(req);
    devices.setToken(device.id, parseBody(z.object({ token: z.string().min(1).max(4096) }), req.body).token);
    return { ok: true };
  });

  /** The connection the Android app keeps open. */
  app.get("/stream", (req, reply) => {
    const device = deviceOf(req);
    const last = req.headers["last-event-id"];
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(PING);
    const disconnect = devices.connect(device, res, typeof last === "string" && /^\d{1,15}$/.test(last) ? Number(last) : null);
    // Ended by the server, it may take minutes to close when the phone is gone: a write in between would throw.
    const ping = setInterval(() => void (res.writableEnded || res.write(PING)), 45_000);
    // The response's: it closes too when the server is the one that ends the stream (signed out, a newer connection).
    res.on("close", () => {
      clearInterval(ping);
      disconnect();
    });
  });
};
