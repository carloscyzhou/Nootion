/** HTML that carries formatting of its own: pasted as it is, never read as Markdown. */
const FORMATTED = /data-pm-slice|<(h[1-6]|ul|ol|li|table|strong|b|em|i|blockquote|pre|code|a|img)\b/i;

/**
 * Whether a pasted text is Markdown to be drawn (an AI's answer copied with its "Copy" button…): it has marks that
 * plain text hardly ever has. A comment of a script ("# install") or a formula ("a**b") alone doesn't count.
 */
export function looksLikeMarkdown(text: string): boolean {
  if (/^ {0,3}(```|~~~)/m.test(text)) return true;
  // A table: its line of dashes under a header.
  if (/\|.*\n\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/m.test(text)) return true;
  if (/^ {0,3}#{2,6} +\S/m.test(text) || /^ {0,3}# +\S.*(\n\s*\n|\s*$(?![\s\S]))/m.test(text)) return true;
  if (/(^|[^\w*\\])\*\*(?=\S)[^*\n]*[^\s*]\*\*(?!\*)/m.test(text)) return true;
  if (/\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)/.test(text)) return true;
  const lines = text.split("\n").filter((l) => l.trim());
  const listed = lines.filter((l) => /^\s*([-*+]|\d{1,3}[.)]) +\S/.test(l)).length;
  const quoted = lines.filter((l) => /^ {0,3}> ?\S/.test(l)).length;
  return (listed >= 2 && listed * 3 >= lines.length) || (quoted > 0 && quoted * 2 >= lines.length);
}

/** The Markdown to draw in place of what is pasted, or null to paste it as it is. */
export function pastedMarkdown(data: { getData: (type: string) => string } | null): string | null {
  const text = data?.getData("text/plain") ?? "";
  if (!text.trim() || text.length > 500_000 || !looksLikeMarkdown(text)) return null;
  return FORMATTED.test(data!.getData("text/html")) ? null : text;
}
