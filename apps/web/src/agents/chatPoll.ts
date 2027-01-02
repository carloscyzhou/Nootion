import type { AgentChatActivity, AgentMessageInfo } from "@nootion/shared";

interface Polled {
  messages: AgentMessageInfo[];
  liveActivity?: AgentChatActivity | null;
}

/** Tells the server which traces are here already: an answer can be megabytes of them, and is asked for again at every step. */
export function haveAlready(prev: Polled): string {
  const known = prev.messages.slice(-30).flatMap((m) => (m.activity && m.activitySize ? [`${m.seq}:${m.activitySize}`] : []));
  const live = prev.liveActivity?.rev;
  return (known.length ? `&known=${known.join(",")}` : "") + (live ? `&live=${live}` : "");
}

/** Puts the traces that were left out back in, from the answer `haveAlready` was made of. */
export function fillIn<T extends Polled>(prev: Polled, latest: T): T {
  const before = new Map(prev.messages.map((m) => [m.id, m.activity]));
  const live = latest.liveActivity;
  let tools = live?.tools;
  if (live?.changed) {
    tools = [...(prev.liveActivity?.tools ?? [])];
    live.changed.forEach((at, i) => (tools![at] = live.tools[i]!));
  }
  return {
    ...latest,
    messages: latest.messages.map((m) => (m.activitySize && !m.activity ? { ...m, activity: before.get(m.id) } : m)),
    ...(live ? { liveActivity: { ...live, tools: tools!, changed: undefined } } : {}),
  };
}
