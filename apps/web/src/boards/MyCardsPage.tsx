import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SquareCheck } from "lucide-react";
import { STATUS_GROUPS, statusGroupOf, t, type MyCard, type MyCardsStatuses, type StatusGroup } from "@nootion/shared";
import { api } from "../lib/api";
import { pageIcon } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { DueChip, LABEL_BARS } from "../database/BoardView";
import { statusGroupLabel } from "../database/OptionPicker";

const KEY = ["cards", "mine"];
type Data = { cards: MyCard[]; statuses: MyCardsStatuses };
const groupOf = (c: MyCard): StatusGroup => statusGroupOf(c.status?.option);

/**
 * "My cards": every card of the boards one can read whose people include oneself, in three columns by the category of
 * their status (to do, in progress, done). A card dragged to another column takes that board's first status of it.
 */
export function MyCardsPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const query = useQuery({ queryKey: KEY, queryFn: () => api<Data>("/databases/cards/mine"), refetchInterval: 15_000 });
  const [dragging, setDragging] = useState<MyCard | null>(null);
  const [over, setOver] = useState<StatusGroup | null>(null);
  const move = useMutation({
    mutationFn: ({ card, propId, optionId }: { card: MyCard; propId: string; optionId: string }) =>
      api(`/databases/${card.databaseId}/rows/${card.id}`, { method: "PATCH", body: { values: { [propId]: optionId } } }),
    onMutate: ({ card, optionId }) => {
      const option = query.data?.statuses[card.databaseId]?.options.find((o) => o.id === optionId);
      qc.setQueryData<Data>(KEY, (d) =>
        d && option ? { ...d, cards: d.cards.map((c) => (c.id === card.id ? { ...c, status: { propId: c.status?.propId ?? "", option } } : c)) } : d,
      );
    },
    onError: (e) => alert(e instanceof Error ? e.message : String(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: KEY }),
  });
  const cards = query.data?.cards ?? [];
  const drop = (to: StatusGroup) => {
    setOver(null);
    const card = dragging;
    setDragging(null);
    if (!card || groupOf(card) === to) return;
    const status = query.data?.statuses[card.databaseId];
    const option = status?.options.find((o) => statusGroupOf(o) === to);
    if (status && option) move.mutate({ card, propId: status.propId, optionId: option.id });
  };

  return (
    <div className="px-5 py-8 sm:px-8 sm:py-12" data-my-cards>
      <h1 className="mb-1 text-2xl font-bold">{t("board.mine")}</h1>
      <p className="mb-6 text-sm text-neutral-500">{query.data ? t("board.mineHelp") : t("common.loading")}</p>
      {query.data && !cards.length ? (
        <p className="rounded-lg border border-dashed border-neutral-300 px-4 py-6 text-sm text-neutral-500 dark:border-neutral-700">{t("board.mineEmpty")}</p>
      ) : (
        <div className="thin-scroll flex items-start gap-3 overflow-x-auto pb-2 text-sm">
          {STATUS_GROUPS.map((g) => {
            const list = cards.filter((c) => groupOf(c) === g);
            return (
              <section
                key={g}
                aria-label={t("board.column", { name: statusGroupLabel(g) })}
                onDragOver={(e) => {
                  if (!dragging) return;
                  e.preventDefault();
                  setOver(g);
                }}
                onDragLeave={() => setOver((o) => (o === g ? null : o))}
                onDrop={() => drop(g)}
                className={`flex w-72 shrink-0 flex-col gap-2 rounded-xl p-2 ${over === g ? "bg-blue-50 ring-2 ring-blue-300 dark:bg-blue-950/40" : "bg-neutral-100 dark:bg-neutral-900"}`}
              >
                <header className="flex items-center gap-1.5 px-1 py-0.5 font-medium">
                  {statusGroupLabel(g)}
                  <span className="text-xs font-normal text-neutral-400">{list.length}</span>
                </header>
                {list.map((c) => (
                  <article
                    key={c.id}
                    draggable={c.editable && !!query.data?.statuses[c.databaseId]}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", c.title);
                      setDragging(c);
                    }}
                    onDragEnd={() => {
                      setDragging(null);
                      setOver(null);
                    }}
                    onClick={(e) => !(e.target as HTMLElement).closest("a") && navigate(`/page/${c.id}`)}
                    aria-label={c.title || t("common.untitled")}
                    className={`cursor-pointer overflow-hidden rounded-lg border border-neutral-200 bg-white shadow-sm transition hover:border-neutral-300 hover:shadow dark:border-neutral-700 dark:bg-neutral-800 ${dragging?.id === c.id ? "opacity-50" : ""}`}
                  >
                    {c.cover && <img src={c.cover} alt="" loading="lazy" className="h-28 w-full object-cover" />}
                    <div className="flex flex-col gap-1.5 p-2">
                      {c.labels.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {c.labels.map((o) => (
                            <span key={o.id} title={o.name} className={`h-2 w-10 rounded-full ${LABEL_BARS[o.color]}`} />
                          ))}
                        </div>
                      )}
                      <div className="font-medium break-words">
                        {c.icon && <span className="mr-1">{pageIcon(c.icon)}</span>}
                        {c.title || <span className="text-neutral-400">{pageTitle("")}</span>}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        {c.due && <DueChip value={{ start: c.due }} done={g === "done"} />}
                        {c.tasks && (
                          <span title={t("board.checklist", c.tasks)} className="inline-flex items-center gap-1 text-neutral-500 dark:text-neutral-400">
                            <SquareCheck size={12} aria-hidden />
                            {c.tasks.done}/{c.tasks.total}
                          </span>
                        )}
                        {c.status && <span className="text-neutral-500 dark:text-neutral-400">{c.status.option.name}</span>}
                        <Link
                          to={`/page/${c.databaseId}`}
                          className="ml-auto max-w-[50%] truncate text-neutral-400 hover:text-neutral-700 hover:underline dark:hover:text-neutral-200"
                        >
                          {c.databaseIcon && <span className="mr-0.5">{pageIcon(c.databaseIcon)}</span>}
                          {pageTitle(c.databaseTitle)}
                        </Link>
                      </div>
                    </div>
                  </article>
                ))}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
