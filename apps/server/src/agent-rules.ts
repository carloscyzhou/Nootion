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
import { agentChats, agentEvents, agentMessages, agentProjects, agentRuleVersions, agentTasks, spaceAgentSettings, users, workspaces } from "./db/schema.js";
import type { AgentCaller } from "./agents.js";
import { currentTokenScope } from "./api-tokens.js";
import { audit } from "./audit.js";
import { HttpError } from "./http.js";
import { getWorkspaceRole } from "./permissions.js";

const rulesHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);
const scopeKeyOf = (scope: AgentRuleScope, projectId: string | null, userId?: string) =>
  scope === "global" ? `user:${userId ?? "unknown"}` : `project:${projectId}`;

type RuleAuthOperation =
  | { kind: "update"; mode: AgentRuleEditMode; content: string; match?: string }
  | { kind: "restore"; targetVersion: number };

const RULE_NOUN_RE = /规则|规范|准则|\brules?\b/i;
const GLOBAL_SCOPE_RE = /全局规则|空间规则|全局(?:的)?(?:规范|准则)?|空间级|\bglobal\s+(?:standing\s+)?rules?\b|\bspace(?:-wide)?\s+(?:standing\s+)?rules?\b|\bworkspace\s+rules?\b/i;
const PROJECT_SCOPE_RE = /项目规则|本项目(?:的)?(?:规则|规范|准则)?|\bproject(?:-level)?\s+(?:standing\s+)?rules?\b/i;
const RESTORE_INTENT_RE = /回滚|恢复|回退|还原|撤销|退回|\brestore\b|\broll\s*back\b|\brollback\b|\brevert\b/i;
const APPEND_INTENT_RE = /写进|写到|记到|记进|加进|加到|放进|加入|添加|追加|新增|纳入|写入|补充|加上|加一条|增加|\badd\b|\bappend\b|\binclude\b|\badopt\b|\binsert\b|\bwrite\b|\bput\b/i;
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

const QUOTED_SPAN_RE =
  /“([^”\n]+)”|‘([^’\n]+)’|「([^」\n]+)」|『([^』\n]+)』|"([^"\n]+)"|`([^`\n]+)`|(?<![a-z0-9])'([^'\n]{2,})'(?![a-z0-9])/gi;
const TRAILING_POLITENESS_RE =
  /(?:[\s,，。!！]+(?:please|thanks|thank\s+you|thx|谢谢|感谢|麻烦了|辛苦了|好吗|吧))+\s*[.。!！]*$/i;
const PATCH_CONNECTOR_RE =
  /\s*(?:修改为|修改成|改为|改成|替换为|替换成|更新为|更新成|调整为|调整成|换成|改写为|改写成|变更为|变成|->|=>|→)\s*[:：]?\s*|\s+\b(?:to|with|into)\b\s*[:：]?\s*/gi;
const LINE_REF_SUFFIX_RE = /(?:\s+(?:line|rule|clause|item|entry)|(?:这一行|这行|那一行|那行|这一条|这条|那一条|那条|条款|规则))\s*$/i;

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
    .split(/(?<=[。！？；])|(?<=[!?;])(?=\s|$)|(?<=[A-Za-z0-9\u4e00-\u9fff])\.(?=\s+[A-Z\u4e00-\u9fff])|\s+[—–]\s+|\s+--\s+/)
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

function extractScopeRelevantText(text: string, targetScope: AgentRuleScope): string {
  const keptLines: string[] = [];
  let skipBulletBlock = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      skipBulletBlock = false;
      keptLines.push("");
      continue;
    }
    if (skipBulletBlock && /^(?:[-*+]|\d+\.)\s+/.test(trimmed)) continue;
    skipBulletBlock = false;

    const clauses = splitDirectiveClauses(trimmed);
    const keptClauses = clauses.filter((c) => !mentionsOtherScopeOnly(c, targetScope));
    if (!keptClauses.length) {
      if (/[:：]\s*$/.test(trimmed)) skipBulletBlock = true;
      continue;
    }
    keptLines.push(keptClauses.join(" "));
  }
  return keptLines.join("\n").trim();
}

function unwrapOuterQuotes(text: string): string {
  let s = text.trim();
  const pairs: [string, string][] = [
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
  ];
  for (let changed = true; changed; ) {
    changed = false;
    for (const [open, close] of pairs) {
      if (s.length >= 2 && s.startsWith(open) && s.endsWith(close) && !s.slice(1, -1).includes(close)) {
        s = s.slice(1, -1).trim();
        changed = true;
      }
    }
  }
  return s;
}

function normalizeRuleText(text: string): string {
  let s = text.trim().replace(/^(?:#+\s+|[-*+]\s+|\d+[.)]\s+)/, "");
  s = unwrapOuterQuotes(s);
  s = s.replace(/[.。]+$/, "");
  s = unwrapOuterQuotes(s);
  return s
    .replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, "$1 $2")
    .replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
}

function stripTrailingPoliteness(text: string): string {
  return text.trim().replace(TRAILING_POLITENESS_RE, "").trim();
}

function extractQuotedSpans(text: string): string[] {
  const spans: string[] = [];
  for (const m of text.matchAll(QUOTED_SPAN_RE)) {
    const inner = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? m[7];
    if (inner?.trim()) spans.push(inner.trim());
  }
  return spans;
}

function findQuotedRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const m of text.matchAll(QUOTED_SPAN_RE)) {
    if (m.index !== undefined) ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

function isInsideRanges(idx: number, ranges: [number, number][]): boolean {
  return ranges.some(([s, e]) => idx >= s && idx < e);
}

function extractExactTokens(normalized: string): string[] {
  if (!normalized) return [];
  return normalized.split(/\s+/).filter(Boolean);
}

function containsWholePhrase(haystack: string, needle: string): boolean {
  if (!needle) return false;
  return new RegExp(`(?:^|\\s)${escapeRe(needle)}(?=\\s|$)`).test(haystack);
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

function stripOldBoilerplate(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^(?:请|麻烦|帮我|确认)?\s*(?:把|将|对|在|从|由)?\s*/i, "");
  s = s.replace(
    /^(?:本)?(?:全局|空间|项目|[\w\u4e00-\u9fff-]{1,24})\s*(?:的)?(?:规则|规范|准则)\s*(?:中|里|内)?(?:的)?\s*/i,
    "",
  );
  s = s.replace(/^(?:规则|规范|准则)\s*(?:中|里|内)?(?:的)?\s*/i, "");
  s = s.replace(
    /^(?:please\s+)?(?:change|replace|update|modify|edit|rewrite|convert|from)\s+/i,
    "",
  );
  s = s.replace(
    /^(?:the\s+)?(?:(?:global|space|project|[\w-]{1,24})\s+)*(?:standing\s+)?rules?\s*(?:entry|line|clause)?\s*(?:of|for|in)?\s*/i,
    "",
  );
  s = s.replace(/\s+(?:in|of|for)\s+(?:the\s+)?(?:global|space|project|[\w-]{1,24})\s+(?:standing\s+)?rules?\s*$/i, "");
  return s.trim();
}

function stripNewBoilerplate(raw: string): string {
  let s = stripTrailingPoliteness(raw);
  s = s.replace(/\s+(?:in|for)\s+(?:the\s+)?(?:global|space|project|[\w-]{1,24})\s+(?:standing\s+)?rules?\s*[.。!！]*$/i, "");
  s = stripTrailingPoliteness(s);
  const quoted = extractQuotedSpans(s);
  if (quoted.length === 1) {
    const outside = stripTrailingPoliteness(s.replace(QUOTED_SPAN_RE, " ").replace(/[:：.。!！,\s]+/g, " "));
    if (!outside) return quoted[0];
  }
  return s.replace(/^[:：]\s*/, "").trim();
}

interface PatchBinding {
  oldLines: string[];
  newLines: string[];
  oldQuoted: boolean;
  oldLineRef: boolean;
}

function extractPatchBindings(scopedPayloadText: string): PatchBinding[] {
  const bindings: PatchBinding[] = [];
  const rawLines = scopedPayloadText.split(/\r?\n/);

  // 1. Multi-line block patch: header + old bullets + standalone connector line + new bullets
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!/^(?:修改为|修改成|改为|改成|替换为|替换成|更新为|更新成|调整为|调整成|换成|to|with|into|->|=>|→)\s*[:：]?\s*$/i.test(trimmed)) {
      continue;
    }
    const oldBlock: string[] = [];
    for (let j = i - 1; j >= 0; j--) {
      const l = rawLines[j].trim();
      if (!l || /[:：]\s*$/.test(l)) break;
      if (/^(?:[-*+]|\d+[.)])\s+(?!\[[ xX]\])/.test(l)) oldBlock.unshift(normalizeRuleText(l));
      else break;
    }
    const newBlock: string[] = [];
    for (let j = i + 1; j < rawLines.length; j++) {
      const l = rawLines[j].trim();
      if (!l) break;
      if (/^(?:[-*+]|\d+[.)])\s+(?!\[[ xX]\])/.test(l)) newBlock.push(normalizeRuleText(l));
      else break;
    }
    if (oldBlock.filter(Boolean).length && newBlock.filter(Boolean).length) {
      bindings.push({ oldLines: oldBlock.filter(Boolean), newLines: newBlock.filter(Boolean), oldQuoted: false, oldLineRef: false });
    }
  }

  // 2. Single-line / clause-level old -> new patch directives
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    const candidates = [line, ...splitDirectiveClauses(line)];
    for (const candidate of candidates) {
      let work = candidate;
      const colonIdx = work.search(/[:：]/);
      if (colonIdx >= 0) {
        const afterColon = work.slice(colonIdx + 1).trim();
        const afterRanges = findQuotedRanges(afterColon);
        const hasConnAfter = [...afterColon.matchAll(PATCH_CONNECTOR_RE)].some((m) => m.index !== undefined && !isInsideRanges(m.index, afterRanges));
        if (hasConnAfter) work = afterColon;
      }

      const ranges = findQuotedRanges(work);
      for (const m of work.matchAll(PATCH_CONNECTOR_RE)) {
        if (m.index === undefined || isInsideRanges(m.index, ranges)) continue;
        const rawOld = work.slice(0, m.index).trim();
        const rawNew = work.slice(m.index + m[0].length).trim();
        if (!rawOld || !rawNew) continue;

        const oldQuotedSpans = extractQuotedSpans(rawOld);
        let oldNorm = "";
        let oldQuoted = false;
        let oldLineRef = false;
        if (oldQuotedSpans.length === 1) {
          const cleanedOld = stripOldBoilerplate(rawOld).replace(LINE_REF_SUFFIX_RE, "").trim();
          const outsideOld = cleanedOld.replace(QUOTED_SPAN_RE, " ").replace(/[\s,，。.;；:：()（）]+/g, "");
          if (!outsideOld) {
            oldNorm = normalizeRuleText(oldQuotedSpans[0]);
            oldQuoted = true;
          } else {
            oldNorm = normalizeRuleText(cleanedOld);
          }
        } else {
          let cleanedOld = stripOldBoilerplate(rawOld);
          if (LINE_REF_SUFFIX_RE.test(cleanedOld)) {
            oldLineRef = true;
            cleanedOld = cleanedOld.replace(LINE_REF_SUFFIX_RE, "").trim();
          }
          oldNorm = normalizeRuleText(cleanedOld);
        }

        const newNorm = normalizeRuleText(stripNewBoilerplate(rawNew));
        if (oldNorm && newNorm) {
          bindings.push({ oldLines: [oldNorm], newLines: [newNorm], oldQuoted, oldLineRef });
        }
      }
    }
  }

  return bindings;
}

function linesEqualExact(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((line, idx) => line === b[idx]);
}

function matchesOldBinding(binding: PatchBinding, submittedOld: string[], submittedNew: string[]): boolean {
  if (linesEqualExact(binding.oldLines, submittedOld)) return true;
  if (
    binding.oldLineRef &&
    !binding.oldQuoted &&
    binding.oldLines.length === 1 &&
    submittedOld.length === 1 &&
    submittedNew.length === 1 &&
    binding.newLines.length === 1
  ) {
    const oldRef = binding.oldLines[0];
    const oldSub = submittedOld[0];
    const newSub = submittedNew[0];
    if (!containsWholePhrase(oldSub, oldRef)) return false;
    // Allow shorthand reference (e.g. "change Vitest line to use Vitest with ...") only when expanding that exact base line
    // and every token of the matched old line is already accounted for in the authorized old/new text.
    const allowedTokens = new Set([...extractExactTokens(oldRef), ...extractExactTokens(binding.newLines[0])]);
    const oldSubTokens = extractExactTokens(oldSub);
    if (!oldSubTokens.length || !oldSubTokens.every((tok) => allowedTokens.has(tok))) return false;
    if (!containsWholePhrase(newSub, oldSub)) return false;
    return true;
  }
  return false;
}

function isQuotedPayloadOnlyDirective(
  line: string,
  mode: "append" | "replace" | "delete",
  quotedCount: number,
  projectName?: string | null,
): boolean {
  let rest = line.replace(QUOTED_SPAN_RE, " ");
  if (projectName?.trim()) {
    const name = projectName.trim();
    if (/[\u4e00-\u9fff]/.test(name)) rest = rest.split(name).join(" ");
    else rest = rest.replace(new RegExp(`(?<![a-z0-9])${escapeRe(name)}(?![a-z0-9])`, "gi"), " ");
  }
  const enOp =
    mode === "append"
      ? "add|append|include|adopt|insert|write|put"
      : mode === "replace"
        ? "overwrite|rewrite|replace|set|clear|all|entire|whole|full"
        : "remove|delete|drop|strip|clear";
  const zhOp =
    mode === "append"
      ? "(?:写进|写到|记到|记进|加进|加到|放进|加入|添加|追加|新增|纳入|写入|补充|加上|增加)(?:到|至|进|入)?|加一条"
      : mode === "replace"
        ? "(?:全部|整体)?(?:替换|改为|改成|覆盖|重写|设为|清空)(?:为|成|全部|整个)?"
        : "(?:删除|移除|去掉|删掉|清除)(?:掉)?";

  rest = rest
    .replace(/\b(?:please|pls|kindly|thanks|thank\s+you|thx|confirm)\b/gi, " ")
    .replace(new RegExp(`\\b(?:${enOp})\\b`, "gi"), " ")
    .replace(/\b(?:global|space-wide|space|workspace|project-level|project|standing|rules?|entry|item|clause|line)\b/gi, " ")
    .replace(/\b(?:a|an|the|this|current|to|into|in|for|of|with|from|as|that)\b/gi, " ")
    .replace(/谢谢|感谢|麻烦了|辛苦了|麻烦|帮我|帮忙|请|确认|一下|好吗|吧/g, " ")
    .replace(new RegExp(zhOp, "g"), " ")
    .replace(
      /(?:全局|空间级|空间|本项目|当前项目|该项目|项目)(?:的)?(?:规则|规范|准则)(?:中|里|内)?(?:的)?|(?:规则|规范|准则)(?:中|里|内)?(?:的)?|全局|空间级|空间|本项目|当前项目|该项目|项目/g,
      " ",
    )
    .replace(/这一条|那一条|这条|那条|一条|这一行|那一行|这行|那行|条款/g, " ")
    .replace(/[把将从往向在]/g, " ");
  if (quotedCount > 1) {
    rest = rest.replace(/\band\b/gi, " ").replace(/以及|和|与/g, " ");
  }
  rest = rest.replace(/[\s,，。.;；:：、()（）]+/g, "").replace(/[!！]+$/, "");
  return rest.length === 0;
}

const WITHDRAWN_RE =
  /算了|免了|先别|先不|暂不|暂缓|(?:不要|别|不用|不必)(?:再)?(?:写|加|记|改|动)|取消|撤回|等我确认|待确认|\b(?:never\s+mind|cancel|hold\s+off|not\s+yet|not\s+now|wait)\b|\b(?:do\s+not|don'?t)\s+(?:add|write|put|append|include)\b/i;

/**
 * Whether the person states a rule in their own words and then just says to put it in the rules ("no paging! Put that in the global rules!").
 * Nothing but that directive may stand in its clause, so a question, a refusal or a rule given word for word never counts.
 */
function asksToWriteDownWhatWasSaid(authText: string, intentText: string, scope: AgentRuleScope, projectName?: string | null): boolean {
  const clauses = intentText.split(/\r?\n/).flatMap((line) => line.split(/(?<=[，。！？；!?;])|(?<=\.)(?=\s|$)/)).map((c) => c.trim()).filter(Boolean);
  const isDirective = (clause: string) => {
    if (!RULE_NOUN_RE.test(clause) || mentionsOtherScopeOnly(clause, scope)) return false;
    const named = !!projectName && clause.includes(projectName);
    if (!(scope === "global" ? GLOBAL_SCOPE_RE.test(clause) : PROJECT_SCOPE_RE.test(clause) || named)) return false;
    if (!APPEND_INTENT_RE.test(clause)) return false;
    const rest = clause.replace(/这个|这些|这点|以上|上面|它|都|也|要|给我|直接|去/g, " ");
    return isQuotedPayloadOnlyDirective(rest, "append", 0, projectName);
  };
  const others = clauses.filter((c) => !isDirective(c));
  if (others.length === clauses.length || others.some((c) => WITHDRAWN_RE.test(c))) return false;
  // The rule itself has to be in this message: said in it, or in the message it quotes.
  return others.some((c) => /[a-z\u4e00-\u9fff]{2}/i.test(c)) || /^\s*>\s*\S/m.test(authText);
}

function extractAuthorizedPayloads(
  scopedPayloadText: string,
  opRe: RegExp,
  mode: "append" | "replace" | "delete",
  projectName?: string | null,
): string[][] {
  const payloads: string[][] = [];
  const rawLines = scopedPayloadText.split(/\r?\n/);

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line || !opRe.test(line)) continue;

    // Case 1: Colon introduces payload (inline or following bullet block)
    const colonIdx = line.search(/[:：]/);
    if (colonIdx >= 0 && opRe.test(line.slice(0, colonIdx))) {
      const suffix = line.slice(colonIdx + 1).trim();
      if (!suffix) {
        const block: string[] = [];
        for (let j = i + 1; j < rawLines.length; j++) {
          const next = rawLines[j].trim();
          if (!next) break;
          if (/^[-*+]\s+\[[ xX]\]/.test(next)) break;
          if (/^(?:[-*+]|\d+[.)])\s+/.test(next)) {
            const norm = normalizeRuleText(next);
            if (norm) block.push(norm);
          } else {
            break;
          }
        }
        if (block.length) payloads.push(block);
      } else {
        const cleaned = normalizeRuleText(stripNewBoilerplate(suffix));
        if (cleaned) payloads.push([cleaned]);
        const firstClause = splitDirectiveClauses(suffix)[0];
        if (firstClause && firstClause !== suffix) {
          const rest = stripTrailingPoliteness(suffix.slice(firstClause.length));
          if (!rest) {
            const normClause = normalizeRuleText(stripNewBoilerplate(firstClause));
            if (normClause) payloads.push([normClause]);
          }
        }
      }
      continue;
    }

    // Case 2: Quoted payload(s) ONLY when nothing remains outside quotes after stripping op, scope, and politeness
    const quoted = extractQuotedSpans(line).map(normalizeRuleText).filter(Boolean);
    if (quoted.length > 0 && isQuotedPayloadOnlyDirective(line, mode, quoted.length, projectName)) {
      if (quoted.length === 1) payloads.push([quoted[0]]);
      else payloads.push(quoted);
    }

    // Case 3: Chinese "把/将 <payload> 加入/纳入/添加/追加到 全局/项目规则" (append only; nothing meaningful after scope)
    if (mode === "append") {
      // Only known scope names: a wildcard would swallow qualifiers such as "全局禁止规则" and invert the meaning.
      const named = projectName?.trim() ? `|${escapeRe(projectName.trim())}` : "";
      const zhBeforeVerb = new RegExp(
        `(?:把|将)\\s*(.+?)\\s*(?:写进|写到|记到|记进|加进|加到|放进|加入|添加|追加|纳入|写入|补充)(?:到|至)?\\s*(?:全局|空间级?|(?:本|当前|该)?项目${named})?\\s*的?(?:规则|规范|准则)(?:中|里|内)?(.*)$`,
        "i",
      ).exec(line);
      if (zhBeforeVerb?.[1] && !stripTrailingPoliteness(zhBeforeVerb[2] ?? "").replace(/[\s,，。.;；!！]+/g, "")) {
        const norm = normalizeRuleText(zhBeforeVerb[1]);
        if (norm) payloads.push([norm]);
      }
    }

    // Case 4: English "<op> <payload> to/into/from <scope> rules" (mode-scoped verbs; anchored to start & end)
    if (mode === "append" || mode === "delete") {
      const enBeforeScopeRe =
        mode === "append"
          ? /^(?:(?:please|pls|kindly)\s+)?(?:add|append|include|insert|write|put)\s+(.+)\s+\b(?:to|into)\s+(?:the\s+)?(?:(?:global|space(?:-wide)?|workspace|project(?:-level)?)\s+)?(?:standing\s+)?rules?\b(.*)$/i
          : /^(?:(?:please|pls|kindly)\s+)?(?:remove|delete|drop|strip)\s+(.+)\s+\bfrom\s+(?:the\s+)?(?:(?:global|space(?:-wide)?|workspace|project(?:-level)?)\s+)?(?:standing\s+)?rules?\b(.*)$/i;
      const enBeforeScope = enBeforeScopeRe.exec(line);
      if (enBeforeScope?.[1] && !stripTrailingPoliteness(enBeforeScope[2] ?? "").replace(/[\s,，。.;；!！]+/g, "")) {
        const norm = normalizeRuleText(stripNewBoilerplate(enBeforeScope[1]));
        if (norm) payloads.push([norm]);
      }
    }

    // Case 5: Payload after op + scope (e.g. "Add a global rule that agents must never use ..." / "Replace all global rules with ...")
    const afterScope =
      /(?:规则|规范|准则|\brules?\b)\s*(?:中|里|内)?\s*(?:(?:全部|整体)?(?:覆盖|重写|替换|改为|改成|设为)(?:为|成)?|追加|加入|添加|新增|纳入|写入|删除|移除|去掉|删掉|\bwith\b|\bto\b|\bthat\b|\bof\b)?\s*[:：]?\s*(.+)$/i.exec(
        line,
      );
    if (afterScope?.[1]) {
      const norm = normalizeRuleText(stripNewBoilerplate(afterScope[1]));
      if (norm) payloads.push([norm]);
    }
  }

  return payloads;
}

function verifyContentBinding(
  scopedPayloadText: string,
  scopedIntentText: string,
  op: Extract<RuleAuthOperation, { kind: "update" }>,
  projectName?: string | null,
) {
  if (op.mode === "replace" && !op.content.trim()) {
    if (!CLEAR_INTENT_RE.test(scopedIntentText)) {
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
      if (!DELETE_INTENT_RE.test(scopedIntentText)) {
        throw new HttpError(403, "authorization_operation_mismatch", "Removing a rule requires explicit remove/delete authorization from the human.");
      }
      const submittedTarget = matchLines.map(normalizeRuleText).filter(Boolean);
      const allowedTargets = extractAuthorizedPayloads(scopedPayloadText, DELETE_INTENT_RE, "delete", projectName);
      if (!submittedTarget.length || !allowedTargets.some((p) => linesEqualExact(p, submittedTarget))) {
        throw new HttpError(403, "authorization_target_mismatch", "Human authorization must explicitly and exactly specify the rule text being removed.");
      }
      return;
    }

    if (matchText.trim() === op.content.trim()) {
      throw new HttpError(403, "authorization_content_mismatch", "Patch makes no changes to the matched rule text.");
    }
    const { removed: changedMatchLines, added: changedContentLines } = diffRuleLines(matchText, op.content);
    if (!changedContentLines.length && changedMatchLines.length) {
      if (!DELETE_INTENT_RE.test(scopedIntentText)) {
        throw new HttpError(403, "authorization_operation_mismatch", "Removing a rule line via patch requires explicit remove/delete authorization from the human.");
      }
      const submittedTarget = changedMatchLines.map(normalizeRuleText).filter(Boolean);
      const allowedTargets = extractAuthorizedPayloads(scopedPayloadText, DELETE_INTENT_RE, "delete", projectName);
      if (!submittedTarget.length || !allowedTargets.some((p) => linesEqualExact(p, submittedTarget))) {
        throw new HttpError(403, "authorization_target_mismatch", "Human authorization must explicitly and exactly specify the rule text being removed.");
      }
      return;
    }

    const submittedOld = (changedMatchLines.length ? changedMatchLines : matchLines).map(normalizeRuleText).filter(Boolean);
    const submittedNew = changedContentLines.map(normalizeRuleText).filter(Boolean);
    if (!submittedOld.length || !submittedNew.length) {
      throw new HttpError(403, "authorization_content_mismatch", "Patch authorization requires both authorized old text and new text.");
    }

    const bindings = extractPatchBindings(scopedPayloadText);
    const oldMatched = bindings.filter((b) => matchesOldBinding(b, submittedOld, submittedNew));
    if (!oldMatched.length) {
      throw new HttpError(
        403,
        "authorization_target_mismatch",
        "Human authorization does not match the existing rule text being modified.",
      );
    }
    if (!oldMatched.some((b) => linesEqualExact(b.newLines, submittedNew))) {
      throw new HttpError(
        403,
        "authorization_content_mismatch",
        "New rule text does not exactly match the values and wording authorized by the human.",
      );
    }
    return;
  }

  const submittedLines = op.content.split(/\r?\n/).map(normalizeRuleText).filter(Boolean);
  const opRe = op.mode === "append" ? APPEND_INTENT_RE : REPLACE_INTENT_RE;
  const allowedPayloads = extractAuthorizedPayloads(scopedPayloadText, opRe, op.mode, projectName);
  if (!submittedLines.length || !allowedPayloads.some((p) => linesEqualExact(p, submittedLines))) {
    throw new HttpError(
      403,
      "authorization_content_mismatch",
      "Rule content does not exactly match what the human explicitly authorized.",
    );
  }
}

const EXPLICIT_VER_SRC = String.raw`(?:version\s*#?\s*|v\s*|版本\s*#?\s*v?|第\s*|#)(\d+)(?:\s*版)?|(\d+)\s*版`;
const BARE_VER_SRC = String.raw`(\d+)(?!\s*(?:days?|hours?|minutes?|mins?|secs?|seconds?|weeks?|months?|lines?|commits?|prs?|items?|rules?|天|小时|分钟|秒|周|月|行|条|个|次))`;
const PAIR_TGT_VER_SRC = String.raw`(?:version\s*#?\s*|v\s*|版本\s*#?\s*v?|第\s*|#)?${BARE_VER_SRC}(?:\s*版)?`;

function parseCapturedVersion(m: RegExpMatchArray, ...groupIndices: number[]): number | null {
  for (const idx of groupIndices) {
    const raw = m[idx];
    if (raw) {
      const n = Number.parseInt(raw, 10);
      if (Number.isInteger(n) && n >= 0) return n;
    }
  }
  return null;
}

function collectAlternativeTargets(tail: string, targets: Set<number>) {
  let rest = tail;
  const altRe = new RegExp(`^\\s*(?:或|或者|还是|和|与|\\/|\\bor\\b|\\band\\b)\\s*${PAIR_TGT_VER_SRC}`, "i");
  while (true) {
    const alt = altRe.exec(rest);
    if (!alt) break;
    const v = parseCapturedVersion(alt, 1);
    if (v !== null) targets.add(v);
    rest = rest.slice(alt[0].length);
  }
}

function verifyRestoreTargetBinding(scopedIntentText: string, requestedTarget: number) {
  const sourceVersions = new Set<number>();
  const targetVersions = new Set<number>();

  // 1. Directional "from <src> ... to <tgt>" (English & Chinese) and arrow "<src> -> <tgt>"
  const zhFromToRe = new RegExp(
    `(?:从|由)\\s*(?:${EXPLICIT_VER_SRC})\\s*(?:回滚|恢复|回退|还原|退回|切回|重置|回)?\\s*(?:到|至|为|成|->|=>|→)\\s*${PAIR_TGT_VER_SRC}`,
    "gi",
  );
  for (const m of scopedIntentText.matchAll(zhFromToRe)) {
    const src = parseCapturedVersion(m, 1, 2);
    const tgt = parseCapturedVersion(m, 3);
    if (src !== null) sourceVersions.add(src);
    if (tgt !== null) {
      targetVersions.add(tgt);
      if (m.index !== undefined) collectAlternativeTargets(scopedIntentText.slice(m.index + m[0].length), targetVersions);
    }
  }

  const zhVerFromToRe = new RegExp(
    `版本\\s*(?:从|由)\\s*${BARE_VER_SRC}\\s*(?:回滚|恢复|回退|还原|退回|切回|重置|回)?\\s*(?:到|至|为|成|->|=>|→)\\s*${PAIR_TGT_VER_SRC}`,
    "gi",
  );
  for (const m of scopedIntentText.matchAll(zhVerFromToRe)) {
    const src = parseCapturedVersion(m, 1);
    const tgt = parseCapturedVersion(m, 2);
    if (src !== null) sourceVersions.add(src);
    if (tgt !== null) {
      targetVersions.add(tgt);
      if (m.index !== undefined) collectAlternativeTargets(scopedIntentText.slice(m.index + m[0].length), targetVersions);
    }
  }

  const enFromToRe = new RegExp(
    `\\b(?:from|revert|roll\\s*back|rollback|restore)\\s+(?:${EXPLICIT_VER_SRC})\\s+(?:back\\s+)?(?:to|->|=>|→)\\s+${PAIR_TGT_VER_SRC}\\b`,
    "gi",
  );
  for (const m of scopedIntentText.matchAll(enFromToRe)) {
    const src = parseCapturedVersion(m, 1, 2);
    const tgt = parseCapturedVersion(m, 3);
    if (src !== null) sourceVersions.add(src);
    if (tgt !== null) {
      targetVersions.add(tgt);
      if (m.index !== undefined) collectAlternativeTargets(scopedIntentText.slice(m.index + m[0].length), targetVersions);
    }
  }

  const arrowRe = new RegExp(`(?:${EXPLICIT_VER_SRC})\\s*(?:->|=>|→)\\s*${PAIR_TGT_VER_SRC}`, "gi");
  for (const m of scopedIntentText.matchAll(arrowRe)) {
    const src = parseCapturedVersion(m, 1, 2);
    const tgt = parseCapturedVersion(m, 3);
    if (src !== null) sourceVersions.add(src);
    if (tgt !== null) {
      targetVersions.add(tgt);
      if (m.index !== undefined) collectAlternativeTargets(scopedIntentText.slice(m.index + m[0].length), targetVersions);
    }
  }

  // 2. Standalone source markers (e.g. "to v1 from v3", "从版本 3 回滚，恢复到版本 1")
  const standaloneSourceRe = new RegExp(`(?:\\bfrom\\s+|(?:从|由)\\s*)(?:${EXPLICIT_VER_SRC})`, "gi");
  for (const m of scopedIntentText.matchAll(standaloneSourceRe)) {
    const src = parseCapturedVersion(m, 1, 2);
    if (src !== null) sourceVersions.add(src);
  }

  // 3. Explicit target markers ("回滚到版本 X", "roll back ... to vX", "target version: X")
  const zhTargetRe = new RegExp(
    `(?:回滚|恢复|回退|还原|退回|切回|重置|回)[^，。,.;；\\n从由]{0,30}?(?:到|至|为|成)\\s*(?:${EXPLICIT_VER_SRC})`,
    "gi",
  );
  for (const m of scopedIntentText.matchAll(zhTargetRe)) {
    const tgt = parseCapturedVersion(m, 1, 2);
    if (tgt !== null) {
      targetVersions.add(tgt);
      if (m.index !== undefined) collectAlternativeTargets(scopedIntentText.slice(m.index + m[0].length), targetVersions);
    }
  }

  const enTargetRe = new RegExp(
    `\\b(?:roll\\s*back|rollback|restore|revert|reset|go\\s+back|switch\\s+back)\\b[^.,;!\\n]{0,60}?\\b(?:back\\s+)?to\\s+(?:${EXPLICIT_VER_SRC})\\b`,
    "gi",
  );
  for (const m of scopedIntentText.matchAll(enTargetRe)) {
    const tgt = parseCapturedVersion(m, 1, 2);
    if (tgt !== null) {
      targetVersions.add(tgt);
      if (m.index !== undefined) collectAlternativeTargets(scopedIntentText.slice(m.index + m[0].length), targetVersions);
    }
  }

  const labelTargetRe = new RegExp(`(?:目标版本|恢复版本|回滚版本|\\btarget\\s+version)\\s*(?:[:：=为是]|\\s)\\s*${PAIR_TGT_VER_SRC}`, "gi");
  for (const m of scopedIntentText.matchAll(labelTargetRe)) {
    const tgt = parseCapturedVersion(m, 1);
    if (tgt !== null) {
      targetVersions.add(tgt);
      if (m.index !== undefined) collectAlternativeTargets(scopedIntentText.slice(m.index + m[0].length), targetVersions);
    }
  }

  // 4. Bare "restore version X" / "恢复...版本 X" (never "revert"/"撤销") allowed ONLY when a single version is mentioned overall
  if (targetVersions.size === 0 && sourceVersions.size === 0) {
    const allMentioned = new Set<number>();
    const allVerRe = new RegExp(EXPLICIT_VER_SRC, "gi");
    for (const m of scopedIntentText.matchAll(allVerRe)) {
      const v = parseCapturedVersion(m, 1, 2);
      if (v !== null) allMentioned.add(v);
    }
    const bareRestoreRe = new RegExp(`(?:\\brestore\\b|恢复|还原)[^，。,.;；\\n]{0,24}?(?:${EXPLICIT_VER_SRC})`, "gi");
    if (allMentioned.size === 1 && bareRestoreRe.test(scopedIntentText)) {
      const [only] = [...allMentioned];
      targetVersions.add(only);
    }
  }

  if (targetVersions.size === 0) {
    throw new HttpError(
      403,
      "authorization_target_mismatch",
      `Human authorization does not explicitly specify a target version to restore (e.g. "roll back to v${requestedTarget}"); ask the human to confirm.`,
    );
  }
  if (targetVersions.size > 1) {
    throw new HttpError(
      403,
      "authorization_target_mismatch",
      "Human authorization mentions multiple candidate target versions; ask the human to confirm a single target version.",
    );
  }

  const [resolvedTarget] = [...targetVersions];
  if (sourceVersions.has(resolvedTarget)) {
    throw new HttpError(
      403,
      "authorization_target_mismatch",
      `Target version ${resolvedTarget} conflicts with the source version in the human authorization; ask the human to confirm.`,
    );
  }
  if (resolvedTarget !== requestedTarget) {
    throw new HttpError(
      403,
      "authorization_target_mismatch",
      `Human authorization specifies target version ${resolvedTarget}, not version ${requestedTarget}.`,
    );
  }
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

  /** Personal workspace used as the stable home of this person's global-rule history. */
  function historySpaceId(userId: string, fallback: string) {
    return db.select({ id: workspaces.id }).from(workspaces)
      .where(and(eq(workspaces.createdBy, userId), eq(workspaces.kind, "personal")))
      .get()?.id ?? fallback;
  }

  /** This person's global rules. Copies a space's old rules once when the person has none yet. */
  function ensureUserRules(userId: string, spaceId: string, now = new Date()) {
    const row = db.select().from(users).where(eq(users.id, userId)).get();
    if (!row) throw new HttpError(404, "user_not_found", "User not found.");
    // A time without a text: the person emptied them, so the old ones stay away.
    if (row.agentRules || row.agentRulesUpdatedAt) return row;
    const owned = db.select({ createdBy: workspaces.createdBy }).from(workspaces).where(eq(workspaces.id, spaceId)).get();
    if (owned?.createdBy !== userId) return row;
    const space = ensureSpaceSettings(spaceId, now);
    if (!space.rules) return row;
    db.update(users).set({
      agentRules: space.rules,
      agentRulesVersion: space.rulesVersion,
      agentRulesUpdatedAt: now,
    }).where(eq(users.id, userId)).run();
    return { ...row, agentRules: space.rules, agentRulesVersion: space.rulesVersion, agentRulesUpdatedAt: now };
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

    // Adding loses nothing and is kept in the history, so the agent may word it. Changing or removing rules stays bound to the exact words.
    if (operation.kind === "update" && operation.mode === "append" && operation.content.trim() && asksToWriteDownWhatWasSaid(authText, intentText, scope, project?.name)) return;

    assertExplicitAffirmativeDirective(intentText, scope, operation);

    const scopedPayloadText = extractScopeRelevantText(payloadText, scope);
    const scopedIntentText = extractScopeRelevantText(intentText, scope);

    if (operation.kind === "restore") {
      verifyRestoreTargetBinding(scopedIntentText, operation.targetVersion);
      return;
    }

    verifyContentBinding(scopedPayloadText, scopedIntentText, operation, project?.name ?? null);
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

    const key = scopeKeyOf(scope, project?.id ?? null, caller.userId);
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
    assertSourceNotConsumed(scope === "global" ? historySpaceId(caller.userId, spaceId) : spaceId, key, sourceKind, sourceId, sourceMessageId);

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
    const key = scopeKeyOf(query.scope, project?.id ?? null, caller.userId);
    const history = query.includeHistory
      ? db
          .select()
          .from(agentRuleVersions)
          .where(query.scope === "global" ? eq(agentRuleVersions.scopeKey, key) : and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key)))
          .orderBy(desc(agentRuleVersions.version))
          .limit(query.historyLimit)
          .all()
          .map(toVersionInfo)
      : undefined;

    if (query.scope === "global") {
      const row = ensureUserRules(caller.userId, spaceId);
      return {
        spaceId,
        scope: "global",
        projectId: null,
        projectName: null,
        rules: row.agentRules,
        version: row.agentRulesVersion,
        hash: rulesHash(row.agentRules),
        canEdit: perm.allowed,
        updatedAt: (row.agentRulesUpdatedAt ?? new Date()).toISOString(),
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
    const project = query.scope === "project" ? loadProject(spaceId, query.projectId!) : null;
    const key = scopeKeyOf(query.scope, project?.id ?? null, caller.userId);
    const all = db
      .select()
      .from(agentRuleVersions)
      .where(query.scope === "global" ? eq(agentRuleVersions.scopeKey, key) : and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key)))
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
    const key = scopeKeyOf(scope, project?.id ?? null, caller.userId);
    const versionSpaceId = scope === "global" ? historySpaceId(caller.userId, spaceId) : spaceId;

    const committed = db.transaction(() => {
      assertSourceNotConsumed(versionSpaceId, key, sourceKind, sourceId, sourceMessageId);
      if (scope === "global") {
        const current = ensureUserRules(caller.userId, spaceId, now);
        if (expectedVersion !== undefined && current.agentRulesVersion !== expectedVersion) {
          throw new HttpError(409, "version_conflict", `Global rules version conflict: expected ${expectedVersion}, current is ${current.agentRulesVersion}. Re-read before editing.`);
        }
        const nextContent = computeNext(current.agentRules);
        const nextVersion = current.agentRulesVersion + 1;
        const updated = db
          .update(users)
          .set({ agentRules: nextContent, agentRulesVersion: nextVersion, agentRulesUpdatedAt: now })
          .where(and(eq(users.id, caller.userId), eq(users.agentRulesVersion, current.agentRulesVersion)))
          .returning()
          .get();
        if (!updated) throw new HttpError(409, "version_conflict", "Global rules were updated concurrently; re-read and retry.");

        const versionRow = db
          .insert(agentRuleVersions)
          .values({
            id: randomUUID(),
            spaceId: versionSpaceId,
            scope: "global",
            scopeKey: key,
            projectId: null,
            version: nextVersion,
            previousVersion: current.agentRulesVersion,
            previousContent: current.agentRules,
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
        return { rules: updated.agentRules, version: updated.agentRulesVersion, updatedAt: updated.agentRulesUpdatedAt ?? now, versionRow };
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
    const key = scopeKeyOf(input.scope, project?.id ?? null, caller.userId);
    const versionSpaceId = input.scope === "global" ? historySpaceId(caller.userId, spaceId) : spaceId;

    // Resolve targetVersion: either a stored version row, or the baseline previousContent of the first recorded edit.
    const exact = db
      .select()
      .from(agentRuleVersions)
      .where(and(
        input.scope === "global" ? eq(agentRuleVersions.scopeKey, key) : and(eq(agentRuleVersions.spaceId, versionSpaceId), eq(agentRuleVersions.scopeKey, key)),
        eq(agentRuleVersions.version, input.targetVersion),
      ))
      .get();
    const baseline = exact
      ? null
      : db
          .select()
          .from(agentRuleVersions)
          .where(and(
            input.scope === "global" ? eq(agentRuleVersions.scopeKey, key) : and(eq(agentRuleVersions.spaceId, versionSpaceId), eq(agentRuleVersions.scopeKey, key)),
            eq(agentRuleVersions.previousVersion, input.targetVersion),
          ))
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
    const key = scopeKeyOf(params.scope, params.projectId, params.actorUserId);
    db.insert(agentRuleVersions)
      .values({
        id: randomUUID(),
        spaceId: params.scope === "global" ? historySpaceId(params.actorUserId, params.spaceId) : params.spaceId,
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
