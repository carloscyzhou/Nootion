import { useState, type ReactNode } from "react";
import { AGENT_MAX_BODY_CHARS, t, type AgentInfo } from "@nootion/shared";
import { Button, ErrorText } from "../components/ui";
import { common, useAgentChanges, type AgentChange, type AgentInSpaces, type AgentSpace } from "./data";
import { areaClass } from "./parts";
import { PaneBody, PaneFoot, Section } from "./Split";

/** Whether an agent has rules of its own. */
export const hasOwn = (agent: AgentInfo) => !!agent.overrides.rules;

/** The rules of all agents, or those of one alone; `children` come first. */
export function RulesForm({ spaces, agent, children }: { spaces: AgentSpace[]; agent: AgentInSpaces | null; children?: ReactNode }) {
  const save = useAgentChanges();
  const [changed, setChanged] = useState<string | null>(null);
  const mine = agent ? spaces.filter((s) => agent.members.some((m) => m.spaceId === s.spaceId)) : spaces;
  const canEdit = mine.some((s) => s.canEdit);
  const rules = common(agent ? agent.members.map((m) => m.overrides.rules ?? "") : mine.map((s) => s.settings.rules));
  const submit = (next: string) => {
    const changes: AgentChange[] = agent
      ? agent.members
          .filter((m) => mine.some((s) => s.canEdit && s.spaceId === m.spaceId))
          .map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body: { overrides: { rules: next.trim() || null } } }))
      : mine.filter((s) => s.canEdit).map((s) => ({ spaceId: s.spaceId, path: "/settings", method: "PUT", body: { rules: next } }));
    save.mutate(changes, { onSuccess: () => setChanged(null) });
  };
  return (
    <form
      className="flex min-w-0 flex-1 flex-col md:min-h-0"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed !== null) submit(changed);
      }}
    >
      <PaneBody>
        {children}
        <Section title={agent ? t("agents.rules.ownLabel", { name: agent.agent.name }) : t("agents.rules.label")}>
          <textarea
            rows={agent ? 5 : 14}
            value={changed ?? rules ?? ""}
            disabled={!canEdit}
            maxLength={AGENT_MAX_BODY_CHARS}
            onChange={(e) => {
              setChanged(e.target.value);
              save.reset();
            }}
            placeholder={rules === undefined ? t("agents.rules.differs") : t("agents.rules.placeholder")}
            aria-label={t("agents.rules.label")}
            className={`${areaClass} ${agent ? "" : "min-h-[46vh]"}`}
            data-rules-text
          />
        </Section>
        <ErrorText error={save.error} />
      </PaneBody>
      {canEdit && (
        <PaneFoot>
          <span className="flex-1" />
          {save.isSuccess && (
            <span className="mr-2 text-sm text-emerald-700 dark:text-emerald-300" role="status">
              {t("agents.rules.saved")}
            </span>
          )}
          <Button type="submit" disabled={save.isPending || changed === null}>
            {t("common.save")}
          </Button>
        </PaneFoot>
      )}
    </form>
  );
}
