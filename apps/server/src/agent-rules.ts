import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import {
  AGENT_MAX_BODY_CHARS,
  atLeast,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  type AgentRuleEditMode,
  type AgentRuleScope,
  type AgentRuleSource,
  type AgentRuleSourceKind,
  type AgentRuleVersionInfo,
  type AgentRuleVersionMode,
  type AgentRulesHistoryQuery,
  type AgentRulesReadQuery,
  type AgentRulesRestoreInput,
  type AgentRulesSnapshot,
  type AgentRulesUpdateInput,
} from "@nootion/shared";
import { agentChats, agentEvents, agentMessages, agentProjects, agentRuleVersions, agentTasks, spaceAgentSettings, users } from "./db/schema.js";
import type { AgentCaller } from "./agents.js";
import { currentTokenScope } from "./api-tokens.js";
import { audit } from "./audit.js";
import { HttpError } from "./http.js";
import { getWorkspaceRole } from "./permissions.js";

const rulesHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);
const scopeKeyOf = (scope: AgentRuleScope, projectId: string | null) => (scope === "global" ? "global" : `project:${projectId}`);

type RuleAuthOperation =
  | { kind: "update"; mode: AgentRuleEditMode; content: string; match?: string }
  | { kind: "restore"; targetVersion: number };

const RULE_NOUN_RE = /规则|规范|准则|\brules?\b/i;
const GLOBAL_SCOPE_RE = /全局规则|空间规则|全局(?:的)?(?:规范|准则)?|空间级|\bglobal\s+(?:standing\s+)?rules?\b|\bspace(?:-wide)?\s+(?:standing\s+)?rules?\b|\bworkspace\s+rules?\b/i;
const PROJECT_SCOPE_RE = /项目规则|本项目(?:的)?(?:规则|规范|准则)?|\bproject(?:-level)?\s+(?:standing\s+)?rules?\b/i;
const RESTORE_INTENT_RE = /回滚|恢复|回退|还原|撤销|退回|\brestore\b|\broll\s*back\b|\brollback\b|\brevert\b/i;
const APPEND_INTENT_RE = /加入|添加|追加|新增|纳入|写入|补充|加上|加一条|增加|\badd\b|\bappend\b|\binclude\b|\badopt\b|\binsert\b|\bwrite\b|\bput\b/i;
const PATCH_INTENT_RE = /修改|更新|编辑|替换|改为|改成|调整|换成|修正|改写|变更|\bupdate\b|\bedit\b|\bmodify\b|\bchange\b|\bpatch\b|\breplace\b|\brewrite\b|\bclarify\b/i;
const REPLACE_INTENT_RE =
  /覆盖|重写|全部替换|整体替换|替换全部|替换整个|全部改为|全部改成|整体改为|整体改成|设为|清空|\boverwrite\b|\brewrite\b|\breplace\s+(?:all|entire|whole|the\s+entire|the\s+whole|full)\b|\bset\s+(?:the\s+)?(?:global|space|project)?\s*(?:standing\s+)?rules?\s+to\b|\bclear\b/i;
const DELETE_INTENT_RE = /删除|移除|去掉|删掉|清空|\bremove\b|\bdelete\b|\bdrop\b|\bstrip\b|\bclear\b/i;
const CLEAR_INTENT_RE = /清空|清除全部|删除全部|\bclear\b|\bempty\b|\bremove\s+all\b|\bdelete\s+all\b/i;
const ANY_RULE_OP_RE = new RegExp(
  `${RESTORE_INTENT_RE.source}|${APPEND_INTENT_RE.source}|${PATCH_INTENT_RE.source}|${REPLACE_INTENT_RE.source}|${DELETE_INTENT_RE.source}`,
  "i",
);

const DIRECTIVE_NEGATION_RE =
  /不要|先别|暂不|先不|别(?:把|在|往|给|去|再|动|改|加|删|回滚|恢复|回退|还原|替换|覆盖|重写|更新|修改|编辑|追加|新增|纳入|执行|操作|做|这样)|不(?:要|能|得|许|可|用|需要|打算|同意|批准|允许|接受|建议|应该|行|改|加|删|回滚|恢复|回退|还原|替换|覆盖|重写|更新|修改|编辑|追加|新增|纳入)|切勿|勿|禁止|拒绝|否定|反对|撤回|取消|停止|免了|算了|没让你|没有(?:让|要求|同意|批准|授权)|并未(?:同意|批准|授权)|并非|\b(?:do\s+not|don'?t|does\s+not|doesn'?t|did\s+not|didn'?t|will\s+not|won'?t|would\s+not|wouldn'?t|should\s+not|shouldn'?t|cannot|can'?t|must\s+not|mustn'?t|never|no\s+need|not\s+(?:to|now|yet|ready|approved|authorized|updating|editing|adding|changing|replacing|restoring|rolling|reverting)|refuse|refused|reject|rejected|decline|declined|forbid|forbidden|cancel|canceled|cancelled|abort|stop|skip|avoid|prevent|nope)\b|(?<![a-z0-9])no(?=[,!.:\s]|$)/i;

const QUESTION_MARKER_RE =
  /[?？]|要不要|是否|是不是|能不能|可不可以|能否|可否|请问|有没有必要|行不行|好不好|对不对|你觉得|(?:可以|能|需要|应该|要|改|加|回滚|恢复|替换|删除).{0,24}[吗呢么](?:$|[\s，,。!！])|\b(?:should|shall|can|could|would|may|might|do|does|did|are|is)\s+(?:we|i|you|it)\b|\bwhat\s+if\b|\bhow\s+about\b|\bwhy\s+not\b|\bwonder(?:ing)?\s+(?:if|whether)\b|\basking\s+(?:if|whether)\b|\bdo\s+you\s+think\b/i;

const UNCERTAIN_OR_QUOTED_RE =
  /引用|转述|原文|举例|示例|例如|比如|别人说|他说|她说|有人说|有人提议|日志里|文档里|记录显示|据说|听说|如果|假如|假设|万一|要是|也许|或许|可能(?:需要|要|会)|大概|待确认|待定|先讨论|讨论一下|先观察|暂缓|等我确认|等确认后|以后再|稍后再|不确定|不一定|考虑(?:一下|要不要)|评估一下|\b(?:he|she|they|someone|user|agent|log|logs|doc|docs|message|comment)\s+(?:said|wrote|asked|suggested|proposed|mentioned|quoted|says|writes)\b|\b(?:quoting|quoted|citing|for\s+example|e\.g\.|hypothetically|suppose|maybe|perhaps|possibly|consider|considering|thinking\s+(?:about|of)|not\s+sure|uncertain|hold\s+off|wait\s+(?:until|for)|pending\s+confirmation|let'?s\s+discuss|worth\s+considering|tentative)\b|\bif\s+we\b/i;

const NEGATED_SUFFIX_ACTION_RE =
  /^\s*(?:不要|别|先别|暂不|不能|不得|不用|不需要|切勿|勿|禁止|拒绝|不同意|取消|do\s+not|don'?t|never|cannot|can'?t|should\s+not|shouldn'?t|no\s+need\s+to|stop|skip|cancel)\s*(?:把|将)?\s*[^，。,.;\n]{0,40}(?:修改|更新|编辑|替换|改为|改成|调整|换成|删除|移除|去掉|回滚|恢复|回退|还原|覆盖|重写|追加|新增|加入|添加|update|edit|modify|change|patch|replace|rewrite|remove|delete|drop|restore|roll\s*back|rollback|revert|overwrite|add|append)/i;

const STANDALONE_REFUSAL_RE =
  /不要|先别|暂不|先不|别改|别加|别删|别执行|别做|别动|别这样|算了|免了|不同意|不批准|拒绝|取消|撤回|暂缓|待确认|待定|等我确认|等确认后|先讨论|先观察|[?？]|\b(?:do\s+not|don'?t|never\s+mind|cancel|abort|stop|hold\s+off|wait\s+(?:until|for)|pending\s+confirmation|not\s+yet|not\s+now|nope)\b|(?<![a-z0-9])no(?=[,!.:\s]|$)/i;

const STOP_WORDS = new Set([
  "a", "an", "the", "to", "of", "in", "on", "at", "for", "and", "or", "is", "are", "be", "with", "by", "this", "that", "it", "from", "as",
]);
const POLARITY_TOKENS = new Set([
  "never", "not", "always", "must", "only", "allow", "bypass", "skip", "disable", "forbid",
  "禁止", "不得", "不要", "必须", "允许", "跳过",
]);

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripBlockQuotesOnly(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");
}

function stripBlockQuotesAndCode(text: string): string {
  return stripBlockQuotesOnly(text.replace(/```[\s\S]*?```/g, " "));
}

function stripInlineQuotes(text: string): string {
  return text
    .replace(/“[^”\n]*”/g, " ")
    .replace(/‘[^’\n]*’/g, " ")
    .replace(/「[^」\n]*」/g, " ")
    .replace(/『[^』\n]*』/g, " ")
    .replace(/"[^"\n]*"/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/(?<![a-z0-9])'[^'\n]{2,}'(?![a-z0-9])/gi, " ");
}

function splitDirectiveClauses(line: string): string[] {
  return line
    .split(/(?<=[。！？?!;])|(?<=[a-z0-9\u4e00-\u9fff])\.(?=\s+[A-Z\u4e00-\u9fff])|\s+[—–]\s+|\s+--\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function mentionsOtherScopeOnly(clause: string, targetScope: AgentRuleScope): boolean {
  const hasGlobal = GLOBAL_SCOPE_RE.test(clause);
  const hasProject = PROJECT_SCOPE_RE.test(clause);
  return (targetScope === "project" && hasGlobal && !hasProject) || (targetScope === "global" && hasProject && !hasGlobal);
}

function assertClauseDirectiveClear(segment: string, fullClause: string) {
  if (DIRECTIVE_NEGATION_RE.test(segment)) {
    throw new HttpError(403, "authorization_negated_or_uncertain", "Human message negates or refuses the rule change; explicit affirmative confirmation is required.");
  }
  if (QUESTION_MARKER_RE.test(segment) || /[?？]\s*$/.test(fullClause)) {
    throw new HttpError(403, "authorization_negated_or_uncertain", "Human message is a question rather than explicit authorization; ask the human to confirm.");
  }
  if (UNCERTAIN_OR_QUOTED_RE.test(segment)) {
    throw new HttpError(403, "authorization_negated_or_uncertain", "Human message is quoted, hypothetical, or uncertain; explicit affirmative confirmation is required.");
  }
}

const NEGATED_PATCH_OBJECT_RE =
  /(?:规则|规范|准则|\brules?\b)\s*(?:先|暂|暂时|都|还|也)?\s*(?:不要|别|先别|暂不|先不|不能|不得|不用|不需要|禁止|拒绝|不同意|取消)|(?:不要|别|先别|暂不|先不|不能|不得|不用|不需要|禁止|拒绝|不同意|取消)\s*(?:把|将|对|给)/i;

function assertExplicitAffirmativeDirective(intentText: string, targetScope: AgentRuleScope, operation: RuleAuthOperation) {
  const lines = intentText.split(/\r?\n/);
  const contentNorm = operation.kind === "update" ? operation.content.toLowerCase() : "";
  const isPatchDeletion =
    operation.kind === "update" &&
    operation.mode === "patch" &&
    (!operation.content.trim() ||
      (() => {
        const diff = diffRuleLines(operation.match ?? "", operation.content);
        return diff.added.length === 0 && diff.removed.length > 0;
      })());
  const opRe =
    operation.kind === "restore"
      ? RESTORE_INTENT_RE
      : operation.mode === "append"
        ? APPEND_INTENT_RE
        : operation.mode === "replace"
          ? operation.content.trim()
            ? REPLACE_INTENT_RE
            : CLEAR_INTENT_RE
          : isPatchDeletion
            ? DELETE_INTENT_RE
            : PATCH_INTENT_RE;

  if (!opRe.test(intentText)) {
    throw new HttpError(
      403,
      "authorization_operation_mismatch",
      operation.kind === "restore"
        ? "Human authorization does not explicitly request a rule rollback/restore."
        : `Human authorization does not explicitly authorize rule ${operation.mode} operation.`,
    );
  }

  let inBulletPayload = false;
  let hasAffirmativeOp = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (inBulletPayload && operation.kind === "update" && /^(?:[-*+]|\d+\.)\s+/.test(line)) {
      continue;
    }
    inBulletPayload = false;

    for (const clause of splitDirectiveClauses(line)) {
      if (operation.kind === "restore") {
        if (mentionsOtherScopeOnly(clause, targetScope)) continue;
        assertClauseDirectiveClear(clause, clause);
        if (RESTORE_INTENT_RE.test(clause)) hasAffirmativeOp = true;
        continue;
      }

      if (mentionsOtherScopeOnly(clause, targetScope)) continue;
      const colonIdx = clause.search(/[:：]/);
      if (colonIdx >= 0) {
        const prefix = clause.slice(0, colonIdx).trim();
        const suffix = clause.slice(colonIdx + 1).trim();
        if (ANY_RULE_OP_RE.test(prefix)) {
          assertClauseDirectiveClear(prefix, clause);
          if (NEGATED_SUFFIX_ACTION_RE.test(suffix) && (operation.mode === "patch" || !APPEND_INTENT_RE.test(prefix))) {
            throw new HttpError(403, "authorization_negated_or_uncertain", "Human message negates the rule edit; explicit affirmative confirmation is required.");
          }
          if (!suffix) inBulletPayload = true;
          if (opRe.test(prefix) || (operation.mode === "patch" && opRe.test(suffix))) hasAffirmativeOp = true;
          continue;
        }
        if (ANY_RULE_OP_RE.test(suffix)) {
          const m = opRe.exec(suffix) ?? ANY_RULE_OP_RE.exec(suffix);
          const checkEnd = m ? m.index + m[0].length : suffix.length;
          assertClauseDirectiveClear(`${prefix} ${suffix.slice(0, checkEnd)}`, clause);
          if (opRe.test(suffix)) hasAffirmativeOp = true;
          continue;
        }
      }

      const m = opRe.exec(clause) ?? ANY_RULE_OP_RE.exec(clause);
      if (m) {
        if (operation.mode === "patch" && !isPatchDeletion) {
          const nounMatch = RULE_NOUN_RE.exec(clause);
          const headEnd = nounMatch ? Math.min(nounMatch.index, m.index) : Math.min(clause.length, m.index);
          const preVerbStart = Math.max(0, m.index - 12);
          const headPart = clause.slice(0, headEnd);
          const preVerbPart = clause.slice(preVerbStart, m.index + m[0].length);
          assertClauseDirectiveClear(headPart, clause);
          assertClauseDirectiveClear(preVerbPart, clause);
          if (NEGATED_PATCH_OBJECT_RE.test(clause.slice(0, m.index + m[0].length))) {
            throw new HttpError(403, "authorization_negated_or_uncertain", "Human message negates or refuses the rule change; explicit affirmative confirmation is required.");
          }
          if (QUESTION_MARKER_RE.test(clause.slice(0, m.index + m[0].length)) || UNCERTAIN_OR_QUOTED_RE.test(clause.slice(0, m.index + m[0].length))) {
            throw new HttpError(403, "authorization_negated_or_uncertain", "Human message is a question, quoted, or uncertain; explicit affirmative confirmation is required.");
          }
        } else {
          assertClauseDirectiveClear(clause.slice(0, m.index + m[0].length), clause);
        }
        if (opRe.test(clause)) hasAffirmativeOp = true;
        continue;
      }

      const clauseNorm = clause.toLowerCase().replace(/^[-*+\d.\s]+/, "").trim();
      const isRulePayloadClause = clauseNorm.length >= 4 && contentNorm.includes(clauseNorm);
      if (!isRulePayloadClause && (STANDALONE_REFUSAL_RE.test(clause) || QUESTION_MARKER_RE.test(clause) || UNCERTAIN_OR_QUOTED_RE.test(clause))) {
        throw new HttpError(403, "authorization_negated_or_uncertain", "Human message refuses, questions, or defers the rule change; explicit affirmative confirmation is required.");
      }
    }
  }

  if (!hasAffirmativeOp) {
    throw new HttpError(
      403,
      "authorization_operation_mismatch",
      operation.kind === "restore"
        ? "Human authorization does not explicitly request a rule rollback/restore."
        : `Human authorization does not explicitly authorize rule ${operation.mode} operation.`,
    );
  }
}

function mentionsNamedProject(text: string, project: { id: string; name: string }): boolean {
  if (text.includes(project.id)) return true;
  const name = project.name.trim();
  if (name.length < 2) return false;
  if (/[\u4e00-\u9fff]/.test(name)) return text.includes(name);
  return new RegExp(`(?<![a-z0-9])${escapeRe(name)}(?![a-z0-9])`, "i").test(text);
}

function extractTokens(text: string): string[] {
  const normalized = text.toLowerCase();
  const tokens: string[] = [];
  for (const m of normalized.matchAll(/[a-z0-9][a-z0-9._:/-]*/g)) {
    const w = m[0].replace(/^[._:/-]+|[._:/-]+$/g, "");
    if (w.length >= 2 && !STOP_WORDS.has(w)) tokens.push(w);
  }
  for (const m of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) tokens.push(run);
    else {
      for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
    }
  }
  return [...new Set(tokens)];
}

function tokenMatchRatio(tokens: string[], authNormalized: string): number {
  if (!tokens.length) return 1;
  let matched = 0;
  for (const tok of tokens) {
    if (authNormalized.includes(tok)) matched++;
  }
  return matched / tokens.length;
}

function diffRuleLines(oldText: string, newText: string): { removed: string[]; added: string[] } {
  const oldLines = oldText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const newLines = newText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const newCounts = new Map<string, number>();
  for (const l of newLines) newCounts.set(l, (newCounts.get(l) ?? 0) + 1);
  const removed: string[] = [];
  for (const l of oldLines) {
    const c = newCounts.get(l) ?? 0;
    if (c > 0) newCounts.set(l, c - 1);
    else removed.push(l);
  }
  const oldCounts = new Map<string, number>();
  for (const l of oldLines) oldCounts.set(l, (oldCounts.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of newLines) {
    const c = oldCounts.get(l) ?? 0;
    if (c > 0) oldCounts.set(l, c - 1);
    else added.push(l);
  }
  return { removed, added };
}

function verifyLinesBoundToAuth(
  lines: string[],
  authNormalized: string,
  minLineRatio: number,
  minOverallRatio: number,
  errorCode: string,
  polarityMessage: string,
  mismatchMessage: string,
) {
  const allTokens: string[] = [];
  for (const line of lines) {
    const tokens = extractTokens(line);
    if (!tokens.length) continue;
    allTokens.push(...tokens);
    for (const tok of tokens) {
      if (POLARITY_TOKENS.has(tok) && !authNormalized.includes(tok)) {
        throw new HttpError(403, errorCode, polarityMessage);
      }
    }
    if (tokenMatchRatio(tokens, authNormalized) < minLineRatio) {
      throw new HttpError(403, errorCode, mismatchMessage);
    }
  }
  const uniqueTokens = [...new Set(allTokens)];
  if (!uniqueTokens.length || tokenMatchRatio(uniqueTokens, authNormalized) < minOverallRatio) {
    throw new HttpError(403, errorCode, mismatchMessage);
  }
}

function verifyContentBinding(payloadText: string, intentText: string, op: Extract<RuleAuthOperation, { kind: "update" }>) {
  const authNormalized = payloadText.toLowerCase();
  if (op.mode === "replace" && !op.content.trim()) {
    if (!CLEAR_INTENT_RE.test(intentText)) {
      throw new HttpError(403, "authorization_content_mismatch", "Clearing rules requires explicit clear/empty authorization from the human.");
    }
    return;
  }

  if (op.mode === "patch") {
    const matchText = op.match ?? "";
    const matchLines = matchText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!matchLines.length) {
      throw new HttpError(403, "authorization_target_mismatch", "Patch authorization requires a non-empty existing rule target.");
    }
    if (!op.content.trim()) {
      if (!DELETE_INTENT_RE.test(intentText)) {
        throw new HttpError(403, "authorization_operation_mismatch", "Removing a rule requires explicit remove/delete authorization from the human.");
      }
      verifyLinesBoundToAuth(
        matchLines,
        authNormalized,
        0.75,
        0.75,
        "authorization_target_mismatch",
        "Removed rule target contains directive terms not present in the human authorization.",
        "Human authorization must explicitly specify the rule text being removed.",
      );
      return;
    }

    if (matchText.trim() === op.content.trim()) {
      throw new HttpError(403, "authorization_content_mismatch", "Patch makes no changes to the matched rule text.");
    }
    const { removed: changedMatchLines, added: changedContentLines } = diffRuleLines(matchText, op.content);
    if (!changedContentLines.length && changedMatchLines.length) {
      if (!DELETE_INTENT_RE.test(intentText)) {
        throw new HttpError(403, "authorization_operation_mismatch", "Removing a rule line via patch requires explicit remove/delete authorization from the human.");
      }
      verifyLinesBoundToAuth(
        changedMatchLines,
        authNormalized,
        0.75,
        0.75,
        "authorization_target_mismatch",
        "Removed rule target contains directive terms not present in the human authorization.",
        "Human authorization must explicitly specify the rule text being removed.",
      );
      return;
    }

    const oldTargetLines = changedMatchLines.length ? changedMatchLines : matchLines;
    verifyLinesBoundToAuth(
      oldTargetLines,
      authNormalized,
      0.75,
      0.75,
      "authorization_target_mismatch",
      "Modified old rule target contains directive terms not present in the human authorization.",
      "Human authorization must explicitly specify the existing rule text being modified.",
    );
    verifyLinesBoundToAuth(
      changedContentLines,
      authNormalized,
      0.75,
      0.8,
      "authorization_content_mismatch",
      "Rule content introduces directive terms not present in the human authorization.",
      "New rule text does not match what the human explicitly authorized.",
    );
    return;
  }

  const lines = op.content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  verifyLinesBoundToAuth(
    lines,
    authNormalized,
    0.75,
    0.8,
    "authorization_content_mismatch",
    "Rule content introduces directive terms not present in the human authorization.",
    "Each rule line being written must match what the human explicitly authorized.",
  );
}

function toVersionInfo(row: typeof agentRuleVersions.$inferSelect): AgentRuleVersionInfo {
  return {
    id: row.id,
    spaceId: row.spaceId,
    scope: row.scope,
    projectId: row.projectId ?? null,
    version: row.version,
    previousVersion: row.previousVersion ?? null,
    previousContent: row.previousContent,
    content: row.content,
    mode: row.mode,
    actorType: row.actorType,
    actorUserId: row.actorUserId ?? null,
    actorAgentId: row.actorAgentId ?? null,
    actorName: row.actorName,
    sourceKind: row.sourceKind,
    sourceId: row.sourceId ?? null,
    sourceMessageId: row.sourceMessageId ?? null,
    reason: row.reason,
    restoredFromVersion: row.restoredFromVersion ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface RuleWriteOptions {
  req?: FastifyRequest | null;
  viaMcp?: boolean;
  onOthersTask?: boolean;
  now?: Date;
}

export function createAgentRules(app: FastifyInstance) {
  const { db } = app;
  const collab = app.agentCollab;

  function ensureSpaceSettings(spaceId: string, now = new Date()) {
    const read = () => db.select().from(spaceAgentSettings).where(eq(spaceAgentSettings.spaceId, spaceId)).get();
    let row = read();
    if (!row) {
      db.insert(spaceAgentSettings).values({ spaceId, updatedAt: now }).onConflictDoNothing().run();
      row = read()!;
    }
    return row;
  }

  function loadProject(spaceId: string, projectId: string) {
    const proj = db.select().from(agentProjects).where(and(eq(agentProjects.id, projectId), eq(agentProjects.spaceId, spaceId))).get();
    if (!proj) throw new HttpError(404, "project_not_found", `Project "${projectId}" was not found in this space.`);
    return proj;
  }

  function canEditScope(
    caller: AgentCaller,
    spaceId: string,
    scope: AgentRuleScope,
    project: typeof agentProjects.$inferSelect | null,
    onOthersTask = false,
  ): { allowed: boolean; reason?: string } {
    if (currentTokenScope()?.readOnly) return { allowed: false, reason: "A write token is required to edit rules." };
    const role = getWorkspaceRole(db, caller.userId, spaceId);
    if (!role) return { allowed: false, reason: "Membership in this space is required." };
    const isSpaceEditor = atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[role], "editor");

    if (caller.type === "agent") {
      if (collab.isSubAgent(caller.agentId)) return { allowed: false, reason: "Sub-agents cannot edit global or project rules." };
      if (onOthersTask) return { allowed: false, reason: "Agents working on another person's task cannot edit rules." };
    }

    if (scope === "global") {
      if (!isSpaceEditor) return { allowed: false, reason: "Editor or owner role in this space is required to edit global rules." };
      return { allowed: true };
    }

    if (!project) return { allowed: false, reason: "Project scope requires a valid projectId." };
    if (project.archivedAt) return { allowed: false, reason: "Cannot edit rules of an archived project." };
    if (caller.type === "agent") {
      if (project.ownerUserId && project.ownerUserId !== caller.userId) {
        return { allowed: false, reason: `Only the owner of "${project.name}" may edit its rules through an agent.` };
      }
      if (!isSpaceEditor && project.ownerUserId !== caller.userId) {
        return { allowed: false, reason: "Editor role or project ownership is required to edit project rules." };
      }
      return { allowed: true };
    }
    if (!isSpaceEditor && project.ownerUserId !== caller.userId) {
      return { allowed: false, reason: "Editor role or project ownership is required to edit project rules." };
    }
    return { allowed: true };
  }

  /** Prevents replaying a previously consumed human chat/task authorization on the same rule scope. */
  function assertSourceNotConsumed(
    spaceId: string,
    scopeKey: string,
    sourceKind: AgentRuleSourceKind,
    sourceId: string | null,
    sourceMessageId: string | null,
  ) {
    if ((sourceKind !== "chat" && sourceKind !== "task") || !sourceId) return;
    const existing = db
      .select({ id: agentRuleVersions.id })
      .from(agentRuleVersions)
      .where(
        and(
          eq(agentRuleVersions.spaceId, spaceId),
          eq(agentRuleVersions.scopeKey, scopeKey),
          eq(agentRuleVersions.sourceKind, sourceKind),
          eq(agentRuleVersions.sourceId, sourceId),
          sourceMessageId ? eq(agentRuleVersions.sourceMessageId, sourceMessageId) : isNull(agentRuleVersions.sourceMessageId),
        ),
      )
      .get();
    if (existing) {
      throw new HttpError(
        409,
        "authorization_already_used",
        "This human authorization has already been applied to this rule scope; provide a new explicit human message for further changes.",
      );
    }
  }

  /** Verifies server-stored human text explicitly and affirmatively binds to scope, operation, and old/new text or target version. */
  function verifyAuthorizationBinding(
    spaceId: string,
    authText: string,
    params: {
      scope: AgentRuleScope;
      project: typeof agentProjects.$inferSelect | null;
      sourceKind: "chat" | "task";
      sourceProjectId: string | null;
      operation: RuleAuthOperation;
    },
  ) {
    const { scope, project, sourceKind, sourceProjectId, operation } = params;
    const payloadText = stripBlockQuotesOnly(authText);
    const nonBlockText = stripBlockQuotesAndCode(authText);
    const intentText = stripInlineQuotes(nonBlockText);

    if (!RULE_NOUN_RE.test(intentText)) {
      throw new HttpError(403, "authorization_mismatch", "Human source does not explicitly authorize a rule change or rollback.");
    }

    const mentionsGlobal = GLOBAL_SCOPE_RE.test(intentText);
    const mentionsTargetProject = project ? mentionsNamedProject(nonBlockText, project) : false;
    const mentionsProject = PROJECT_SCOPE_RE.test(intentText) || mentionsTargetProject;

    if (scope === "global") {
      if (!mentionsGlobal) {
        throw new HttpError(403, "authorization_scope_mismatch", "Human authorization must explicitly specify global/space rules scope.");
      }
    } else if (project) {
      if (!mentionsProject) {
        throw new HttpError(403, "authorization_scope_mismatch", "Human authorization must explicitly specify project rules scope.");
      }
      if (!sourceProjectId && !mentionsTargetProject) {
        throw new HttpError(
          403,
          "authorization_scope_mismatch",
          `Human authorization from a non-project ${sourceKind} must explicitly name project "${project.name}".`,
        );
      }
      if (!mentionsTargetProject) {
        const others = db.select({ id: agentProjects.id, name: agentProjects.name }).from(agentProjects).where(eq(agentProjects.spaceId, spaceId)).all();
        if (others.some((p) => p.id !== project.id && mentionsNamedProject(nonBlockText, p))) {
          throw new HttpError(403, "authorization_scope_mismatch", "Human authorization names a different project.");
        }
      }
    }

    assertExplicitAffirmativeDirective(intentText, scope, operation);

    if (operation.kind === "restore") {
      const v = operation.targetVersion;
      const versionPatterns = [
        new RegExp(`\\bv\\s*${v}\\b`, "i"),
        new RegExp(`\\bversion\\s*#?\\s*${v}\\b`, "i"),
        new RegExp(`(?<![0-9])版本\\s*#?\\s*v?\\s*${v}(?![0-9])`, "i"),
        new RegExp(`(?<![0-9])第\\s*${v}\\s*版(?![0-9])`),
        new RegExp(`(?<![0-9])#${v}(?![0-9])`),
        new RegExp(`(?<![0-9])${v}\\s*版(?![0-9])`),
      ];
      if (!versionPatterns.some((re) => re.test(intentText))) {
        throw new HttpError(403, "authorization_target_mismatch", `Human authorization must explicitly specify target version ${v} for rollback.`);
      }
      return;
    }

    verifyContentBinding(payloadText, intentText, operation);
  }

  /** Validates caller authorization & server-verifiable human provenance to prevent self-attestation, cross-scope reuse, or prompt-injection. */
  function validateWriteAuthorization(
    caller: AgentCaller,
    spaceId: string,
    scope: AgentRuleScope,
    project: typeof agentProjects.$inferSelect | null,
    input: { expectedVersion?: number; source?: AgentRuleSource; userConfirmed?: boolean },
    operation: RuleAuthOperation,
    opts: RuleWriteOptions,
  ): { sourceKind: AgentRuleSourceKind; sourceId: string | null; sourceMessageId: string | null } {
    if (caller.type === "agent") collab.requireActive(caller.agentId);
    const perm = canEditScope(caller, spaceId, scope, project, opts.onOthersTask);
    if (!perm.allowed) {
      throw new HttpError(403, "forbidden", perm.reason ?? "Not allowed to edit these rules.");
    }

    const tokenScope = currentTokenScope();
    const viaTokenOrMcp = Boolean(opts.viaMcp || tokenScope || caller.type === "agent");
    if (!viaTokenOrMcp) {
      // Signed-in human browser session acting directly in the web UI.
      return { sourceKind: "web", sourceId: null, sourceMessageId: null };
    }

    if (input.expectedVersion === undefined) {
      throw new HttpError(400, "expected_version_required", "Read the current rules first and pass expectedVersion to prevent concurrent overwrites.");
    }
    if (input.userConfirmed !== true) {
      throw new HttpError(
        403,
        "user_confirmation_required",
        "Rules can only be updated or restored when the user explicitly requests it (userConfirmed: true) with a verifiable chat or task source.",
      );
    }
    if (!input.source || (input.source.kind !== "chat" && input.source.kind !== "task")) {
      throw new HttpError(
        403,
        "authorization_source_required",
        'Self-reported confirmation is not sufficient. Provide a verifiable human source: source.kind "chat" (chatId + messageId) or "task" (taskId).',
      );
    }

    const key = scopeKeyOf(scope, project?.id ?? null);
    let sourceKind: "chat" | "task";
    let sourceId: string;
    let sourceMessageId: string | null = null;
    let sourceProjectId: string | null = null;
    let authText = "";

    if (input.source.kind === "chat") {
      if (!input.source.chatId || !input.source.messageId) {
        throw new HttpError(403, "authorization_source_required", 'Chat rule authorization requires both chatId and a direct human messageId.');
      }
      const chat = db.select().from(agentChats).where(and(eq(agentChats.id, input.source.chatId), eq(agentChats.spaceId, spaceId))).get();
      if (!chat || chat.archivedAt || chat.ownerUserId !== caller.userId) {
        throw new HttpError(403, "invalid_source", "Source chat does not exist, is archived, or does not belong to you.");
      }
      if (scope === "project" && project && chat.projectId && chat.projectId !== project.id) {
        throw new HttpError(403, "scope_mismatch", "Source chat belongs to a different project.");
      }
      const msg = db
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.id, input.source.messageId), eq(agentMessages.spaceId, spaceId), eq(agentMessages.threadId, `chat:${chat.id}`)))
        .get();
      if (!msg || msg.fromType !== "human" || msg.fromUserId !== caller.userId) {
        throw new HttpError(403, "untrusted_source", "Source message must be a direct human message from the authorized user in that chat.");
      }
      sourceKind = "chat";
      sourceId = chat.id;
      sourceMessageId = msg.id;
      sourceProjectId = chat.projectId ?? null;
      authText = msg.body;
    } else {
      if (!input.source.taskId) {
        throw new HttpError(403, "authorization_source_required", 'Task rule authorization requires taskId.');
      }
      const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, input.source.taskId), eq(agentTasks.spaceId, spaceId))).get();
      if (!task || task.ownerUserId !== caller.userId) {
        throw new HttpError(403, "invalid_source", "Source task does not exist or does not belong to you.");
      }
      if (task.status === "cancelled" || task.status === "done") {
        throw new HttpError(409, "invalid_source", "Cannot use a completed or cancelled task as rule edit source.");
      }
      if (scope === "project" && project && task.projectId && task.projectId !== project.id) {
        throw new HttpError(403, "scope_mismatch", "Source task belongs to a different project.");
      }
      const taskEvents = db
        .select({ eventType: agentEvents.eventType, payload: agentEvents.payload })
        .from(agentEvents)
        .where(and(eq(agentEvents.spaceId, spaceId), eq(agentEvents.taskId, task.id)))
        .orderBy(asc(agentEvents.createdAt))
        .all();

      if (input.source.messageId) {
        const msg = db
          .select()
          .from(agentMessages)
          .where(and(eq(agentMessages.id, input.source.messageId), eq(agentMessages.spaceId, spaceId), eq(agentMessages.taskId, task.id)))
          .get();
        if (!msg || msg.fromType !== "human" || msg.fromUserId !== caller.userId) {
          throw new HttpError(403, "untrusted_source", "Source task message must be a direct human message from the authorized user in that task.");
        }
        const fromToken = taskEvents.some((e) => e.eventType === "message_sent" && e.payload?.messageId === msg.id && e.payload?.viaToken === true);
        if (fromToken) {
          throw new HttpError(403, "untrusted_source", "Token-originated messages cannot authorize rule edits; authorization must come from a direct human session.");
        }
        sourceMessageId = msg.id;
        authText = msg.body;
      } else {
        if (task.createdByType !== "human" || task.createdById !== caller.userId) {
          throw new HttpError(403, "untrusted_source", "Agent-created tasks cannot authorize rule edits without a direct human message (messageId).");
        }
        const createdViaToken = taskEvents.some((e) => e.eventType === "task_created" && e.payload?.viaToken === true);
        if (createdViaToken) {
          throw new HttpError(403, "untrusted_source", "Token-created tasks cannot authorize rule edits without a direct human message (messageId).");
        }
        let tampered = false;
        for (const e of taskEvents) {
          if (e.payload?.textEditedByNonSession === true) tampered = true;
          else if (e.payload?.textEditedBySession === true) tampered = false;
        }
        if (tampered) {
          throw new HttpError(403, "untrusted_source", "Task text was modified by an agent/token; provide a direct human message (messageId) to authorize rule edits.");
        }
        sourceMessageId = null;
        authText = [task.title, task.description, task.acceptanceCriteria].filter(Boolean).join("\n");
      }
      sourceKind = "task";
      sourceId = task.id;
      sourceProjectId = task.projectId ?? null;
    }

    verifyAuthorizationBinding(spaceId, authText, { scope, project, sourceKind, sourceProjectId, operation });
    assertSourceNotConsumed(spaceId, key, sourceKind, sourceId, sourceMessageId);

    return { sourceKind, sourceId, sourceMessageId };
  }

  function actorMeta(caller: AgentCaller) {
    if (caller.type === "agent") {
      return { actorType: "agent" as const, actorUserId: caller.userId, actorAgentId: caller.agentId, actorName: caller.name };
    }
    const userName = caller.userName || (db.select({ name: users.name }).from(users).where(eq(users.id, caller.userId)).get()?.name ?? "User");
    return { actorType: "human" as const, actorUserId: caller.userId, actorAgentId: null, actorName: userName };
  }

  function read(caller: AgentCaller, spaceId: string, query: AgentRulesReadQuery, onOthersTask = false): AgentRulesSnapshot {
    const project = query.scope === "project" ? loadProject(spaceId, query.projectId!) : null;
    const perm = canEditScope(caller, spaceId, query.scope, project, onOthersTask);
    const key = scopeKeyOf(query.scope, project?.id ?? null);
    const history = query.includeHistory
      ? db
          .select()
          .from(agentRuleVersions)
          .where(and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key)))
          .orderBy(desc(agentRuleVersions.version))
          .limit(query.historyLimit)
          .all()
          .map(toVersionInfo)
      : undefined;

    if (query.scope === "global") {
      const row = ensureSpaceSettings(spaceId);
      return {
        spaceId,
        scope: "global",
        projectId: null,
        projectName: null,
        rules: row.rules,
        version: row.rulesVersion,
        hash: rulesHash(row.rules),
        canEdit: perm.allowed,
        updatedAt: row.updatedAt.toISOString(),
        ...(history ? { history } : {}),
      };
    }

    return {
      spaceId,
      scope: "project",
      projectId: project!.id,
      projectName: project!.name,
      rules: project!.rules,
      version: project!.rulesVersion,
      hash: rulesHash(project!.rules),
      canEdit: perm.allowed,
      updatedAt: project!.updatedAt.toISOString(),
      ...(history ? { history } : {}),
    };
  }

  function listHistory(caller: AgentCaller, spaceId: string, query: AgentRulesHistoryQuery): { versions: AgentRuleVersionInfo[]; total: number } {
    void caller;
    const project = query.scope === "project" ? loadProject(spaceId, query.projectId!) : null;
    const key = scopeKeyOf(query.scope, project?.id ?? null);
    const all = db
      .select()
      .from(agentRuleVersions)
      .where(and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key)))
      .orderBy(desc(agentRuleVersions.version))
      .all();
    return {
      total: all.length,
      versions: all.slice(query.offset, query.offset + query.limit).map(toVersionInfo),
    };
  }

  function applyMode(current: string, input: Pick<AgentRulesUpdateInput, "mode" | "content" | "match">): string {
    let next: string;
    if (input.mode === "replace") {
      next = input.content.trim();
    } else if (input.mode === "append") {
      const addition = input.content.trim();
      next = current.trim() ? `${current.trimEnd()}\n\n${addition}` : addition;
    } else {
      const match = input.match!;
      const first = current.indexOf(match);
      if (first < 0) throw new HttpError(409, "match_not_found", "The match text was not found in the current rules.");
      if (current.indexOf(match, first + match.length) >= 0) {
        throw new HttpError(409, "match_ambiguous", "The match text appears multiple times in the current rules; provide more surrounding context.");
      }
      next = `${current.slice(0, first)}${input.content}${current.slice(first + match.length)}`.trim();
    }
    if (next.length > AGENT_MAX_BODY_CHARS) {
      throw new HttpError(400, "rules_too_long", `Rules exceed maximum length of ${AGENT_MAX_BODY_CHARS} characters.`);
    }
    return next;
  }

  function writeVersioned(params: {
    caller: AgentCaller;
    spaceId: string;
    scope: AgentRuleScope;
    project: typeof agentProjects.$inferSelect | null;
    expectedVersion?: number;
    computeNext: (current: string) => string;
    mode: AgentRuleVersionMode;
    reason: string;
    sourceKind: AgentRuleSourceKind;
    sourceId: string | null;
    sourceMessageId: string | null;
    restoredFromVersion?: number | null;
    req?: FastifyRequest | null;
    now: Date;
  }): { snapshot: AgentRulesSnapshot; change: AgentRuleVersionInfo } {
    const { caller, spaceId, scope, project, expectedVersion, computeNext, mode, reason, sourceKind, sourceId, sourceMessageId, restoredFromVersion, req, now } = params;
    const actor = actorMeta(caller);
    const key = scopeKeyOf(scope, project?.id ?? null);

    const committed = db.transaction(() => {
      assertSourceNotConsumed(spaceId, key, sourceKind, sourceId, sourceMessageId);
      if (scope === "global") {
        const current = ensureSpaceSettings(spaceId, now);
        if (expectedVersion !== undefined && current.rulesVersion !== expectedVersion) {
          throw new HttpError(409, "version_conflict", `Global rules version conflict: expected ${expectedVersion}, current is ${current.rulesVersion}. Re-read before editing.`);
        }
        const nextContent = computeNext(current.rules);
        const nextVersion = current.rulesVersion + 1;
        const updated = db
          .update(spaceAgentSettings)
          .set({ rules: nextContent, rulesVersion: nextVersion, updatedAt: now })
          .where(and(eq(spaceAgentSettings.spaceId, spaceId), eq(spaceAgentSettings.rulesVersion, current.rulesVersion)))
          .returning()
          .get();
        if (!updated) throw new HttpError(409, "version_conflict", "Global rules were updated concurrently; re-read and retry.");

        const versionRow = db
          .insert(agentRuleVersions)
          .values({
            id: randomUUID(),
            spaceId,
            scope: "global",
            scopeKey: key,
            projectId: null,
            version: nextVersion,
            previousVersion: current.rulesVersion,
            previousContent: current.rules,
            content: nextContent,
            mode,
            ...actor,
            sourceKind,
            sourceId,
            sourceMessageId,
            reason,
            restoredFromVersion: restoredFromVersion ?? null,
            createdAt: now,
          })
          .returning()
          .get();
        return { rules: updated.rules, version: updated.rulesVersion, updatedAt: updated.updatedAt, versionRow };
      }

      const current = loadProject(spaceId, project!.id);
      if (expectedVersion !== undefined && current.rulesVersion !== expectedVersion) {
        throw new HttpError(409, "version_conflict", `Project rules version conflict: expected ${expectedVersion}, current is ${current.rulesVersion}. Re-read before editing.`);
      }
      const nextContent = computeNext(current.rules);
      const nextVersion = current.rulesVersion + 1;
      const updated = db
        .update(agentProjects)
        .set({ rules: nextContent, rulesVersion: nextVersion, updatedAt: now })
        .where(and(eq(agentProjects.id, current.id), eq(agentProjects.spaceId, spaceId), eq(agentProjects.rulesVersion, current.rulesVersion)))
        .returning()
        .get();
      if (!updated) throw new HttpError(409, "version_conflict", "Project rules were updated concurrently; re-read and retry.");

      const versionRow = db
        .insert(agentRuleVersions)
        .values({
          id: randomUUID(),
          spaceId,
          scope: "project",
          scopeKey: key,
          projectId: current.id,
          version: nextVersion,
          previousVersion: current.rulesVersion,
          previousContent: current.rules,
          content: nextContent,
          mode,
          ...actor,
          sourceKind,
          sourceId,
          sourceMessageId,
          reason,
          restoredFromVersion: restoredFromVersion ?? null,
          createdAt: now,
        })
        .returning()
        .get();
      return { rules: updated.rules, version: updated.rulesVersion, updatedAt: updated.updatedAt, versionRow };
    });

    const eventType = mode === "restore" ? "rules_restored" : "rules_updated";
    collab.logEvent(spaceId, eventType, {
      agentId: actor.actorAgentId,
      actorUserId: actor.actorType === "human" ? actor.actorUserId : null,
      taskId: sourceKind === "task" ? sourceId : null,
      payload: {
        scope,
        ...(project ? { projectId: project.id, project: project.name } : {}),
        mode,
        previousVersion: committed.versionRow.previousVersion,
        version: committed.version,
        ...(restoredFromVersion ? { restoredFromVersion } : {}),
        sourceKind,
        ...(sourceId ? { sourceId } : {}),
        ...(sourceMessageId ? { sourceMessageId } : {}),
        ...(reason ? { reason } : {}),
        actorName: actor.actorName,
      },
      now,
    });

    audit(db, req ?? null, {
      action: mode === "restore" ? "rules.restored" : "rules.updated",
      target: {
        type: "settings",
        id: project ? `project-rules:${project.id}` : `global-rules:${spaceId}`,
        label: project ? `project:${project.name}` : `global:${spaceId}`,
      },
      details: {
        scope,
        ...(project ? { projectId: project.id } : {}),
        mode,
        previousVersion: committed.versionRow.previousVersion,
        version: committed.version,
        ...(restoredFromVersion ? { restoredFromVersion } : {}),
        actorType: actor.actorType,
        actorAgentId: actor.actorAgentId,
        actorName: actor.actorName,
        sourceKind,
        sourceId,
        sourceMessageId,
        reason,
      },
    });
    app.liveEvents?.notifyAgentsChanged(spaceId);

    const snapshot: AgentRulesSnapshot = {
      spaceId,
      scope,
      projectId: project?.id ?? null,
      projectName: project?.name ?? null,
      rules: committed.rules,
      version: committed.version,
      hash: rulesHash(committed.rules),
      canEdit: true,
      updatedAt: committed.updatedAt.toISOString(),
    };
    return { snapshot, change: toVersionInfo(committed.versionRow) };
  }

  function update(caller: AgentCaller, spaceId: string, input: AgentRulesUpdateInput, opts: RuleWriteOptions = {}) {
    const now = opts.now ?? new Date();
    const project = input.scope === "project" ? loadProject(spaceId, input.projectId!) : null;
    const src = validateWriteAuthorization(
      caller,
      spaceId,
      input.scope,
      project,
      input,
      { kind: "update", mode: input.mode, content: input.content, match: input.match },
      opts,
    );
    return writeVersioned({
      caller,
      spaceId,
      scope: input.scope,
      project,
      expectedVersion: input.expectedVersion,
      computeNext: (current) => applyMode(current, input),
      mode: input.mode,
      reason: input.reason,
      ...src,
      req: opts.req,
      now,
    });
  }

  function restore(caller: AgentCaller, spaceId: string, input: AgentRulesRestoreInput, opts: RuleWriteOptions = {}) {
    const now = opts.now ?? new Date();
    const project = input.scope === "project" ? loadProject(spaceId, input.projectId!) : null;
    const src = validateWriteAuthorization(
      caller,
      spaceId,
      input.scope,
      project,
      input,
      { kind: "restore", targetVersion: input.targetVersion },
      opts,
    );
    const key = scopeKeyOf(input.scope, project?.id ?? null);

    // Resolve targetVersion: either a stored version row, or the baseline previousContent of the first recorded edit.
    const exact = db
      .select()
      .from(agentRuleVersions)
      .where(and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key), eq(agentRuleVersions.version, input.targetVersion)))
      .get();
    const baseline = exact
      ? null
      : db
          .select()
          .from(agentRuleVersions)
          .where(and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key), eq(agentRuleVersions.previousVersion, input.targetVersion)))
          .get();
    if (!exact && !baseline) {
      throw new HttpError(404, "rule_version_not_found", `Rules version ${input.targetVersion} was not found.`);
    }
    const targetContent = exact ? exact.content : baseline!.previousContent;

    return writeVersioned({
      caller,
      spaceId,
      scope: input.scope,
      project,
      expectedVersion: input.expectedVersion,
      computeNext: () => targetContent,
      mode: "restore",
      reason: input.reason || `Restored rules to version ${input.targetVersion}`,
      ...src,
      restoredFromVersion: input.targetVersion,
      req: opts.req,
      now,
    });
  }

  /** Records version history when rules are changed through legacy PUT /settings or PATCH /projects/:id endpoints. */
  function recordDirectChange(params: {
    spaceId: string;
    scope: AgentRuleScope;
    projectId: string | null;
    previousVersion: number;
    version: number;
    previousContent: string;
    content: string;
    actorUserId: string;
    actorAgentId?: string | null;
    actorName: string;
    sourceKind: AgentRuleSourceKind;
    reason?: string;
    now?: Date;
  }) {
    const key = scopeKeyOf(params.scope, params.projectId);
    db.insert(agentRuleVersions)
      .values({
        id: randomUUID(),
        spaceId: params.spaceId,
        scope: params.scope,
        scopeKey: key,
        projectId: params.projectId,
        version: params.version,
        previousVersion: params.previousVersion,
        previousContent: params.previousContent,
        content: params.content,
        mode: "replace",
        actorType: params.actorAgentId ? "agent" : "human",
        actorUserId: params.actorUserId,
        actorAgentId: params.actorAgentId ?? null,
        actorName: params.actorName,
        sourceKind: params.sourceKind,
        sourceId: null,
        sourceMessageId: null,
        reason: params.reason ?? "",
        restoredFromVersion: null,
        createdAt: params.now ?? new Date(),
      })
      .onConflictDoNothing()
      .run();
  }

  return {
    read,
    update,
    listHistory,
    restore,
    recordDirectChange,
  };
}

export type AgentRules = ReturnType<typeof createAgentRules>;
