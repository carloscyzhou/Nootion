/** Keep page identity in the message, even when two pages have the same title. */
export function mentionDraft(body: string, agents: readonly { name: string }[] = []) {
  const pages: { start: number; end: number; raw: string }[] = [];
  let value = "";
  let last = 0;
  for (const match of body.matchAll(/(?<!!)\[([^[\]\r\n]+)\]\(\/page\/[\w-]+\)/g)) {
    value += body.slice(last, match.index);
    const start = value.length;
    value += "@" + match[1];
    pages.push({ start, end: value.length, raw: match[0] });
    last = match.index + match[0].length;
  }
  value += body.slice(last);

  const ranges = pages.map(({ start, end }) => ({ start, end }));
  const names = agents
    .map((a) => a.name)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const match of value.matchAll(/(?<![\w.-])@/g)) {
    const start = match.index;
    if (pages.some((p) => start >= p.start && start < p.end)) continue;
    const name = names.find((n) => value.startsWith(n, start + 1) && !/[\w.-]/.test(value[start + 1 + n.length] ?? ""));
    if (name) ranges.push({ start, end: start + 1 + name.length });
  }
  ranges.sort((a, b) => a.start - b.start);

  function offset(pos: number) {
    let raw = pos;
    for (const p of pages) {
      if (pos <= p.start) break;
      if (pos < p.end) return raw - (pos - p.start) + p.raw.length;
      raw += p.raw.length - (p.end - p.start);
    }
    return raw;
  }

  // Anchor the edit at the browser's caret so deleting either identical label preserves the right ID.
  function edit(next: string, caret: number) {
    if (next === value) return { text: body, at: offset(caret) };
    if (!pages.length) return { text: next, at: caret };
    let left = 0;
    while (left < caret && value[left] === next[left]) left++;
    let right = value.length;
    const delta = next.length - value.length;
    while (right > left && right + delta > caret && value[right - 1] === next[right + delta - 1]) right--;
    let text = next;
    let at = caret;
    for (const p of pages.slice().reverse()) {
      // Editing the label itself turns it into plain text instead of sending a stale link.
      if (p.end > left && p.start < right) continue;
      const shift = p.end <= left ? 0 : delta;
      text = text.slice(0, p.start + shift) + p.raw + text.slice(p.end + shift);
      if (p.end + shift <= caret) at += p.raw.length - (p.end - p.start);
    }
    return { text, at };
  }
  return { value, ranges, offset, edit };
}
