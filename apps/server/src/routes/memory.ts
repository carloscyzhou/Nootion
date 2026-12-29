import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  memoryCreateInput,
  memoryListQuery,
  memorySupersedeInput,
  memoryUpdateInput,
  type MemoryHistoryResponse,
  type MemoryListResponse,
  type MemoryResponse,
} from "@nootion/shared";
import { conversationScope, onOthersTask, requireSaidWho } from "../agents.js";
import { audit } from "../audit.js";
import { parseBody, requireUser } from "../http.js";
import type { MemoryReader } from "../memory.js";

/** What agents write down for each other (memory.ts). */
export const memoryRoutes: FastifyPluginAsync = async (app) => {
  type Id = { Params: { id: string } };

  function reader(req: FastifyRequest): MemoryReader {
    const { id: userId } = requireUser(req);
    requireSaidWho(app, req);
    return { userId, agentId: conversationScope(app, req)?.agentId ?? req.tokenScope?.agentId ?? null, onOthersTask: onOthersTask(app, req, userId) };
  }

  app.get("/memory", async (req): Promise<MemoryListResponse> => app.memory.list(reader(req), parseBody(memoryListQuery, req.query)));

  app.get<Id>("/memory/:id", async (req): Promise<MemoryHistoryResponse> => app.memory.history(reader(req), req.params.id));

  app.post("/memory", async (req): Promise<MemoryResponse> => ({ entry: app.memory.create(reader(req), parseBody(memoryCreateInput, req.body)) }));

  app.patch<Id>("/memory/:id", async (req): Promise<MemoryResponse> => ({
    entry: app.memory.update(reader(req), req.params.id, parseBody(memoryUpdateInput, req.body)),
  }));

  app.post<Id>("/memory/:id/supersede", async (req): Promise<MemoryResponse> => ({
    entry: app.memory.supersede(reader(req), req.params.id, parseBody(memorySupersedeInput, req.body)),
  }));

  /** Archived, or with `?permanent=1` deleted for good. */
  app.delete<Id & { Querystring: { permanent?: string } }>("/memory/:id", async (req): Promise<MemoryResponse> => {
    const forGood = req.query.permanent === "1";
    const who = reader(req);
    const entry = app.memory.remove(who, req.params.id, forGood);
    audit(app.db, req, {
      action: forGood ? "memory.deleted" : "memory.archived",
      // What is someone's own isn't told to the administrators who read the log.
      target: { type: "memory", id: entry.id, label: entry.scope === "user" ? null : entry.title },
      details: { scope: entry.scope, kind: entry.kind, actor: who.agentId ? "agent" : "person", ...(who.agentId ? { agentId: who.agentId } : {}) },
    });
    return { entry };
  });
};
