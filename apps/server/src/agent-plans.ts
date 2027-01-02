import type { FastifyInstance } from "fastify";
import {
  TASK_PLAN_MAX,
  explicitTaskSplit,
  quotaLow,
  quotaOut,
  tasksRunning,
  type AgentInfo,
  type TaskPlan,
  type TaskPlanInput,
  type TaskPlanItem,
  type AgentTaskInfo,
  type PlannedTasksInput,
} from "@nootion/shared";
import type { AgentCaller } from "./agents.js";
import { HttpError } from "./http.js";

/**
 * Work told in a few sentences, cut into tasks by one of the person's own agents. What it proposes is only shown: the
 * tasks are made once the person agrees. The talk with it is a thread of messages of its own; nothing else is kept.
 */

/** The threads of messages in which work is cut into tasks: shown with the tasks being made, and nowhere else. */
export const PLAN_THREAD = "plan:";

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);
const words = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** The tasks an agent answered with, or null when it said something else. What it names that isn't there is left out. */
export function readPlan(answer: string, agents: Pick<AgentInfo, "id" | "name">[], pageIds: string[] = []): TaskPlanItem[] | null {
  let told: unknown;
  try {
    told = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1));
  } catch {
    return null;
  }
  const items = list((told as { tasks?: unknown }).tasks).slice(0, TASK_PLAN_MAX) as Record<string, unknown>[];
  if (!items.length || items.some((x) => !x || typeof x !== "object" || !words(x.title))) return null;
  return items.map((x, i) => ({
    title: words(x.title).slice(0, 300),
    description: words(x.description),
    ...(words(x.independent_delivery) ? { independentDelivery: words(x.independent_delivery).slice(0, 1000) } : {}),
    ...(words(x.split_benefit) ? { splitBenefit: words(x.split_benefit).slice(0, 1000) } : {}),
    acceptanceCriteria: list(x.acceptance)
      .map(words)
      .filter(Boolean)
      .map((line) => (Array.isArray(x.acceptance) ? `- [ ] ${line.replace(/^[-*]\s+(\[[ xX]\]\s*)?/, "")}` : line))
      .join("\n"),
    assigneeAgentIds: [...new Set(list(x.assignee).flatMap((name) => agents.find((a) => a.name === words(name).replace(/^@/, ""))?.id ?? []))],
    // Numbered from 1; only on those before it, so that they never wait for each other.
    dependsOn: [...new Set(list(x.depends_on).map((n) => Number(n) - 1))].filter((n) => Number.isInteger(n) && n >= 0 && n < i),
    relatedPageIds: list(x.pages)
      .map(words)
      .filter((id) => pageIds.includes(id)),
  }));
}

/** Who cuts the work: a command line that is there and can think, one of those named first, then of the project's. */
export function coordinatorOf(agents: AgentInfo[], named: string[], usual: string[]): AgentInfo | undefined {
  const rank = (a: AgentInfo) => [named, usual].findIndex((ids) => ids.includes(a.id)) + 1 || 3;
  return agents
    .filter((a) => a.scope === "global" && !a.paused && a.status !== "offline" && !quotaOut(a.quota) && !quotaLow(a.quota))
    .sort((a, b) => rank(a) - rank(b) || Number(b.kind === "claude-code") - Number(a.kind === "claude-code"))[0];
}

function instructions(text: string, team: AgentInfo[], named: string[], project: { name: string; rules: string } | null, pageIds: string[]) {
  const about = (a: AgentInfo) => ({
    name: a.name,
    ...(a.duty ? { duty: a.duty } : {}),
    online: a.status !== "offline",
    working_on: tasksRunning(a),
    at_once: a.tasksAtOnce,
  });
  return [
    "Your person wants work done and wrote what, below. Cut it into the task cards it takes, and answer with those only. Don't do the work, and create no task yourself: your person looks at your proposal first.",
    "",
    'Answer with one JSON object and nothing else: {"tasks":[{"title":"…","description":"…","acceptance":["…"],"assignee":"name","depends_on":[1],"pages":["id"],"independent_delivery":"…","split_benefit":"…"}]}',
    `- As few tasks as it takes: one, when one agent can do it in one go; ${TASK_PLAN_MAX} at most. Use one card by default. For each card in a split, name its independently verifiable deliverable and the benefit of separate tracking in independent_delivery and split_benefit. Include both in the description for the person to review. Parallel execution alone is insufficient.`,
    "- Everything in the language your person wrote in. The title in a few words. The description says all the agent needs, for it sees neither this message nor the other tasks.",
    "- acceptance: what can be checked once it is done, one item each; also what your person asked for in so many words.",
    "- assignee: a name from the list, by its duty and how busy it is. Those your person named get the work they were named for. Leave it out when anyone may take it.",
    "- depends_on: the numbers, from 1, of the tasks before it in your list that must be done first. Leave it out when there are none.",
    "- pages: of those listed, the ones the task needs.",
    "",
    `Agents: ${JSON.stringify(team.map(about))}`,
    ...(named.length ? [`Named by your person: ${JSON.stringify(named)}`] : []),
    ...(project ? [`Project: ${JSON.stringify(project)}`] : []),
    ...(pageIds.length ? [`Pages that go with it: ${JSON.stringify(pageIds)}`] : []),
    "",
    "## What your person wrote",
    text,
  ].join("\n");
}

export function createAgentPlans(app: FastifyInstance) {
  const teamOf = (caller: AgentCaller, spaceId: string) =>
    app.agentCollab.listAgents(spaceId, { viewer: { userId: caller.userId, all: false } }).filter((a) => !a.parentAgentId);

  return {
    /** Asks for the plan. Without a coordinator there is none, and the person makes the card as it is. */
    start(caller: AgentCaller, spaceId: string, input: TaskPlanInput): TaskPlan {
      const team = teamOf(caller, spaceId);
      const project = input.projectId ? app.agentCollab.listProjects(spaceId).find((p) => p.id === input.projectId) : undefined;
      if (input.projectId && !project) throw new HttpError(404, "not_found", "There is no such project in this space.");
      const named = team.filter((a) => input.agentIds.includes(a.id));
      const who = coordinatorOf(team, input.agentIds, project?.assigneeAgentIds ?? []);
      if (!who) throw new HttpError(409, "no_coordinator", "None of your agents is there to split it.");
      // Named with an "@", they would each answer.
      const text = named.reduce((said, a) => said.replaceAll(`@${a.name}`, a.name), input.text);
      const message = app.agentCollab.sendMessage(
        caller,
        spaceId,
        {
          toAgentId: who.id,
          projectId: project?.id ?? null,
          kind: "message",
          body: instructions(
            explicitTaskSplit(text) ? text.replace(/^\/split\s*/, "") : text,
            team.filter((a) => !a.paused),
            named.map((a) => a.name),
            project ? { name: project.name, rules: project.rules } : null,
            input.relatedPageIds,
          ),
          fileIds: input.fileIds,
          mentions: [],
          syncToPage: false,
        },
        undefined,
        { threadPrefix: PLAN_THREAD },
      );
      return { id: message.threadId.slice(PLAN_THREAD.length), coordinator: who.name, state: "waiting", note: "", tasks: [] };
    },

    get(caller: AgentCaller, spaceId: string, id: string): TaskPlan {
      const { messages } = app.agentCollab.getThread(spaceId, { threadId: PLAN_THREAD + id, viewer: app.agentCollab.viewerOf(caller, false) });
      const asked = messages.find((m) => m.fromType === "human");
      if (!asked) throw new HttpError(404, "not_found", "There is no such plan.");
      const team = app.agentCollab.listAgents(spaceId, { includeRevoked: true });
      const said = messages.filter((m) => m.fromAgentId && m.fromAgentId === asked.toAgentId);
      const answer = said.find((m) => m.kind !== "status_update");
      const pageIds = JSON.parse(/^Pages that go with it: (\[.*\])$/m.exec(asked.body)?.[1] ?? "[]") as string[];
      const tasks = answer
        ? readPlan(
            answer.body,
            team.filter((a) => !a.revokedAt),
            pageIds,
          )
        : null;
      return {
        id,
        coordinator: team.find((a) => a.id === asked.toAgentId)?.name ?? "",
        state: tasks ? "ready" : answer ? "unreadable" : "waiting",
        note: answer && !tasks ? answer.body.slice(0, 500) : (said.at(-1)?.body.slice(0, 500) ?? ""),
        tasks: tasks ?? [],
      };
    },

    /** Makes the tasks a person agreed to: all of them, or none. */
    create(caller: AgentCaller, spaceId: string, { tasks, key, splitApproved }: PlannedTasksInput): AgentTaskInfo[] {
      if (tasks.length > 1) {
        for (const task of tasks) app.agentCollab.validateNewTask(caller, { ...task, splitApproved }, true);
      }
      return app.db.transaction(() => {
        const made: AgentTaskInfo[] = [];
        tasks.forEach((task, i) => {
          if (task.dependsOn.some((n) => n >= i)) throw new HttpError(400, "invalid_input", "A task can only wait for those before it.");
          const { waitsFor, ...rest } = task;
          made.push(
            app.agentCollab.createTask(caller, spaceId, {
              ...rest,
              dependsOn: [...task.dependsOn.map((n) => made[n]!.id), ...waitsFor],
              maxAttempts: 3,
              requiredCapabilities: [],
              idempotencyKey: key && `${key}-${i}`,
            }),
          );
        });
        return made;
      });
    },
  };
}
