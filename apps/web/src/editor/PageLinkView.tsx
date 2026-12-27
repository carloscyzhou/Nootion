import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Link } from "react-router-dom";
import { usePage } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { pageIcon } from "../lib/icons";
import { t } from "@nootion/shared";

export function PageLinkView({ node }: NodeViewProps) {
  const pageId = node.attrs.pageId as string | null;
  const page = usePage(pageId ?? "");
  if (!pageId || page.isError) {
    // The title it had when the link was made, so it's clear which page is gone.
    return (
      <NodeViewWrapper as="span" className="page-link page-link-private" contentEditable={false} data-page-link-gone>
        🔒 {t("editor.pageLinkGone", { title: pageTitle(String(node.attrs.title ?? "")) })}
      </NodeViewWrapper>
    );
  }
  const title = page.data ? pageTitle(page.data.title) : pageTitle(String(node.attrs.title ?? ""));
  return (
    <NodeViewWrapper as="span" contentEditable={false}>
      <Link to={`/page/${pageId}`} className="page-link" data-page-link={pageId}>
        {pageIcon(page.data?.icon) ?? "📄"} {title}
      </Link>
    </NodeViewWrapper>
  );
}
