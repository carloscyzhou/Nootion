import { useMemo, useState } from "react";
import { Check, ChevronLeft, ChevronRight, X } from "lucide-react";
import { choicesComplete, formatChoiceAnswers, t, type AgentChoiceAnswer, type AgentChoiceQuestion } from "@nootion/shared";
import { Button } from "./parts";

/**
 * Compact multi-question card shown above the composer.
 * @param questions Questions from the latest unanswered agent message.
 * @param busy Whether a submit is already in flight.
 * @param onSubmit Sends the formatted answers.
 * @param onDismiss Hides the card so the person can type instead.
 */
export function ChoiceCard({
  questions,
  busy,
  onSubmit,
  onDismiss,
}: {
  questions: AgentChoiceQuestion[];
  busy?: boolean;
  onSubmit: (body: string) => void;
  onDismiss: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, AgentChoiceAnswer>>({});
  const current = questions[index]!;
  const answer = answers[current.id] ?? { selected: [], custom: "" };
  const last = index === questions.length - 1;
  const ready = choicesComplete(questions, answers);
  const pick = (label: string) => {
    setAnswers((prev) => {
      const now = prev[current.id] ?? { selected: [], custom: "" };
      const selected = current.multiSelect ? (now.selected.includes(label) ? now.selected.filter((item) => item !== label) : [...now.selected, label]) : [label];
      return { ...prev, [current.id]: { ...now, selected } };
    });
    if (!current.multiSelect && index < questions.length - 1) setIndex(index + 1);
  };
  const showCustom = current.allowCustom !== false;
  const progress = useMemo(() => t("agents.choices.progress", { current: String(index + 1), total: String(questions.length) }), [index, questions.length]);

  return (
    <div className="mb-2 rounded-xl border border-line bg-card" data-choice-card="">
      <div className="flex h-9 items-center gap-2 border-b border-line px-3">
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink" title={current.question}>
          {current.question}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-dim">{progress}</span>
        <button
          type="button"
          aria-label={t("agents.choices.dismiss")}
          title={t("agents.choices.dismiss")}
          onClick={onDismiss}
          className="flex size-7 shrink-0 items-center justify-center rounded-lg text-dim outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
          data-choice-dismiss=""
        >
          <X size={16} />
        </button>
      </div>
      <div className="max-h-56 space-y-1 overflow-y-auto overscroll-contain p-2">
        {current.options.map((option) => {
          const on = answer.selected.includes(option.label);
          return (
            <button
              key={option.label}
              type="button"
              disabled={busy}
              onClick={() => pick(option.label)}
              className={`flex min-h-9 w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 ${
                on ? "border-accent bg-accent/5" : "border-line bg-canvas hover:bg-fill"
              }`}
              data-choice-option={option.label}
            >
              <span className={`flex size-4 shrink-0 items-center justify-center rounded border ${on ? "border-accent bg-accent text-white" : "border-line"}`}>
                {on && <Check size={12} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-ink" title={option.label}>
                  {option.label}
                </span>
                {option.description && (
                  <span className="block truncate text-xs text-dim" title={option.description}>
                    {option.description}
                  </span>
                )}
              </span>
              {option.recommended && <span className="shrink-0 text-xs font-medium text-accent">{t("agents.question.recommended")}</span>}
            </button>
          );
        })}
        {showCustom && (
          <label className="flex h-9 items-center gap-2 rounded-lg border border-line bg-canvas px-2.5">
            <span className="shrink-0 text-xs text-dim">{t("agents.choices.other")}</span>
            <input
              value={answer.custom}
              disabled={busy}
              onChange={(e) => setAnswers((prev) => ({ ...prev, [current.id]: { selected: prev[current.id]?.selected ?? [], custom: e.target.value } }))}
              placeholder={t("agents.choices.custom")}
              aria-label={t("agents.choices.custom")}
              className="min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-dim"
              data-choice-custom=""
            />
          </label>
        )}
      </div>
      <div className="flex h-10 items-center gap-1.5 border-t border-line px-2">
        <button
          type="button"
          disabled={index === 0 || busy}
          onClick={() => setIndex(index - 1)}
          className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40"
          data-choice-prev=""
        >
          <ChevronLeft size={16} />
          {t("agents.choices.prev")}
        </button>
        <button
          type="button"
          disabled={last || busy}
          onClick={() => setIndex(index + 1)}
          className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40"
          data-choice-next=""
        >
          {t("agents.choices.next")}
          <ChevronRight size={16} />
        </button>
        <span className="min-w-0 flex-1" />
        <Button
          type="button"
          small
          disabled={!ready || busy}
          onClick={() => onSubmit(formatChoiceAnswers(questions, answers))}
          data-choice-submit=""
        >
          {t("agents.choices.submit")}
        </Button>
      </div>
    </div>
  );
}
