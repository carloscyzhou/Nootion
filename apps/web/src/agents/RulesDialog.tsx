import { useState } from "react";
import { AGENT_MAX_BODY_CHARS, t } from "@nootion/shared";
import { ErrorText, Modal } from "../components/ui";
import { common, useAgentBoard, useAgentChanges, type AgentChange } from "./data";
import { areaClass, Button, Picker } from "./parts";
import { Pane, PaneFoot } from "./Split";

/** A text kept by hand: the button that saves it is there once it was changed. */
export function useDraft(value: string | undefined, changesOf: (text: string) => AgentChange[]) {
  const save = useAgentChanges();
  const [changed, setChanged] = useState<string | null>(null);
  return {
    text: changed ?? value ?? "",
    dirty: changed !== null && changed !== (value ?? ""),
    pending: save.isPending,
    saved: save.isSuccess && changed === null,
    error: save.error,
    set: (text: string) => {
      setChanged(text);
      save.reset();
    },
    submit: () => changed !== null && save.mutate(changesOf(changed), { onSuccess: () => setChanged(null) }),
  };
}

/** The rules every agent follows, in one space or all of them. */
export function RulesDialog({ onClose }: { onClose: () => void }) {
  const board = useAgentBoard();
  const [spaceId, setSpaceId] = useState("");
  const spaces = spaceId ? board.filter((s) => s.spaceId === spaceId) : board;
  return (
    <Modal title={t("agents.rules.title")} onClose={onClose} flush="form">
      <Pane onClose={onClose}>
        <RulesForm key={spaceId} spaces={spaces}>
          {board.length > 1 && (
            <Picker
              pill
              label={t("agents.space")}
              options={[{ value: "", label: t("tokens.allSpaces") }, ...board.map((s) => ({ value: s.spaceId, label: s.name }))]}
              value={spaceId}
              onChange={([id]) => setSpaceId(id!)}
            />
          )}
        </RulesForm>
      </Pane>
    </Modal>
  );
}

function RulesForm({ spaces, children }: { spaces: ReturnType<typeof useAgentBoard>; children: React.ReactNode }) {
  const canEdit = spaces.some((s) => s.canEdit);
  const rules = common(spaces.map((s) => s.settings.rules));
  const budget = common(spaces.map((s) => s.settings.taskTokenBudget));
  const saveBudget = useAgentChanges();
  const draft = useDraft(rules, (text) =>
    spaces.filter((s) => s.canEdit).map((s) => ({ spaceId: s.spaceId, path: "/settings", method: "PUT", body: { rules: text } })),
  );
  const setBudget = (taskTokenBudget: number | null) =>
    saveBudget.mutate(
      spaces.filter((s) => s.canEdit).map((s) => ({ spaceId: s.spaceId, path: "/settings", method: "PUT", body: { taskTokenBudget } })),
    );
  const budgetVal = budget === undefined ? "" : budget === null ? "none" : String(budget);
  const presetBudgets = [50_000, 150_000, 300_000, 500_000, 1_000_000];
  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        draft.submit();
      }}
      data-agent-rules
    >
      <div className="flex min-h-0 flex-1 flex-col gap-5 px-5 pt-8 pb-5 md:px-9 md:pt-9">
        <div className="flex flex-wrap items-center justify-between gap-3 pr-10">
          <h2 className="text-[28px] leading-tight font-semibold tracking-tight">{t("agents.rules.title")}</h2>
          <div className="flex h-9 items-center gap-2 text-sm" data-rules-task-budget>
            <span className="text-xs text-dim">{t("agents.rules.taskBudget")}</span>
            <Picker
              pill
              arrow
              disabled={!canEdit || saveBudget.isPending}
              label={t("agents.rules.taskBudget")}
              options={[
                ...(budget === undefined ? [{ value: "", label: t("agents.rules.differs") }] : []),
                { value: "none", label: t("agents.task.budget.none") },
                ...presetBudgets.map((n) => ({ value: String(n), label: n >= 1_000_000 ? `${n / 1_000_000}M` : `${n / 1_000}K` })),
                ...(typeof budget === "number" && !presetBudgets.includes(budget) ? [{ value: String(budget), label: budget.toLocaleString("en") }] : []),
              ]}
              value={budgetVal}
              onChange={([v]) => {
                if (!v) return;
                setBudget(v === "none" ? null : Number(v));
              }}
              onCustom={(raw) => {
                const m = raw.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
                if (!m) return;
                const mult = m[2] === "m" ? 1_000_000 : m[2] === "k" ? 1_000 : 1;
                const n = Math.round(Number(m[1]) * mult);
                if (n >= 1000) setBudget(Math.min(1_000_000_000, n));
              }}
            />
          </div>
        </div>
        <textarea
          data-focus-first
          value={draft.text}
          disabled={!canEdit}
          maxLength={AGENT_MAX_BODY_CHARS}
          onChange={(e) => draft.set(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && draft.submit()}
          placeholder={rules === undefined ? t("agents.rules.differs") : t("agents.rules.placeholder")}
          aria-label={t("agents.rules.label")}
          className={`${areaClass} min-h-72 flex-1 text-[15px] leading-relaxed`}
          data-rules-text
        />
        <ErrorText error={draft.error} />
      </div>
      <PaneFoot>
        {children}
        <span className="text-[12px] text-dim tabular-nums">
          {draft.text.length.toLocaleString()} / {AGENT_MAX_BODY_CHARS.toLocaleString()}
        </span>
        <span className="flex-1" />
        {draft.saved && (
          <span className="mr-2 text-[15px] text-good" role="status">
            {t("agents.rules.saved")}
          </span>
        )}
        {canEdit && (
          <Button type="submit" disabled={draft.pending || !draft.dirty}>
            {t("common.save")}
          </Button>
        )}
      </PaneFoot>
    </form>
  );
}
