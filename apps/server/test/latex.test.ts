import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import yauzl from "yauzl";
import yazl from "yazl";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { latexPath } from "@nootion/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanOrphanFiles } from "../src/attachments.js";
import { isFileId, uploadsDir } from "../src/files.js";
import { unifiedDiff } from "../src/latex.js";
import { LATEX_COLLAB_FIELD, latexCollabDocName, latexCommentAnchor, parseLatexCollabDocName, parseLatexCommentAnchor } from "@nootion/shared";
import { applyTextDiffToYText } from "../src/collab.js";
import { compileLatex, latexCacheDir, latexCacheRoot } from "../src/latex-engine.js";
import { parseBibLog, parseLatexLog, parseSynctex, synctexForward, synctexReverse } from "../src/latex-parse.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

const SYNCTEX = `SyncTeX Version:1
Input:1:WORK/./main.tex
Input:2:/usr/share/texlive/article.cls
Input:3:WORK/chapters/one.tex
Output:pdf
Magnification:1000
Unit:1
X Offset:0
Y Offset:0
Content:
!100
{1
[1,9:4736286,50000000:26673152,41372130,0
(1,4:8799518,10000000:22609920,455111,127431
x1,3:9000000,10000000
g1,4:20000000,=
)
(3,2:8799518,20000000:22609920,455111,127431
x3,2:9000000,20000000
)
]
}1
{2
[1,9:4736286,50000000:26673152,41372130,0
(1,8:8799518,10000000:22609920,455111,127431
x1,8:9000000,10000000
)
]
}2
Postamble:
`;

const LOG = `This is pdfTeX
(./main.tex
LaTeX2e <2026-11-01>
(/usr/share/texlive/article.cls
Document Class: article
)
./main.tex:5: Undefined control sequence.
l.5 Second with \\nope
                      here.
(./chapters/one.tex
Overfull \\hbox (12.0pt too wide) in paragraph at lines 3--4
[]\\OT1/cmr/m/n/10 some (text

LaTeX Warning: Reference \`x' on page 1 undefined on input line 2.

) [1]
Package hyperref Warning: Token not allowed in a PDF string
(hyperref)                removing \`math shift' on input line 7.

! Emergency stop.
)
`;

/** Stands in for latexmk: does what the main file says, as a shell script. */
const FAKE = `#!/bin/sh
for main; do :; done
echo "$@" > args.txt
stem=\${main##*/}; stem=\${stem%.tex}
. "./$main"
`;

function fakeTex(script = FAKE) {
  const tree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nootion-faketex-")));
  const bin = path.join(tree, "bin", "arch");
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ["latexmk", "pdflatex", "xelatex", "lualatex"]) fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  return bin;
}

function zip(entries: Record<string, string | Buffer>): Promise<Buffer> {
  const z = new yazl.ZipFile();
  for (const [name, data] of Object.entries(entries)) z.addBuffer(Buffer.from(data), name);
  z.end();
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    z.outputStream.on("data", (d: Buffer) => parts.push(d)).on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
  });
}

const unzipNames = (data: Buffer) =>
  new Promise<string[]>((resolve, reject) =>
    yauzl.fromBuffer(data, { lazyEntries: false }, (err, z) => {
      if (err) return reject(err);
      const names: string[] = [];
      z.on("entry", (e: yauzl.Entry) => names.push(e.fileName)).on("end", () => resolve(names.sort()));
    }),
  );

function form(data: Buffer, name = "f.bin") {
  const payload = Buffer.concat([
    Buffer.from(`--b\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: application/octet-stream\r\n\r\n`),
    data,
    Buffer.from("\r\n--b--\r\n"),
  ]);
  return [payload, { "content-type": "multipart/form-data; boundary=b" }] as const;
}

describe("paths", () => {
  it("keeps to the project", () => {
    for (const p of ["main.tex", "chapters/第一章.tex", "fig/a b_1.png", ".latexmkrc"]) expect(latexPath(p)).toBe(p);
    for (const p of ["", "/etc/passwd", "../a.tex", "a/../../b", "a//b", "a/./b", "C:/a", "a\\b", "-e.tex", "a/-x", "a\0b", "a\nb", "$(id).tex", "`id`.tex", "a;b", 'a"b', "a.", "a|b", "x".repeat(501)]) {
      expect(latexPath(p), p).toBeNull();
    }
  });
});

describe("what TeX writes", () => {
  it("reads errors and warnings with their file and line", () => {
    const { errors, warnings } = parseLatexLog(LOG);
    expect(errors).toEqual([
      { file: "main.tex", line: 5, message: "Undefined control sequence: \\nope" },
      { file: "main.tex", line: null, message: "Emergency stop." },
    ]);
    expect(warnings).toEqual([
      { file: "chapters/one.tex", line: 3, message: "Overfull \\hbox (12.0pt too wide)" },
      { file: "chapters/one.tex", line: 2, message: "Reference `x' on page 1 undefined on input line 2." },
      { file: "main.tex", line: 7, message: "hyperref: Token not allowed in a PDF string removing `math shift' on input line 7." },
    ]);
    expect(parseBibLog('Warning--I didn\'t find a database entry for "x"\nI was expecting a `,\'---line 3 of file refs.bib\n')).toEqual({
      warnings: [{ file: null, line: null, message: 'I didn\'t find a database entry for "x"' }],
      errors: [{ file: "refs.bib", line: 3, message: "I was expecting a `,'" }],
    });
  });

  it("goes from the source to the PDF and back", () => {
    const sync = parseSynctex(SYNCTEX.replaceAll("WORK", "/tmp/w"), ["/tmp/w"]);
    const [place] = synctexForward(sync, "main.tex", 3);
    expect(place!.page).toBe(1);
    expect(place!.x).toBeCloseTo(133.77, 1);
    expect(place!.y).toBeCloseTo((10000000 - 455111) / 65781.76, 1);
    // A line that prints nothing: the nearest one.
    expect(synctexForward(sync, "main.tex", 9)[0]!.page).toBe(2);
    expect(synctexForward(sync, "nope.tex", 1)).toEqual([]);
    expect(synctexReverse(sync, 1, 137, 150)).toEqual({ file: "main.tex", line: 3 });
    expect(synctexReverse(sync, 1, 300, 150)).toEqual({ file: "main.tex", line: 4 });
    expect(synctexReverse(sync, 1, 140, 302)).toEqual({ file: "chapters/one.tex", line: 2 });
    expect(synctexReverse(sync, 3, 1, 1)).toBeNull();
  });

  it("writes unified diffs", () => {
    const before = Array.from({ length: 30 }, (_, i) => `l${i + 1}`);
    const after = before.map((l) => (l === "l2" ? "two" : l)).filter((l) => l !== "l26");
    expect(unifiedDiff(before.join("\n"), after.join("\n"))).toEqual({
      added: 1,
      removed: 2,
      diff: ["@@ -1,5 +1,5 @@", " l1", "-l2", "+two", " l3", " l4", " l5", "@@ -23,7 +23,6 @@", " l23", " l24", " l25", "-l26", " l27", " l28", " l29"].join("\n"),
    });
    expect(unifiedDiff("", "a\n").diff).toBe("@@ -0,0 +1,1 @@\n+a");
  });
});

describe("LaTeX projects", () => {
  let app: FastifyInstance;
  let admin: Client;
  let other: Client;
  let space: string;
  const make = async (title: string, parentId: string | null = null) =>
    (await admin.post("/api/pages", { workspaceId: space, title, parentId, kind: "latex" })).json().page.id as string;
  const write = (id: string, at: string, content: string, more = {}) => admin.put(`/api/latex/${id}/file`, { path: at, content, ...more });
  const paths = async (id: string) => (await admin.get(`/api/latex/${id}`)).json().files.map((f: { path: string }) => f.path);

  beforeAll(async () => {
    app = await makeApp(undefined, { LATEX_BIN_DIR: fakeTex(), LATEX_UNSANDBOXED: "true", LATEX_TIMEOUT: "2" });
    admin = await setupAdmin(app);
    other = await inviteUser(app, admin, { name: "Ada", email: "ada@example.com", password: "motdepasse-ada" });
    space = (await admin.post("/api/workspaces", { name: "Labo" })).json().workspace.id;
  });
  afterAll(() => app.close());

  it("live in the page tree, without a text nor subpages", async () => {
    const parent = await admin.createPage(space, "Papers");
    const id = await make("Thesis", parent);
    const tree = (await admin.get(`/api/workspaces/${space}/pages`)).json().pages;
    expect(tree.find((p: { id: string }) => p.id === id)).toMatchObject({ kind: "latex", parentId: parent, title: "Thesis" });
    const { project, files } = (await admin.get(`/api/latex/${id}`)).json();
    expect(project).toEqual({ pageId: id, mainFile: "main.tex", compiler: "pdflatex", autoCompile: false });
    expect(files.map((f: { path: string }) => f.path)).toEqual(["main.tex"]);
    expect((await admin.get(`/api/pages/${id}/content`)).statusCode).toBe(400);
    expect((await admin.put(`/api/pages/${id}/content`, { markdown: "x" })).statusCode).toBe(400);
    expect((await admin.post("/api/pages", { workspaceId: space, title: "x", parentId: id })).json().error).toBe("latex_parent");
    expect((await admin.post("/api/databases", { workspaceId: space, title: "x", parentId: id })).json().error).toBe("latex_parent");
    expect((await admin.post(`/api/pages/${parent}/move`, { parentId: id })).statusCode).toBe(400);
    // Not for other kinds of pages.
    expect((await admin.get(`/api/latex/${parent}`)).statusCode).toBe(404);
    // To the trash, back, and gone with its files.
    await admin.delete(`/api/pages/${id}`);
    expect((await admin.get(`/api/latex/${id}`)).statusCode).toBe(404);
    await admin.post(`/api/pages/${id}/restore`);
    expect(await paths(id)).toEqual(["main.tex"]);
    await admin.delete(`/api/pages/${id}`);
    expect((await admin.delete(`/api/pages/${id}/permanent`)).statusCode).toBe(200);
    expect(app.db.$client.prepare("SELECT count(*) AS n FROM latex_files WHERE page_id = ?").get(id)).toEqual({ n: 0 });
  });

  it("holds files and folders", async () => {
    const id = await make("Files");
    expect((await write(id, "chapters/one.tex", "One")).json().file).toMatchObject({ path: "chapters/one.tex", version: 1, size: 3 });
    expect((await write(id, "chapters/one.tex", "Two", { baseVersion: 1 })).json().file.version).toBe(2);
    expect((await write(id, "chapters/one.tex", "Lost", { baseVersion: 1 })).json().error).toBe("file_changed");
    expect((await write(id, "Chapters/One.tex", "x")).statusCode).toBe(409);
    expect((await write(id, "chapters", "x")).statusCode).toBe(409);
    expect((await write(id, "main.tex/x.tex", "x")).statusCode).toBe(409);
    for (const bad of ["../x.tex", "/etc/x", "a/../../x"]) expect((await write(id, bad, "x")).statusCode, bad).toBe(400);
    expect((await admin.post(`/api/latex/${id}/folder`, { path: "fig" })).statusCode).toBe(200);
    expect((await admin.post(`/api/latex/${id}/move`, { from: "chapters", to: "chapters/in" })).statusCode).toBe(400);
    expect((await admin.post(`/api/latex/${id}/move`, { from: "chapters", to: "../out" })).statusCode).toBe(400);
    expect((await admin.post(`/api/latex/${id}/move`, { from: "chapters", to: "fig" })).statusCode).toBe(409);
    await admin.post(`/api/latex/${id}/move`, { from: "chapters", to: "parts/all" });
    expect(await paths(id)).toEqual(["fig", "main.tex", "parts", "parts/all", "parts/all/one.tex"]);
    // The main file keeps its part when renamed.
    const moved = (await admin.post(`/api/latex/${id}/move`, { from: "main.tex", to: "thesis.tex" })).json();
    expect(moved.project.mainFile).toBe("thesis.tex");
    expect((await admin.patch(`/api/latex/${id}`, { mainFile: "nope.tex" })).statusCode).toBe(404);
    expect((await admin.patch(`/api/latex/${id}`, { compiler: "xelatex", autoCompile: true })).json().project).toMatchObject({ compiler: "xelatex", autoCompile: true, mainFile: "thesis.tex" });
    expect((await admin.patch(`/api/latex/${id}`, { compiler: "sh" })).statusCode).toBe(400);
    await admin.delete(`/api/latex/${id}/file?path=parts`);
    expect(await paths(id)).toEqual(["fig", "thesis.tex"]);
    // Locked, nothing changes.
    await admin.patch(`/api/pages/${id}`, { locked: true });
    expect((await write(id, "thesis.tex", "x")).statusCode).toBe(423);
  });

  it("takes pictures, archives, copies and exports", async () => {
    const id = await make("Zip");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
    expect((await admin.post(`/api/latex/${id}/upload?path=fig/a.png`, ...form(png))).json().file).toMatchObject({ kind: "binary", mimeType: "image/png", size: 7 });
    const raw = await admin.get(`/api/latex/${id}/raw?path=fig/a.png`);
    expect(raw.rawPayload.equals(png)).toBe(true);
    expect(raw.headers["content-type"]).toBe("image/png");
    const archive = await zip({ "proj/paper.tex": "\\documentclass{article}", "proj/sec/a.tex": "A", "proj/b.png": png, "proj/bad$(id).tex": "x", "proj/.git/config": "x" });
    const imported = (await admin.post(`/api/latex/${id}/import?replace=1`, ...form(archive, "p.zip"))).json();
    expect(imported).toMatchObject({ imported: 3, skipped: ["proj/bad$(id).tex"], project: { mainFile: "paper.tex" } });
    expect(await paths(id)).toEqual(["b.png", "paper.tex", "sec", "sec/a.tex"]);
    expect((await admin.post(`/api/latex/${id}/import`, ...form(Buffer.from("no zip")))).json().error).toBe("not_zip");
    // An entry that leaves the archive is skipped (made by hand: yazl refuses it).
    const evil = Buffer.from((await zip({ "aa/evil.tex": "x", "ok.tex": "x" })).toString("latin1").replaceAll("aa/evil.tex", "../evil.tex"), "latin1");
    expect((await admin.post(`/api/latex/${id}/import`, ...form(evil))).json()).toMatchObject({ imported: 1, skipped: ["../evil.tex"] });

    expect(await unzipNames((await admin.get(`/api/latex/${id}/export`)).rawPayload)).toEqual(["b.png", "ok.tex", "paper.tex", "sec/", "sec/a.tex"]);
    expect(await unzipNames((await admin.get(`/api/pages/${id}/export`)).rawPayload)).toEqual(["Zip/b.png", "Zip/ok.tex", "Zip/paper.tex", "Zip/sec/a.tex"]);

    // A copy has files of its own, which the cleaner keeps with those of versions.
    const copy = (await admin.post(`/api/pages/${id}/duplicate`)).json().page.id;
    await admin.delete(`/api/latex/${id}/file?path=b.png`);
    await cleanOrphanFiles(app.db, app.config.dataDir);
    expect((await admin.get(`/api/latex/${copy}/raw?path=b.png`)).rawPayload.equals(png)).toBe(true);
    const [version] = (await admin.get(`/api/latex/${id}/history`)).json().versions;
    await admin.post(`/api/latex/${id}/history/${version.id}/restore`);
    expect((await admin.get(`/api/latex/${id}/raw?path=b.png`)).rawPayload.equals(png)).toBe(true);
  });

  it("keeps versions, shows what changed and puts one back", async () => {
    const id = await make("History");
    await write(id, "main.tex", "a\nb\n");
    await write(id, "main.tex", "a\nc\n");
    await write(id, "new.tex", "n");
    await admin.delete(`/api/latex/${id}/file?path=main.tex`);
    const versions = (await admin.get(`/api/latex/${id}/history`)).json().versions;
    // One for the edits made in a row, one before the deletion.
    expect(versions.map((v: { change: string }) => v.change)).toEqual(["delete", "edit"]);
    expect(versions[0]).toMatchObject({ author: { name: "Boris" }, agent: null, files: 2 });
    const diff = (await admin.get(`/api/latex/${id}/history/${versions[1].id}/diff?to=${versions[0].id}`)).json().files;
    expect(diff.map((f: { path: string; status: string }) => [f.path, f.status])).toEqual([["main.tex", "modified"], ["new.tex", "added"]]);
    expect((await admin.get(`/api/latex/${id}/history/${versions[0].id}/diff`)).json().files).toMatchObject([{ path: "main.tex", status: "deleted", removed: 2 }]);
    const restored = (await admin.post(`/api/latex/${id}/history/${versions[0].id}/restore`)).json();
    expect(restored.files.map((f: { path: string }) => f.path)).toEqual(["main.tex", "new.tex"]);
    expect((await admin.get(`/api/latex/${id}/file?path=main.tex`)).json().file.content).toBe("a\nc\n");
    expect((await admin.get(`/api/latex/${id}/history`)).json().versions[0].change).toBe("restore");
    const elsewhere = await make("Elsewhere");
    expect((await admin.post(`/api/latex/${elsewhere}/history/${versions[0].id}/restore`)).statusCode).toBe(404);
  });

  it("follows the access of the page", async () => {
    const id = await make("Private");
    const userId = await other.id();
    const tries = (as: Client) =>
      Promise.all([as.get(`/api/latex/${id}`), as.put(`/api/latex/${id}/file`, { path: "x.tex", content: "x" }), as.post(`/api/latex/${id}/compile`), as.delete(`/api/latex/${id}/file?path=main.tex`)]).then((all) =>
        all.map((r) => r.statusCode),
      );
    expect(await tries(other)).toEqual([404, 404, 404, 404]);
    expect((await new Client(app).get(`/api/latex/${id}`)).statusCode).toBe(401);
    await admin.put(`/api/pages/${id}/shares`, { userId, role: "viewer" });
    expect(await tries(other)).toEqual([200, 404, 404, 404]);
    expect((await other.post(`/api/latex/${id}/import`, ...form(Buffer.from("x")))).statusCode).toBe(404);
    await admin.put(`/api/pages/${id}/shares`, { userId, role: "editor" });
    expect((await other.put(`/api/latex/${id}/file`, { path: "x.tex", content: "x" })).statusCode).toBe(200);
  });

  it("compiles, with the PDF and its links to the source", async () => {
    const id = await make("Compile");
    const gz = gzipSync(SYNCTEX).toString("base64");
    // The stand-in runs the main file: what TeX would leave behind. SyncTeX names the folder it ran in.
    await write(id, "main.tex", `echo '%PDF-1.5' > $stem.pdf; printf '%s' '${gz}' | base64 -d | gzip -d | sed "s#WORK#$PWD#" | gzip > $stem.synctex.gz; cp log.txt $stem.log; cat args.txt >> $stem.log; env >> $stem.log`);
    await write(id, "log.txt", LOG);
    const { compile } = (await admin.post(`/api/latex/${id}/compile`, { compiler: "xelatex" })).json();
    expect(compile).toMatchObject({ status: "success", compiler: "xelatex", mainFile: "main.tex" });
    expect(compile.errors[0]).toMatchObject({ file: "main.tex", line: 5 });
    const { log } = (await admin.get(`/api/latex/${id}/compiles/${compile.id}`)).json();
    for (const flag of ["-norc", "-pdfxe", "-synctex=1", "-interaction=nonstopmode", "-file-line-error", "-no-shell-escape"]) expect(log).toContain(flag);
    // Nothing of the server's environment.
    expect(log).not.toMatch(/APP_SECRET|DATA_DIR/);
    const pdf = await admin.get(compile.pdf.url);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.body).toContain("%PDF-1.5");
    expect((await other.get(compile.pdf.url)).statusCode).toBe(404);
    expect((await admin.get(`/api/latex/${id}/synctex/forward?file=main.tex&line=3`)).json().places[0]).toMatchObject({ page: 1 });
    expect((await admin.get(`/api/latex/${id}/synctex/reverse?page=1&x=140&y=302`)).json().source).toEqual({ file: "chapters/one.tex", line: 2 });
    expect((await admin.get(`/api/latex/${id}/synctex/forward?file=../x&line=1`)).statusCode).toBe(400);

    // It fails: no PDF, and the one before stays.
    await write(id, "main.tex", "echo 'latexmk: broken'; exit 12");
    const failed = (await admin.post(`/api/latex/${id}/compile`)).json().compile;
    expect(failed).toMatchObject({ status: "error", pdf: null, errors: [{ message: "latexmk: broken" }] });
    const now = (await admin.get(`/api/latex/${id}`)).json();
    expect(now.pdf.compileId).toBe(compile.id);
    expect(now.lastCompile.id).toBe(failed.id);
    // A newer PDF takes the place of the one before, in the store too.
    const stored = async () => fs.readdirSync(uploadsDir(app.config.dataDir)).filter(isFileId).length;
    const before = await stored();
    await write(id, "main.tex", "echo '%PDF-1.5 second' > $stem.pdf");
    await admin.post(`/api/latex/${id}/compile`);
    expect(await stored()).toBe(before - 1);

    // What points out of its folder is not taken for a PDF.
    await write(id, "main.tex", "ln -s /etc/passwd $stem.pdf");
    expect((await admin.post(`/api/latex/${id}/compile`)).json().compile).toMatchObject({ status: "error", pdf: null });
    expect((await admin.post(`/api/latex/${id}/compile`, { mainFile: "../../x.tex" })).statusCode).toBe(400);
    expect((await admin.post(`/api/latex/${id}/compile`, { mainFile: "missing.tex" })).statusCode).toBe(404);
  });

  it("stops what takes too long, one compilation at a time", async () => {
    const id = await make("Loop");
    await write(id, "main.tex", "echo '%PDF' > $stem.pdf; sleep 30");
    const first = admin.post(`/api/latex/${id}/compile`);
    await expect.poll(async () => (await admin.get(`/api/latex/${id}`)).json().compiling).toBe(true);
    expect((await admin.post(`/api/latex/${id}/compile`)).json().error).toBe("compiling");
    expect((await first).json().compile).toMatchObject({ status: "timeout", pdf: null });
  });

  it("says what to do without TeX Live", async () => {
    const config = { ...app.config, latex: { ...app.config.latex!, binDir: null } };
    const PATH = process.env.PATH;
    process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-empty-"));
    try {
      // Unless this computer has MacTeX, which is found without the PATH.
      if (!fs.existsSync("/Library/TeX/texbin/latexmk"))
        await expect(compileLatex(config, { compiler: "pdflatex", mainFile: "main.tex", files: [] })).rejects.toMatchObject({ statusCode: 503, code: "latex_missing" });
      await expect(compileLatex({ ...config, latex: { ...config.latex, dockerImage: "x" } }, { compiler: "pdflatex", mainFile: "main.tex", files: [] })).rejects.toMatchObject({ statusCode: 503, code: "latex_docker" });
    } finally {
      process.env.PATH = PATH;
    }
  });

  it.runIf(process.platform === "darwin")("keeps the server's files out of reach in the system's sandbox", async () => {
    const secret = path.join(app.config.dataDir, "secret.txt");
    fs.writeFileSync(secret, "s3cret");
    const outside = path.join(os.tmpdir(), `nootion-escape-${process.pid}`);
    const main = `read a < '${secret}'; echo "got:$a"; echo x > '${outside}'; /usr/bin/open -h && echo ran; echo '%PDF' > $stem.pdf; echo ok`;
    const run = await compileLatex(
      { ...app.config, latex: { ...app.config.latex!, unsandboxed: false, binDir: fakeTex() } },
      { compiler: "pdflatex", mainFile: "main.tex", files: [{ path: "main.tex", kind: "file", data: async () => main }] },
    );
    expect(run).toMatchObject({ status: "success" });
    expect(run.log).toContain("ok");
    expect(run.log).not.toContain("s3cret");
    expect(run.log).not.toMatch(/^ran$/m);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it("is open to agents", async () => {
    const id = await make("Agents");
    await app.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const connect = async (readOnly: boolean) => {
      const { token } = (await admin.post("/api/tokens", { name: "Robot", workspaceIds: [space], readOnly, expiresInDays: null })).json();
      const client = new McpClient({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
        return { error: res.isError === true, text: res.content[0]!.text };
      };
      return { client, call };
    };
    const { client, call } = await connect(false);
    expect((await call("latex_write_file", { pageId: id, path: "main.tex", content: "echo '%PDF' > $stem.pdf\n# one\n" })).error).toBe(false);
    expect((await call("latex_write_file", { pageId: id, path: "main.tex", replace: [{ old: "# one", new: "# two" }] })).error).toBe(false);
    expect((await call("latex_write_file", { pageId: id, path: "main.tex", replace: [{ old: "nope", new: "x" }] })).text).toContain("0 times");
    expect((await call("latex_write_file", { pageId: id, path: "fig/a.png", base64: "iVBORw==" })).error).toBe(false);
    expect((await call("latex_read_file", { pageId: id, path: "main.tex", fromLine: 2, toLine: 2 })).text).toMatch(/"version":3.*\n# two$/);
    expect(JSON.parse((await call("latex_list_files", { pageId: id })).text).files.map((f: { path: string }) => f.path)).toEqual(["fig", "fig/a.png", "main.tex"]);
    const compiled = JSON.parse((await call("latex_compile", { pageId: id })).text);
    expect(compiled).toMatchObject({ success: true, errors: [] });
    const url = /"(http[^"]+)"/.exec(compiled.pdf.command)![1]!.replace(/^https?:\/\/[^/]+/, base);
    expect(await (await fetch(url)).text()).toContain("%PDF");
    expect((await call("latex_write_file", { pageId: id, path: "fig/a.png", base64: "iVBORw==", baseVersion: 1 })).error).toBe(true);
    expect((await call("latex_delete_file", { pageId: id, path: "fig" })).error).toBe(false);
    expect((await call("latex_read_file", { pageId: id, path: "../x" })).error).toBe(true);
    expect((await admin.get(`/api/latex/${id}/history`)).json().versions[0]).toMatchObject({ agent: "Robot", change: "delete" });
    // Moved, set up, compiled with its log, and put back.
    const saved = JSON.parse((await call("latex_save_version", { pageId: id })).text);
    expect(saved).toMatchObject({ agent: "Robot", change: "manual" });
    expect(JSON.parse((await call("latex_move_file", { pageId: id, from: "main.tex", to: "src/paper.tex" })).text)).toMatchObject({ mainFile: "src/paper.tex" });
    await call("latex_write_file", { pageId: id, path: "other.tex", content: "echo hello-log; echo '%PDF' > $stem.pdf\n" });
    expect(JSON.parse((await call("latex_update_project", { pageId: id, compiler: "xelatex" })).text)).toEqual({ mainFile: "src/paper.tex", compiler: "xelatex" });
    expect((await call("latex_update_project", { pageId: id, mainFile: "gone.tex" })).error).toBe(true);
    expect((await call("latex_update_project", { pageId: id })).error).toBe(true);
    const again = JSON.parse((await call("latex_compile", { pageId: id, mainFile: "other.tex", compiler: "lualatex", log: true })).text);
    expect(again).toMatchObject({ success: true, mainFile: "other.tex" });
    expect(again.log).toContain("hello-log");
    expect(JSON.parse((await call("latex_list_files", { pageId: id })).text)).toMatchObject({ mainFile: "other.tex", compiler: "xelatex" });
    expect(JSON.parse((await call("latex_list_versions", { pageId: id })).text).map((v: { id: string }) => v.id)).toContain(saved.id);
    expect(JSON.parse((await call("latex_list_versions", { pageId: id, versionId: saved.id })).text).map((f: { path: string; status: string }) => [f.path, f.status])).toEqual([
      ["main.tex", "deleted"],
      ["other.tex", "added"],
      ["src/paper.tex", "added"],
    ]);
    expect(JSON.parse((await call("latex_list_versions", { pageId: id, versionId: saved.id, path: "other.tex" })).text)).toHaveLength(1);
    expect(JSON.parse((await call("latex_restore_version", { pageId: id, versionId: saved.id })).text)).toMatchObject({ mainFile: "main.tex", files: 1 });
    const made = JSON.parse((await call("create_page", { spaceId: space, title: "By an agent", latex: true })).text);
    expect((await call("read_page", { pageId: made.id })).text).toContain("latex_list_files");
    await client.close();

    // Read-only: no tool that writes, and the API refuses too.
    const reader = await connect(true);
    const names = (await reader.client.listTools()).tools.map((x) => x.name);
    expect(names).toContain("latex_read_file");
    expect((await reader.call("latex_list_versions", { pageId: id })).error).toBe(false);
    expect(names.filter((n) => n.startsWith("latex_")).sort()).toEqual(["latex_list_files", "latex_list_versions", "latex_read_file"]);
    for (const name of ["latex_write_file", "latex_delete_file", "latex_compile"]) expect((await reader.call(name, { pageId: id, path: "main.tex", content: "x" })).error).toBe(true);
    await reader.client.close();
  });

  it("syncs Yjs collaborative edits with REST writes, manual snapshots, and restore", async () => {
    const id = await make("Collab");
    await write(id, "main.tex", "\\section{One}\nHello world\n");

    // Manual snapshot records immediately even right after an edit.
    const snapRes = await admin.post(`/api/latex/${id}/history`, {});
    expect(snapRes.statusCode).toBe(200);
    const snap = snapRes.json().version;
    expect(snap.change).toBe("manual");

    // Open a live Yjs document for main.tex through Hocuspocus.
    const docName = latexCollabDocName(id, "main.tex");
    expect(parseLatexCollabDocName(docName)).toEqual({ pageId: id, path: "main.tex" });
    const conn = await app.collab.openDirectConnection(docName);
    try {
      expect(conn.document?.getText(LATEX_COLLAB_FIELD).toString()).toBe("\\section{One}\nHello world\n");

      // Edit via Yjs: GET /file sees the live collaborative text immediately.
      await conn.transact((doc) => {
        applyTextDiffToYText(doc.getText(LATEX_COLLAB_FIELD), "\\section{One}\nHello Yjs\n");
      });
      expect((await admin.get(`/api/latex/${id}/file?path=main.tex`)).json().file.content).toBe("\\section{One}\nHello Yjs\n");

      // External REST/MCP write pushes cleanly into the live Yjs document.
      await write(id, "main.tex", "\\section{Two}\nWritten by MCP\n");
      expect(conn.document?.getText(LATEX_COLLAB_FIELD).toString()).toBe("\\section{Two}\nWritten by MCP\n");

      // Restoring the manual snapshot syncs the restored text back into the live Yjs document.
      const restored = await admin.post(`/api/latex/${id}/history/${snap.id}/restore`, {});
      expect(restored.statusCode).toBe(200);
      expect(conn.document?.getText(LATEX_COLLAB_FIELD).toString()).toBe("\\section{One}\nHello world\n");
    } finally {
      await conn.disconnect();
    }
  });

  it("supports inline comments anchored to .tex lines on a LaTeX project", async () => {
    const id = await make("Review");
    const anchor = latexCommentAnchor("chapters/intro.tex", 10, 12);
    expect(parseLatexCommentAnchor(anchor)).toEqual({ path: "chapters/intro.tex", startLine: 10, endLine: 12 });

    const created = await admin.post(`/api/pages/${id}/comments`, {
      body: "Please clarify this theorem.",
      anchor,
      quote: "\\begin{theorem}",
    });
    expect(created.statusCode).toBe(200);
    const thread = created.json().thread;
    expect(thread.anchor).toEqual(anchor);
    expect(thread.quote).toBe("\\begin{theorem}");

    const replied = await admin.post(`/api/comments/threads/${thread.id}/replies`, { body: "Updated proof." });
    expect(replied.statusCode).toBe(200);
    expect(replied.json().thread.comments).toHaveLength(2);

    const resolved = await admin.post(`/api/comments/threads/${thread.id}/resolve`, { resolved: true });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json().thread.resolvedAt).toBeTruthy();
  });

  it("reuses persistent incremental cache, preserves unchanged mtime, auto-retries on cache error, and cleans up on deletion", async () => {
    const id = await make("Incremental");
    await write(id, "refs.bib", "@article{k, title={K}}\n");
    await write(id, "extra.tex", "extra\n");
    // First compile creates incremental artifacts (.aux, .bbl, .fdb_latexmk, .fls) and PDF.
    await write(
      id,
      "main.tex",
      `echo 'aux-v1' > $stem.aux
echo 'bbl-v1' > $stem.bbl
echo 'fdb-v1' > $stem.fdb_latexmk
echo 'fls-v1' > $stem.fls
echo '%PDF-1.5 v1' > $stem.pdf`,
    );
    const first = (await admin.post(`/api/latex/${id}/compile`)).json().compile;
    expect(first.status).toBe("success");

    const cacheDir = latexCacheDir(app.config.dataDir, id, "main.tex", "pdflatex");
    expect(fs.existsSync(path.join(cacheDir, "main.aux"))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, "main.bbl"))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, "main.fdb_latexmk"))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, "extra.tex"))).toBe(true);

    const bibPath = path.join(cacheDir, "refs.bib");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(bibPath, past, past);
    const bibMtimeBefore = fs.statSync(bibPath).mtimeMs;

    // Delete extra.tex, edit main.tex, leave refs.bib untouched:
    // - refs.bib mtime must stay unchanged
    // - extra.tex must be deleted from cache dir
    // - .aux/.bbl/.fdb_latexmk must still be present when latexmk runs
    await admin.delete(`/api/latex/${id}/file?path=extra.tex`);
    await write(
      id,
      "main.tex",
      `test -f $stem.aux && test -f $stem.bbl && test -f $stem.fdb_latexmk && echo 'INCREMENTAL_HIT' > $stem.log
echo '%PDF-1.5 v2' > $stem.pdf`,
    );
    const second = (await admin.post(`/api/latex/${id}/compile`)).json().compile;
    expect(second.status).toBe("success");
    const secondLog = (await admin.get(`/api/latex/${id}/compiles/${second.id}`)).json().log;
    expect(secondLog).toContain("INCREMENTAL_HIT");
    expect(fs.statSync(bibPath).mtimeMs).toBe(bibMtimeBefore);
    expect(fs.existsSync(path.join(cacheDir, "extra.tex"))).toBe(false);

    // Poisoned cache triggers automatic wipe + clean retry once.
    fs.writeFileSync(path.join(cacheDir, "main.aux"), "POISON");
    await write(
      id,
      "main.tex",
      `if [ -f $stem.aux ] && grep -q POISON $stem.aux; then echo 'bad aux'; exit 1; fi
echo 'CLEAN_RETRY_OK' > $stem.log
echo '%PDF-1.5 v3' > $stem.pdf`,
    );
    const retried = (await admin.post(`/api/latex/${id}/compile`)).json().compile;
    expect(retried.status).toBe("success");
    const retriedLog = (await admin.get(`/api/latex/${id}/compiles/${retried.id}`)).json().log;
    expect(retriedLog).toContain("CLEAN_RETRY_OK");

    // Permanent deletion removes the project's cache directory.
    await admin.delete(`/api/pages/${id}`);
    await admin.delete(`/api/pages/${id}/permanent`);
    expect(fs.existsSync(path.join(latexCacheRoot(app.config.dataDir), id))).toBe(false);

    // Orphan cache directory is removed by cleanOrphanFiles.
    const orphanDir = path.join(latexCacheRoot(app.config.dataDir), "orphan-page-id", "abc");
    fs.mkdirSync(orphanDir, { recursive: true });
    await cleanOrphanFiles(app.db, app.config.dataDir);
    expect(fs.existsSync(path.join(latexCacheRoot(app.config.dataDir), "orphan-page-id"))).toBe(false);
  });

  it.runIf(process.platform === "darwin")("keeps sandbox isolation intact when compiling inside persistent latex-cache", async () => {
    const secret = path.join(app.config.dataDir, "secret-cache.txt");
    fs.writeFileSync(secret, "top-s3cret");
    const outside = path.join(os.tmpdir(), `nootion-cache-escape-${process.pid}`);
    const pageId = "sandbox-cache-test";
    const main = `read a < '${secret}'; echo "got:$a"; echo x > '${outside}'; echo '%PDF' > $stem.pdf; echo sandbox-ok`;
    try {
      const run = await compileLatex(
        { ...app.config, latex: { ...app.config.latex!, unsandboxed: false, binDir: fakeTex() } },
        { pageId, compiler: "pdflatex", mainFile: "main.tex", files: [{ path: "main.tex", kind: "file", data: async () => main }] },
      );
      expect(run).toMatchObject({ status: "success" });
      expect(run.log).toContain("sandbox-ok");
      expect(run.log).not.toContain("top-s3cret");
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      fs.rmSync(path.join(latexCacheRoot(app.config.dataDir), pageId), { recursive: true, force: true });
    }
  });

  it("exposes read-only public link access and rate-limited compilation for LaTeX projects without allowing writes", async () => {
    const id = await make("Public Paper");
    const mainTex = [
      "\\documentclass{article}",
      "\\begin{document}",
      "Hello public paper.",
      "\\end{document}",
      "echo 'PUBLIC_COMPILE_OK' > $stem.log",
      "echo '%PDF-1.5 public' > $stem.pdf",
    ].join("\n");
    await write(id, "main.tex", mainTex);
    await write(id, "chapters/intro.tex", "\\section{Intro}\nChild chapter without documentclass.");
    await write(id, "acl.sty", "% style file");

    const linkRes = await admin.put(`/api/pages/${id}/public-link`, { includeSubpages: false });
    expect(linkRes.statusCode).toBe(200);
    const token = linkRes.json().link.token as string;

    // Unauthenticated visitor can read public page metadata, project tree, and file contents.
    const rootRes = await app.inject({ method: "GET", url: `/api/public/${token}` });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.json().root.kind).toBe("latex");

    const projectRes = await app.inject({ method: "GET", url: `/api/public/${token}/latex/${id}` });
    expect(projectRes.statusCode).toBe(200);
    expect(projectRes.json().files.map((f: { path: string }) => f.path)).toContain("main.tex");

    const fileRes = await app.inject({ method: "GET", url: `/api/public/${token}/latex/${id}/file?path=main.tex` });
    expect(fileRes.statusCode).toBe(200);
    expect(fileRes.json().file.content).toContain("Hello public paper.");

    // Compiling non-.tex or missing-\documentclass files is rejected explicitly.
    const styCompile = await app.inject({
      method: "POST",
      url: `/api/public/${token}/latex/${id}/compile`,
      payload: { mainFile: "acl.sty" },
    });
    expect(styCompile.statusCode).toBe(400);
    expect(["invalid_input", "not_tex"]).toContain(styCompile.json().error);

    const childCompile = await app.inject({
      method: "POST",
      url: `/api/public/${token}/latex/${id}/compile`,
      payload: { mainFile: "chapters/intro.tex" },
    });
    expect(childCompile.statusCode).toBe(400);
    expect(childCompile.json().error).toBe("missing_documentclass");

    // Compiling a valid main .tex works, uses the project's configured compiler, and never mutates settings.
    const okCompile = await app.inject({
      method: "POST",
      url: `/api/public/${token}/latex/${id}/compile`,
      payload: { mainFile: "main.tex", compiler: "xelatex" },
    });
    expect(okCompile.statusCode).toBe(200);
    const compile = okCompile.json().compile;
    expect(compile.status).toBe("success");
    expect(compile.compiler).toBe("pdflatex");
    expect(compile.pdf.url).toContain(`/api/public/${token}/latex/${id}/pdf`);

    const pdfRes = await app.inject({ method: "GET", url: `/api/public/${token}/latex/${id}/pdf` });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.body).toContain("%PDF-1.5 public");

    const logRes = await app.inject({ method: "GET", url: `/api/public/${token}/latex/${id}/compiles/${compile.id}` });
    expect(logRes.statusCode).toBe(200);
    expect(logRes.json().log).toContain("PUBLIC_COMPILE_OK");

    // Project settings were not modified by visitor's compiler parameter.
    const afterProject = (await admin.get(`/api/latex/${id}`)).json().project;
    expect(afterProject.compiler).toBe("pdflatex");

    // Visitors cannot mutate, delete, upload, or patch via public or private routes.
    expect((await app.inject({ method: "PUT", url: `/api/public/${token}/latex/${id}/file`, payload: { path: "main.tex", content: "hacked" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/api/public/${token}/latex/${id}/file?path=main.tex` })).statusCode).toBe(404);
    expect((await app.inject({ method: "PATCH", url: `/api/public/${token}/latex/${id}`, payload: { compiler: "xelatex" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "PUT", url: `/api/latex/${id}/file`, payload: { path: "main.tex", content: "hacked" } })).statusCode).toBe(401);

    // Revoking public link immediately blocks further access.
    await admin.delete(`/api/pages/${id}/public-link`);
    expect((await app.inject({ method: "GET", url: `/api/public/${token}/latex/${id}` })).statusCode).toBe(404);
  });
});
