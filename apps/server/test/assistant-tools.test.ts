import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
// @ts-expect-error plain JavaScript plugin
import { MAX_STEPS, activate, callsIn, shownUpTo, withoutThoughts } from "../plugins/assistant/server.js";

let app: FastifyInstance;
let boris: Client;
let ws: string;
let page: string;
let bugs: string;
let fake: http.Server;
let base: string;
let received: { url: string; body: any }[];
/** What the model answers, one per request: its text, its calls, or a refusal. */
type Turn = { text?: string; calls?: { name: string; args: unknown }[]; status?: number };
let script: (body: any, n: number) => Turn;

const A = "/api/plugins/assistant";

/** The same turn as each kind of service writes it. */
function write(res: http.ServerResponse, url: string, turn: Turn) {
  if (turn.status) return void res.writeHead(turn.status, { "content-type": "application/json" }).end('{"error":{"message":"tools are not supported"}}');
  res.writeHead(200, { "content-type": "text/event-stream" });
  const calls = turn.calls ?? [];
  if (url.endsWith("/api/chat")) {
    if (turn.text) res.write(`${JSON.stringify({ message: { content: turn.text } })}\n`);
    if (calls.length) res.write(`${JSON.stringify({ message: { content: "", tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: c.args } })) } })}\n`);
    return void res.end(`${JSON.stringify({ done: true, done_reason: "stop" })}\n`);
  }
  const data = (x: unknown) => res.write(`data: ${JSON.stringify(x)}\n\n`);
  if (url.endsWith("/messages")) {
    data({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
    data({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hmm" } });
    data({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } });
    data({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
    if (turn.text) data({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: turn.text } });
    calls.forEach((c, i) => {
      const json = JSON.stringify(c.args);
      data({ type: "content_block_start", index: i + 2, content_block: { type: "tool_use", id: `tu_${i}`, name: c.name, input: {} } });
      data({ type: "content_block_delta", index: i + 2, delta: { type: "input_json_delta", partial_json: json.slice(0, 5) } });
      data({ type: "content_block_delta", index: i + 2, delta: { type: "input_json_delta", partial_json: json.slice(5) } });
    });
    data({ type: "message_delta", delta: { stop_reason: calls.length ? "tool_use" : "end_turn" } });
    data({ type: "message_stop" });
    return void res.end();
  }
  // Cut in small pieces, as they come.
  for (const piece of (turn.text ?? "").match(/[\s\S]{1,7}/g) ?? []) data({ choices: [{ delta: { content: piece } }] });
  calls.forEach((c, index) => {
    const json = JSON.stringify(c.args);
    data({ choices: [{ delta: { tool_calls: [{ index, id: `c${index}`, function: { name: c.name, arguments: "" } }] } }] });
    data({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: json.slice(0, 4) } }] } }] });
    data({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: json.slice(4) } }] } }] });
  });
  data({ choices: [{ delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] });
  res.end("data: [DONE]\n\n");
}

beforeEach(async () => {
  received = [];
  fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      if (body) received.push({ url: req.url ?? "", body });
      write(res, req.url ?? "", script(body, received.length));
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  app = await makeApp();
  boris = await setupAdmin(app);
  ws = await boris.personalWorkspace();
  page = await boris.createPage(ws, "ClusterPilot");
  const res = await boris.post("/api/databases", { workspaceId: ws, parentId: page, title: "Bug 记录" });
  bugs = res.json().database.id;
  await boris.post(`/api/databases/${bugs}/properties`, { name: "状态", type: "select", config: { options: [{ id: "o1", name: "待处理", color: "red" }] } });
  await boris.post(`/api/databases/${bugs}/properties`, { name: "日期", type: "date" });
});

afterEach(async () => {
  await app.close();
  await new Promise((resolve) => fake.close(resolve));
});

const enable = (values: Record<string, unknown> = {}) =>
  boris.patch("/api/admin/plugins/assistant", { enabled: true, values: { provider: "openai", address: `${base}/v1`, apiKey: "k", ...values } });

/** Asks in the chat: the text that stays, and what was told beside it. */
async function chat(question: string, extra: Record<string, unknown> = {}) {
  const res = await boris.post(`${A}/chat`, { pageId: page, title: "ClusterPilot", text: "", content: [], timeZone: "Asia/Shanghai", messages: [{ role: "user", content: question }], ...extra });
  expect(res.statusCode, res.body).toBe(200);
  const events: any[] = [];
  let text = "";
  for (const part of res.body.split(/(\u0002[^\u0003]*\u0003)/)) {
    if (!part.startsWith("\u0002")) text += part;
    else {
      const e = JSON.parse(part.slice(1, -1));
      if (e.clear) text = "";
      events.push(e);
    }
  }
  return { text, events, acts: events.filter((e) => e.act).map((e) => e.act) };
}
const rows = async () => (await boris.post(`/api/databases/${bugs}/query`, {})).json();
const lastResult = (body: any) => String(body.messages.at(-1).content);

describe("the assistant's tools", () => {
  const addRow = async () => {
    const title = (await boris.get(`/api/databases/${bugs}`)).json().database.properties.find((p: any) => p.type === "title").name;
    return { name: "add_database_row", args: { databaseId: bugs, values: { [title]: "单卡时底部空白太多", 状态: "待处理" }, markdown: "和多卡不一样" } };
  };

  it("adds a row to a database inside the page, which can be taken back", async () => {
    await enable();
    const call = await addRow();
    script = (_b, n) => (n === 1 ? { text: "我看一下…", calls: [{ name: "get_database", args: { databaseId: bugs } }] } : n === 2 ? { calls: [call] } : { text: "已记录。" });
    const { text, acts, events } = await chat("在 bug 记录里新增一条");
    expect(text).toBe("已记录。");
    expect(events.filter((e) => e.step).map((e) => [e.step, e.write])).toEqual([["get_database", false], ["add_database_row", true]]);
    const { rows: list } = await rows();
    expect(list).toHaveLength(1);
    expect(list[0].title).toBe("单卡时底部空白太多");
    expect(acts).toEqual([{ kind: "made", id: list[0].id, databaseId: bugs, title: "单卡时底部空白太多" }]);

    // It knew of the database, of the day, and had its tools; not those that delete or push to GitHub.
    const first = received[0]!.body;
    expect(first.messages.at(-1).content).toContain(`- Bug 记录 (id: ${bugs}), inside the open page`);
    expect(first.messages.at(-1).content).toMatch(/<now>\w+ \d{4}-\d\d-\d\dT\d\d:\d\d \(Asia\/Shanghai\)/);
    const names = first.tools.map((t: any) => t.function.name);
    expect(names).toEqual(expect.arrayContaining(["search", "read_page", "update_database_row", "add_task", "list_agenda", "delete_page"]));
    expect(names).not.toEqual(expect.arrayContaining(["trash_page"]));
    expect(names).not.toContain("update_github_file");
    // The calls and their results go back as the service wants them.
    const second = received[1]!.body.messages;
    expect(second.at(-2)).toMatchObject({ role: "assistant", tool_calls: [{ type: "function", function: { name: "get_database" } }] });
    expect(second.at(-1)).toMatchObject({ role: "tool", tool_call_id: second.at(-2).tool_calls[0].id });
    expect(second.at(-1).content).toContain("待处理");
    // One question, one use.
    expect((await boris.get(`${A}/info`)).json().used).toBe(1);

    expect((await boris.post(`${A}/trash-pages`, { ids: [acts[0].id] })).statusCode).toBe(200);
    expect((await rows()).rows).toHaveLength(0);
    expect((await boris.post(`${A}/restore-pages`, { ids: [acts[0].id] })).statusCode).toBe(200);
    expect((await rows()).rows).toHaveLength(1);
  });

  it("changes a row, and puts it back as it was", async () => {
    await enable();
    const made = await addRow();
    const rowId = (await boris.post(`/api/databases/${bugs}/rows`, { title: "Vieux", values: {} })).json().row.id;
    script = (_b, n) => (n === 1 ? { calls: [{ name: "update_database_row", args: { databaseId: bugs, rowId, values: made.args.values } }] } : { text: "好了。" });
    const { acts } = await chat("改一下");
    expect(acts).toHaveLength(1);
    const now = (await rows()).rows[0];
    expect(now.title).toBe("单卡时底部空白太多");
    const undone = await boris.post(`${A}/undo-row`, { databaseId: bugs, rowId, values: acts[0].before });
    expect(undone.statusCode, undone.body).toBe(200);
    const back = (await rows()).rows[0];
    expect(back.title).toBe("Vieux");
    expect(JSON.stringify(back.values)).not.toContain("o1");
    await boris.post(`${A}/undo-row`, { databaseId: bugs, rowId, values: undone.json().before });
    expect((await rows()).rows[0]).toMatchObject({ title: now.title, values: now.values });
  });

  it("works with a service that refuses tools: calls written in the text, never shown", async () => {
    await enable();
    const { args } = await addRow();
    script = (body) => {
      if (body.tools) return { status: 400 };
      const n = received.filter((r) => !r.body.tools).length;
      if (n === 1) return { text: `<tool_call> <function=read-page id="${bugs}" /> </tool_call>` };
      if (n === 2)
        return {
          text: `好的，我来加。\n<tool_call>\n<function=add_database_row>\n<parameter=databaseId>\n${bugs}\n</parameter>\n<parameter=values>\n${JSON.stringify(args.values)}\n</parameter>\n</function>\n</tool_call>`,
        };
      return { text: "已添加。" };
    };
    const { text, acts } = await chat("在这里怎么会没有bug的字页面或者数据库呢");
    expect(text).toBe("已添加。");
    expect(acts).toHaveLength(1);
    const plain = received.filter((r) => !r.body.tools);
    expect(plain[0]!.body.messages[0].content).toContain("add_database_row: ");
    // A database read as a page: its columns.
    expect(lastResult(plain[1]!.body)).toMatch(/^<tool_response name="read_page">[\s\S]*待处理/);
    // The next question isn't refused first.
    received = [];
    script = (body) => (body.tools ? { status: 400 } : { text: "Oui." });
    await chat("Encore ?");
    expect(received).toHaveLength(1);
  });

  it("tells the model what a tool refused, and lets it correct the call", async () => {
    await enable();
    const good = await addRow();
    const turns: Turn[] = [
      { calls: [{ name: "add_database_row", args: { databaseId: bugs, values: { Nope: "x" } } }] },
      { calls: [{ name: "made_up", args: {} }] },
      { calls: [good] },
      { text: "ok" },
    ];
    script = (_b, n) => turns[n - 1]!;
    const { acts } = await chat("新增");
    expect(lastResult(received[1]!.body)).toContain("Nope");
    expect(lastResult(received[2]!.body)).toContain('no tool "made_up"');
    expect(acts).toHaveLength(1);
    expect(received).toHaveLength(4);
  });

  it("looks after to-dos and the schedule", async () => {
    await enable();
    const row = (await boris.post(`/api/databases/${bugs}/rows`, { title: "评审会", values: {} })).json().row.id;
    const dateId = (await boris.get(`/api/databases/${bugs}`)).json().database.properties.find((p: any) => p.type === "date").id;
    await boris.patch(`/api/databases/${bugs}/rows/${row}`, { values: { [dateId]: { start: "2026-12-30T10:00", end: null } } });
    script = (_b, n) =>
      n === 1
        ? { calls: [{ name: "add_task", args: { text: "交周报", date: "2026-12-29T09:00", remindMinutesBefore: 30 } }, { name: "add_task", args: { text: "买票", pageId: page } }] }
        : n === 2
          ? { calls: [{ name: "list_agenda", args: { from: "2026-12-28", to: "2026-12-31" } }] }
          : { text: "安排好了。" };
    const { acts } = await chat("帮我安排");
    expect(acts.map((a) => [a.kind, a.note])).toEqual([["changed", "交周报"], ["changed", "买票"]]);
    const agenda = JSON.parse(received[2]!.body.messages.at(-1).content);
    expect(agenda.map((x: any) => [x.kind, x.title, x.start])).toEqual([["task", "交周报", "2026-12-29T09:00"], ["row", "评审会", "2026-12-30T10:00"]]);
    // 9:00 in Shanghai, half an hour before.
    const { reminders } = (await boris.get("/api/reminders")).json();
    expect(reminders[0].remindAt).toBe("2026-12-29T00:30:00.000Z");

    // Moved to another day, its reminder with it; then checked.
    const { pageId, key } = agenda[0];
    received = [];
    script = (_b, n) =>
      n === 1
        ? { calls: [{ name: "update_task", args: { pageId, key, text: "交周报", date: "2026-12-30T15:00", newText: "交年报" } }] }
        : { text: "改好了。" };
    const moved = await chat("改到周三下午三点");
    expect(moved.acts).toEqual([expect.objectContaining({ kind: "changed", id: pageId, undoId: expect.any(String) })]);
    expect((await boris.get("/api/reminders")).json().reminders[0].remindAt).toBe("2026-12-30T06:30:00.000Z");
    const task = (await boris.get("/api/tasks")).json().tasks.find((x: any) => x.pageId === pageId);
    expect(task).toMatchObject({ text: "交年报", date: "2026-12-30T15:00" });
    received = [];
    script = (_b, n) => (n === 1 ? { calls: [{ name: "update_task", args: { pageId, key: task.key, text: task.text, checked: true } }] } : { text: "完成。" });
    await chat("完成了");
    expect((await boris.get("/api/tasks")).json().tasks.some((x: any) => x.pageId === pageId)).toBe(false);
  });

  it("puts the pictures of the conversation in a row's file column, which can be taken back", async () => {
    await enable();
    const png = (x: string) => `data:image/png;base64,${Buffer.from(x).toString("base64")}`;
    const col = (await boris.post(`/api/databases/${bugs}/properties`, { name: "截图", type: "file" })).json().property.id;
    const row = (await boris.post(`/api/databases/${bugs}/rows`, { title: "Bug", values: {} })).json().row.id;
    const messages = [
      { role: "user", content: "看", images: [png("one")] },
      { role: "assistant", content: "好" },
      { role: "user", content: "放进截图", images: [png("two"), png("three")] },
    ];
    script = (_b, n) => (n === 1 ? { calls: [{ name: "attach_pictures", args: { databaseId: bugs, rowId: row } }] } : { text: "好了。" });
    const { acts } = await chat("", { messages });
    const files = async () => (await rows()).rows[0].values[col] ?? null;
    const two = (await files()) as { id: string; name: string }[];
    expect(two.map((f) => /^image-\d{8}-\d{6}-\d\.png$/.test(f.name))).toEqual([true, true]);
    expect((await boris.get(`/api/attachments/${two[1]!.id}`)).body).toBe("three");
    expect(acts).toEqual([{ kind: "changed", id: row, databaseId: bugs, title: "Bug", before: { [col]: null } }]);

    // An earlier one, by its number, after those there.
    received = [];
    script = (_b, n) => (n === 1 ? { calls: [{ name: "attach_pictures", args: { databaseId: bugs, rowId: row, column: "截图", pictures: [1] } }] } : { text: "好了。" });
    await chat("", { messages });
    const three = (await files()) as { id: string }[];
    expect(three).toHaveLength(3);
    expect((await boris.get(`/api/attachments/${three[2]!.id}`)).body).toBe("one");

    expect((await boris.post(`${A}/undo-row`, { databaseId: bugs, rowId: row, values: acts[0].before })).statusCode).toBe(200);
    expect(await files()).toBeNull();

    // Without pictures, there is no such tool.
    received = [];
    script = () => ({ text: "你好" });
    await chat("你好");
    expect(received[0]!.body.tools.map((t: any) => t.function.name)).not.toContain("attach_pictures");
  });

  it("answers about an open database, without offering to rewrite it", async () => {
    await enable();
    script = () => ({ text: "空的。" });
    await chat("有什么？", { pageId: bugs, title: "Bug 记录" });
    const said = JSON.stringify(received[0]!.body.messages);
    expect(said).toContain("The open page is a database");
    expect(said).not.toContain("<page-edit>");
  });

  it("asks before deleting, and only shows it at the end", async () => {
    await enable();
    const row = (await boris.post(`/api/databases/${bugs}/rows`, { title: "Doublon", values: {} })).json().row.id;
    script = (_b, n) => (n === 1 ? { calls: [{ name: "delete_page", args: { pageId: row } }] } : n === 2 ? { calls: [{ name: "list_tasks", args: {} }] } : { text: "请确认。" });
    const { text } = await chat("删掉重复的");
    expect(text).toBe(`请确认。\n<delete-page id="${row}" title="Doublon"/>\n`);
    expect((await rows()).rows).toHaveLength(1);
  });

  it("speaks Anthropic's way, its thinking sent back with the results", async () => {
    // Its address isn't a setting: the plugin alone, with a server that answers as Anthropic does.
    const routes = new Map<string, (r: any) => any>();
    const sent: any[] = [];
    const turns: Turn[] = [{ text: "Voyons.", calls: [{ name: "get_database", args: { databaseId: "d1" } }] }, { text: "Voilà." }];
    activate({
      settings: { provider: "anthropic", apiKey: "k", model: "claude-opus-5-5" },
      dataDir: tmpdir(),
      log: { info: () => {}, warn: () => {} },
      locale: () => "fr",
      HttpError: Error,
      digestNote: () => {},
      userSecrets: { get: () => null, set: () => {} },
      markdown: () => [],
      toMarkdown: () => "",
      pages: { role: () => "viewer" },
      request: async () => ({ page: { id: "p1", title: "P", kind: "page", workspaceId: "w" }, pages: [] }),
      route: (_m: string, path: string, run: (r: any) => any) => routes.set(path, run),
      stream: (x: unknown) => x,
      tools: () => [{ name: "get_database", description: "", inputSchema: { type: "object", properties: {} }, readOnly: true, run: async () => ({ text: "待处理", error: false }) }, { name: "read_page", inputSchema: {} }],
      net: {
        request: async (_url: string, { body }: { body: string }) => {
          sent.push(JSON.parse(body));
          let out = "";
          write({ writeHead: () => {}, write: (x: string) => (out += x), end: () => {} } as never, "/v1/messages", turns[sent.length - 1]!);
          return { ok: true, status: 200, stream: Readable.from([Buffer.from(out)]) };
        },
      },
    });
    const stream = await routes.get("/chat")!({ user: { id: "u", role: "member", name: "U" }, body: { pageId: "p1", text: "", content: [], messages: [{ role: "user", content: "Quelles colonnes ?" }] } });
    let all = "";
    for await (const chunk of stream) all += chunk;
    expect(all.endsWith("Voilà.")).toBe(true);
    expect(sent[0].tools[0]).toMatchObject({ name: "get_database", input_schema: { type: "object" } });
    const [said, results] = sent[1].messages.slice(-2);
    expect(said.content).toEqual([
      { type: "thinking", thinking: "Hmm", signature: "sig" },
      { type: "text", text: "Voyons." },
      { type: "tool_use", id: "tu_0", name: "get_database", input: { databaseId: "d1" } },
    ]);
    expect(results).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "tu_0", content: "待处理" }] });
  });

  it("speaks Ollama's way", async () => {
    await enable({ provider: "ollama", address: base, model: "qwen3" });
    script = (_b, n) => (n === 1 ? { calls: [{ name: "get_database", args: { databaseId: bugs } }] } : { text: "Voilà." });
    expect((await chat("Quelles colonnes ?")).text).toBe("Voilà.");
    expect(received[1]!.body.messages.at(-2).tool_calls).toEqual([{ function: { name: "get_database", arguments: { databaseId: bugs } } }]);
    expect(received[1]!.body.messages.at(-1)).toMatchObject({ role: "tool", tool_name: "get_database" });
  });

  it("stops after a number of rounds, the last one without tools", async () => {
    await enable();
    script = (body) => (body.tool_choice === "none" ? { text: "Assez." } : { calls: [{ name: "list_spaces", args: {} }] });
    expect((await chat("Boucle")).text).toBe("Assez.");
    expect(received).toHaveLength(MAX_STEPS + 1);
  });

  it("acts with the person's own rights", async () => {
    await enable();
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "password-alice-1" });
    const mine = await alice.createPage(await alice.personalWorkspace(), "À moi");
    script = (_b, n) => (n === 1 ? { calls: [{ name: "query_database", args: { databaseId: bugs } }, { name: "read_page", args: { pageId: page } }] } : { text: "Non." });
    const res = await alice.post(`${A}/chat`, { pageId: mine, title: "À moi", text: "", content: [], messages: [{ role: "user", content: "Les bugs de Boris ?" }] });
    expect(res.statusCode).toBe(200);
    const said = JSON.stringify(received[1]!.body.messages);
    expect(said).not.toContain("待处理");
    expect(JSON.stringify(received[0]!.body.messages)).not.toContain("Bug 记录");
  });
});

describe("calls written in an answer", () => {
  it("reads the ways models write them", () => {
    expect(callsIn('Je cherche.\n<tool_call>{"name": "search", "arguments": {"query": "a}b"}}</tool_call>')).toEqual({
      calls: [{ name: "search", args: { query: "a}b" } }],
      rest: "Je cherche.",
    });
    expect(callsIn('<tool_call> <function=read-page id="x1" /> </tool_call>').calls).toEqual([{ name: "read_page", args: { id: "x1" } }]);
    expect(callsIn('<read-page id="x1"/>').calls).toEqual([{ name: "read_page", args: { id: "x1" } }]);
    expect(callsIn('<function="add-task">\n<parameter="text">\nA\nB\n</parameter>\n<parameter=date>2026-12-31').calls).toEqual([
      { name: "add_task", args: { text: "A\nB", date: "2026-12-31" } },
    ]);
    expect(callsIn("<tool_call>{oops}</tool_call>").calls).toEqual([{ name: "", args: {} }]);
  });

  it("leaves the chat's own tags, and the pages it writes, as they are", () => {
    const ask = "<tool_call><function=ask-user><parameter=q>Lequel ?</parameter></function></tool_call>";
    expect(callsIn(ask)).toEqual({ calls: [], rest: ask });
    const edit = '<page-edit>\nÉcrire <tool_call>{"name":"x"}</tool_call>\n</page-edit>';
    expect(callsIn(edit)).toEqual({ calls: [], rest: edit });
    expect(shownUpTo(edit)).toBe(edit.length);
  });

  it("shows nothing of a call being written, nor of its thinking", () => {
    expect(shownUpTo("Voyons <tool")).toBe(7);
    expect(shownUpTo("Voyons <b")).toBe(9);
    expect(shownUpTo("a <tool_call>{")).toBe(2);
    expect(withoutThoughts("<thi")).toBe("");
    expect(withoutThoughts("<think>non")).toBe("");
    expect(withoutThoughts("<think>non</think>\n\nOui")).toBe("Oui");
  });
});
