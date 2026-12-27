import { useRef, useState } from "react";
import { AGENT_MAX_BODY_CHARS, t } from "@nootion/shared";
import { Button, CancelButton, ErrorText, Field, Modal } from "../components/ui";
import { useAgentAction, useAgentSpace } from "./data";
import { inputClass, Switch } from "./parts";
import { Labelled } from "./TaskView";

/** The limits a space sets, with what the server accepts. Money is kept in cents and shown in dollars. */
const LIMITS = [
  ["maxConcurrentTasksPerAgent", "agents.settings.maxConcurrent", 1, 20, 1],
  ["maxTaskMessages", "agents.settings.maxTaskMessages", 5, 1000, 1],
  ["maxThreadRounds", "agents.settings.maxRounds", 2, 100, 1],
  ["rateLimitPerMinute", "agents.settings.rateLimit", 5, 1000, 1],
  ["defaultDailyTokenBudget", "agents.settings.dailyTokens", 1000, 1_000_000_000, 1],
  ["defaultDailyCostCentsBudget", "agents.settings.dailyCost", 0.1, 100_000, 100],
  ["defaultTaskTokenBudget", "agents.settings.taskTokens", 1000, 1_000_000_000, 1],
  ["heartbeatTimeoutSec", "agents.settings.heartbeatTimeout", 15, 3600, 1],
  ["questionTimeoutSec", "agents.settings.questionTimeout", 30, 86_400, 1],
] as const;

export function RulesDialog({ onClose }: { onClose: () => void }) {
  const { spaceId, settings, canEdit } = useAgentSpace();
  const save = useAgentAction(spaceId);
  const close = useRef<(() => void) | null>(null);
  const [rules, setRules] = useState(settings.rules);
  const [subtasks, setSubtasks] = useState(settings.allowWorkerSubtasks);
  const [limits, setLimits] = useState(() => Object.fromEntries(LIMITS.map(([key, , , , unit]) => [key, String(settings[key] / unit)])));
  return (
    <Modal title={t("agents.rules.title")} onClose={onClose} wide contained closeRef={close}>
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          const numbers = Object.fromEntries(LIMITS.map(([key, , , , unit]) => [key, Math.round(Number(limits[key]) * unit)]));
          save.mutate({ path: "/settings", method: "PUT", body: { rules, allowWorkerSubtasks: subtasks, ...numbers } }, { onSuccess: () => close.current?.() });
        }}
        data-agent-rules
      >
        <Labelled label={t("agents.rules.label")}>
          <textarea
            rows={9}
            value={rules}
            disabled={!canEdit}
            maxLength={AGENT_MAX_BODY_CHARS}
            onChange={(e) => setRules(e.target.value)}
            placeholder={t("agents.rules.placeholder")}
            aria-label={t("agents.rules.label")}
            className={inputClass}
          />
        </Labelled>
        <fieldset disabled={!canEdit}>
          <legend className="mb-2 text-sm font-semibold">{t("agents.settings.limits")}</legend>
          <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
            {LIMITS.map(([key, label, min, max, unit]) => (
              <Field
                key={key}
                type="number"
                required
                label={t(label)}
                min={min}
                max={max}
                step={unit === 1 ? 1 : 0.01}
                value={limits[key]}
                onChange={(e) => setLimits((l) => ({ ...l, [key]: e.target.value }))}
              />
            ))}
          </div>
          <div className="mt-3">
            <Switch label={t("agents.settings.allowSubtasks")} checked={subtasks} onChange={setSubtasks} disabled={!canEdit} />
          </div>
        </fieldset>
        <ErrorText error={save.error} />
        <div className="flex justify-end gap-2">
          <CancelButton onClose={onClose} label={canEdit ? t("common.cancel") : t("common.close")} />
          {canEdit && (
            <Button type="submit" disabled={save.isPending}>
              {t("common.save")}
            </Button>
          )}
        </div>
      </form>
    </Modal>
  );
}
