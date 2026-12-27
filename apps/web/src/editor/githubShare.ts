import { Plugin, PluginKey } from "@tiptap/pm/state";
import { api } from "../lib/api";

/**
 * A repository added to a page: everyone who can read the page reads it there, with the token of whoever added it
 * (reading only). Copied from another page (`from`), it stays the one of who added it there. Best effort: the block is
 * in the page either way, and says what it lacks.
 */
export async function shareRepo(page: string | null, url: string | null, from?: string | null): Promise<void> {
  if (!page || !url) return;
  try {
    await api("/github/page", { method: "PUT", body: { page, url, ...(from ? { from } : {}) } });
    window.dispatchEvent(new CustomEvent(SHARED, { detail: page }));
  } catch {
    // As said above.
  }
}
/** Told on the window once a page was given a repository (its id): a block that couldn't read it tries again. */
export const SHARED = "nootion:repo-shared";
/** Everyone who can read the page reads the repository there (with the token of the person asking), or not any more. */
export const setRepoShared = (page: string, url: string, shared: boolean) => api("/github/page", { method: "PUT", body: { page, url, shared } });

interface Block {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: Block[];
}
/** The repositories (and files of repositories) among these blocks, by their addresses. */
export function repoUrls(blocks: Block[]): string[] {
  const urls = new Set<string>();
  const walk = (list: Block[]) => {
    for (const b of list) {
      if ((b.type === "githubRepo" || b.type === "githubFile") && typeof b.attrs?.url === "string") urls.add(b.attrs.url);
      if (b.content) walk(b.content);
    }
  };
  walk(blocks);
  return [...urls];
}

/** Blocks sent from one page to another: their repositories stay readable there. */
export const carryRepos = (blocks: Block[], from: string, to: string) => Promise.all(repoUrls(blocks).map((url) => shareRepo(to, url, from)));

/** The repositories in copied HTML, with the page they come from (see the blocks' renderHTML). */
export function reposInHtml(html: string): { url: string; from: string | null }[] {
  if (!html.includes("data-github-")) return [];
  const doc = new DOMParser().parseFromString(html, "text/html");
  return [...doc.querySelectorAll<HTMLElement>("[data-github-repo][data-url], [data-github-file][data-url]")].map((el) => ({
    url: el.dataset.url!,
    from: el.dataset.page || null,
  }));
}

/** Repositories pasted in the page from another one of the app. */
export const pastedRepos = (pageId: string | null) =>
  new Plugin({
    key: new PluginKey("githubPaste"),
    props: {
      transformPastedHTML(html, view) {
        // From a page of the app only: elsewhere, such a block is anyone's writing.
        if (pageId && view?.editable) for (const { url, from } of reposInHtml(html)) if (from && from !== pageId) void shareRepo(pageId, url, from);
        return html;
      },
    },
  });
