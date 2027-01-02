import { Extension } from "@tiptap/core";
import { NodeSelection, Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { openImageViewer } from "../lib/imageViewer";

export { copyImage, openImageViewer, type ViewerImage } from "../lib/imageViewer";

/**
 * Opens a page's images in a full-screen viewer when they are clicked, in the editor and in the read-only views
 * (a locked page, a public page). Alt+click or Shift+click selects the image instead, as a click used to (to delete or
 * move it).
 *
 * The viewer opens on the click itself, not on the mouseup ProseMirror calls handleClick on: ProseMirror only calls it
 * after a mousedown it handled, which is not the case after a touch, nor always on a page that can't be edited (#109).
 * handleClick still claims the clicks that open the viewer, so that ProseMirror doesn't select the image as well.
 */
export const ImageViewer = Extension.create({
  name: "imageViewer",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("imageViewer"),
        props: {
          // With a mouse, a click on an editable page picks the image (to copy, delete or resize it): a double click opens it.
          handleClick: (view, _pos, event) => (!view.editable || touchScreen()) && !!clickedImage(view, event),
          handleDoubleClick: (view, _pos, event) => {
            const target = view.editable ? clickedImage(view, event) : null;
            if (!target) return false;
            event.preventDefault();
            open(view.dom, target);
            return true;
          },
          handleDOMEvents: {
            click: (view, event) => {
              const target = clickedImage(view, event);
              if (!target || (view.editable && !touchScreen())) return false;
              event.preventDefault();
              // On a touch screen, where nothing shows on hover, a first tap picks the image of an editable page (for
              // its bar and handles), and a second one opens it.
              if (view.editable) {
                const sel = view.state.selection;
                if (!(sel instanceof NodeSelection && view.nodeDOM(sel.from)?.contains(target))) {
                  const pos = view.posAtDOM(target, 0);
                  const $pos = pos >= 0 ? view.state.doc.resolve(pos) : null;
                  const at = $pos?.nodeAfter?.type.name === "image" ? pos : $pos?.nodeBefore?.type.name === "image" ? pos - 1 : -1;
                  if (at >= 0) view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, at)));
                  return true;
                }
              }
              open(view.dom, target);
              return true;
            },
          },
        },
      }),
    ];
  },
});

/** The viewer, on this image among all those of the page. */
function open(root: HTMLElement, target: HTMLImageElement) {
  const imgs = pageImages(root);
  openImageViewer(
    imgs.map((img) => ({ src: img.currentSrc || img.src, alt: img.alt })),
    Math.max(0, imgs.indexOf(target)),
  );
}

/** A screen without hover: a finger, which picks an image before opening it. */
function touchScreen(): boolean {
  return !!window.matchMedia?.("(hover: none)").matches;
}

/** The image block a plain click landed on, if it should open the viewer. */
function clickedImage(view: EditorView, event: MouseEvent): HTMLImageElement | null {
  if (event.button !== 0 || event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return null;
  const target = event.target;
  // Only the image blocks: blocks drawn by their own components (widgets, carousels...) handle their own clicks.
  return target instanceof HTMLImageElement && isImageBlock(target, view.dom as HTMLElement) ? target : null;
}

/** The image blocks of the page, in reading order. */
function pageImages(root: HTMLElement): HTMLImageElement[] {
  return [...root.querySelectorAll("img")].filter((img) => isImageBlock(img, root));
}

/**
 * An image block of this editor, not an image inside a block drawn by its own component (widgets, carousels…), nor
 * one of an editor nested in it (a synced block), nor a link.
 */
function isImageBlock(img: HTMLImageElement, root: HTMLElement): boolean {
  return !!img.src && img.hasAttribute("data-image-img") && img.closest(".ProseMirror") === root && !img.closest("a[href]");
}
