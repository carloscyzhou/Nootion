import { EditorContent, useEditor } from "@tiptap/react";
import { generateHTML, type JSONContent } from "@tiptap/core";
import { baseExtensions } from "../editor/extensions";
import type { ClientPluginInfo } from "@nootion/shared";
import { usePlugins } from "./registry";

const NONE: ClientPluginInfo[] = [];

/** Blocks drawn read-only as a page draws them (code, equations, tables…): `ui.RichText` of plugins. */
export function RichText({ content }: { content: JSONContent[] }) {
  // The same list each time, or the editor would be made again at each drawing.
  const plugins = usePlugins().data ?? NONE;
  const editor = useEditor(
    {
      editable: false,
      content: { type: "doc", content },
      extensions: baseExtensions({ collaborative: false, plugins }),
      // Not an editor: no room left below the text to click into.
      editorProps: { attributes: { class: "nootion-content min-h-0!" } },
    },
    [content, plugins],
  );
  return <EditorContent editor={editor} />;
}

/** Blocks as HTML, read back by the editor when pasted (see `ui.toHTML`). */
export const blocksToHTML = (content: JSONContent[], plugins: ClientPluginInfo[]) =>
  generateHTML({ type: "doc", content }, baseExtensions({ collaborative: false, plugins }));
