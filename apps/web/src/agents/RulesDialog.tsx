import { useState } from "react";
import { AGENT_MAX_BODY_CHARS, t } from "@nootion/shared";
import { ErrorText, Modal } from "../components/ui";
import { common, useAgentBoard, useAgentChanges, type AgentChange } from "./data";
import { areaClass, Button } from "./parts";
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

/** Single global ruleset shared across all spaces (project-specific rules live in each project's settings). */
export function RulesDialog({ onClose }: { onClose: () => void }) {
  const board = useAgentBoard();
  return (
    <Modal title={t("agents.rules.title")} onClose={onClose} flush="form">
      <Pane onClose={onClose}>
        <RulesForm spaces={board} />
      </Pane>
    </Modal>
  );
}

function RulesForm({ spaces }: { spaces: ReturnType<typeof useAgentBoard> }) {
  const canEdit = spaces.some((s) => s.canEditRules);
  const rules = common(spaces.map((s) => s.settings.rules)) ?? spaces.find((s) => s.settings.rules.trim())?.settings.rules ?? "";
  const draft = useDraft(rules, (text) =>
    spaces.filter((s) => s.canEditRules).map((s) => ({ spaceId: s.spaceId, path: "/settings", method: "PUT", body: { rules: text } })),
  );
  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        draft.submit();
      }}
      data-agent-rules
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4 px-4 pt-6 pb-4 md:gap-5 md:px-9 md:pt-9 md:pb-5">
        <div className="flex flex-wrap items-center justify-between gap-3 pr-10">
          <h2 className="text-xl leading-tight font-semibold tracking-tight md:text-[28px]">{t("agents.rules.title")}</h2>
        </div>
        <textarea
          data-focus-first
          value={draft.text}
          disabled={!canEdit}
          maxLength={AGENT_MAX_BODY_CHARS}
          onChange={(e) => draft.set(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && draft.submit()}
          placeholder={t("agents.rules.placeholder")}
          aria-label={t("agents.rules.label")}
          className={`${areaClass} min-h-40 flex-1 text-[15px] leading-relaxed md:min-h-72`}
          data-rules-text
        />
        <ErrorText error={draft.error} />
      </div>
      <PaneFoot>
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
