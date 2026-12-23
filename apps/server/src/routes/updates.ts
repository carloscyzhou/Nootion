import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { t, type UpdateStatus } from "@nootion/shared";
import { users } from "../db/schema.js";
import { HttpError, parseBody, requireAdmin } from "../http.js";
import { currentVersion, installKind, isNewer } from "../updates.js";
import { audit } from "../audit.js";
import { createSourceUpdater } from "../self-update.js";

/** Whether a newer Nootion is out, for administrators; each can stop being told about a given version. */
export const updateRoutes: FastifyPluginAsync = async (app) => {
  const { db, updates } = app;
  const source = createSourceUpdater({
    root: app.config.selfUpdate ? undefined : null,
    // Changes not written yet are, then a code other than 0: a service set to restart "on failure" only starts again too.
    exit: () => void app.close().finally(() => process.exit(75)),
  });

  const status = (dismissed: string | null): UpdateStatus => {
    const current = currentVersion();
    const latest = updates.latest();
    const available = !!latest && isNewer(latest.version, current);
    return {
      current,
      checking: updates.enabled(),
      checkedAt: updates.checkedAt()?.toISOString() ?? null,
      latest,
      available,
      upstream: updates.upstream(),
      install: installKind(source.checkout),
      error: updates.error(),
      dismissed: available && dismissed === latest.version,
    };
  };

  app.get("/", async (req) => status(requireAdmin(req).dismissedUpdate));

  // "Update now", for a server run from a git checkout: what the branch has that this server hasn't, and the update.
  app.get("/source", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    requireAdmin(req);
    return { source: await source.status() };
  });
  app.post("/source/check", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (req) => {
    requireAdmin(req);
    return { source: await source.status(true) };
  });
  app.post("/source/run", { config: { rateLimit: { max: 3, timeWindow: "1 minute" } } }, async (req) => {
    requireAdmin(req);
    const { stash } = parseBody(z.object({ stash: z.boolean().optional() }), req.body ?? {});
    const before = await source.status();
    if (!(await source.start({ stash }))) throw new HttpError(409, "cannot_update", t("update.cannotUpdate"));
    audit(db, req, { action: "server.updated", details: { from: before?.commit, commits: before?.behind } });
    return { source: await source.status() };
  });

  // "Check now".
  app.post(
    "/check",
    { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } },
    async (req) => {
      const admin = requireAdmin(req);
      await updates.check();
      return status(admin.dismissedUpdate);
    },
  );

  // Hides the warning for this version; a newer one shows it again.
  app.post("/dismiss", async (req) => {
    const admin = requireAdmin(req);
    const { version } = parseBody(
      z.object({ version: z.string().trim().min(1).max(50).nullable() }),
      req.body,
    );
    db.update(users)
      .set({ dismissedUpdate: version })
      .where(eq(users.id, admin.id))
      .run();
    return status(version);
  });
};
