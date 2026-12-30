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
  const draft = useDraft(rules, (text) =>
    spaces.filter((s) => s.canEdit).map((s) => ({ spaceId: s.spaceId, path: "/settings", method: "PUT", body: { rules: text } })),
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
      <div className="flex min-h-0 flex-1 flex-col gap-5 px-5 pt-8 pb-5 md:px-9 md:pt-9">
        <div className="flex flex-wrap items-center justify-between gap-3 pr-10">
          <h2 className="text-[28px] leading-tight font-semibold tracking-tight">{t("agents.rules.title")}</h2>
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
