// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useFiles, type Files } from "../src/agents/Files";
import { claimDrafts, takeKept } from "../src/lib/kept";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("uploads every picture a reload interrupted, once each, and frees the composer of one whose bytes are gone", async () => {
  const sent: string[] = [];
  // Answers after a tick of progress, like the browser does.
  vi.stubGlobal("XMLHttpRequest", class {
    upload: { onprogress?: (e: object) => void } = {};
    status = 200;
    responseText = "";
    onload?: () => void;
    open() {}
    setRequestHeader() {}
    send(body: File | FormData) {
      const file = body instanceof FormData ? [...body.values()].find((v): v is File => v instanceof File)! : body;
      const id = `${file.name}-${sent.push(file.name)}`;
      this.responseText = JSON.stringify({ file: { id, name: file.name, mimeType: file.type, size: file.size, url: `/f/${id}` } });
      setTimeout(() => {
        this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
        this.onload?.();
      });
    }
  });
  const saved = (key: string, dataUrl = "") => ({ key, name: `${key}.png`, mimeType: "image/png", size: 3, url: dataUrl, file: null, error: null, percent: 40 });
  sessionStorage.setItem("nootion:draft:u:chat:1:files", JSON.stringify([saved("a", "data:image/png;base64,AQID"), saved("b", "data:image/png;base64,BAUG"), saved("lost")]));
  claimDrafts("u");
  let files!: Files;
  const Probe = () => ((files = useFiles("s", [], "chat:1")), null);
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  await vi.waitFor(() => act(async () => expect(files.ids).toHaveLength(2)));
  expect(sent.sort()).toEqual(["a.png", "b.png"]);
  expect(files.items.map((x) => [x.name, !!x.file, !!x.error])).toEqual([["a.png", true, false], ["b.png", true, false], ["lost.png", false, true]]);
  await act(async () => files.remove("lost"));
  expect(files.pending).toBe(false);
  act(() => root.unmount());
  expect(takeKept("chat:2:files", [])).toEqual([]);
});
