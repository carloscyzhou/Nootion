import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
// @ts-expect-error plain JavaScript plugin
import { ERROR_MARK, PROBE_MS, RETRY_PRIMARY_MS, chunks, events, instructions } from "../plugins/assistant/server.js";

let app: FastifyInstance;
let boris: Client;
let page: string;
let fake: http.Server;
let base: string;
/** What the fake model received, and how it answers next. */
let received: { url: string; headers: http.IncomingHttpHeaders; body: any }[];
let reply: (req: http.IncomingMessage, res: http.ServerResponse, body: any) => void;

const A = "/api/plugins/assistant";

const openAiChunks = (parts: string[], finish = "stop") => [
  ...parts.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p }, finish_reason: null }] })}\n\n`),
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n`,
  "data: [DONE]\n\n",
];

beforeEach(async () => {
  received = [];
  reply = (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const c of openAiChunks(["Un ", "résumé", " court."])) res.write(c);
    res.end();
  };
  fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      received.push({ url: req.url ?? "", headers: req.headers, body });
      reply(req, res, body);
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  app = await makeApp();
  boris = await setupAdmin(app);
  page = await boris.createPage(await boris.personalWorkspace(), "Notes");
});

afterEach(async () => {
  await app.close();
  await new Promise((resolve) => fake.close(resolve));
});

/** The pages and the question sent, without what is said of the time and of what is around the page. */
const asked = (content: string) => content.replace(/<(open-page|databases|now)\b[^>]*>[\s\S]*?<\/\1>\n\n/g, "");

const enable = (values: Record<string, unknown>) => boris.patch("/api/admin/plugins/assistant", { enabled: true, values });

describe("AI assistant plugin", () => {
  it("is off until an administrator turns it on, and says where the text goes", async () => {
    expect((await boris.get(`${A}/info`)).statusCode).toBe(404);
    const plugins = (await boris.get("/api/admin/plugins")).json().plugins;
    expect(plugins.find((p: { id: string }) => p.id === "assistant")).toMatchObject({ enabled: false, name: "Assistant IA" });

    expect((await enable({})).statusCode).toBe(200);
    expect((await boris.get(`${A}/info`)).json()).toMatchObject({
      available: true,
      configured: false,
      provider: "Anthropic",
      model: "claude-opus-5-5",
      host: "api.anthropic.com",
      local: false,
    });
    const run = await boris.post(`${A}/run`, { action: "summarize", text: "Bonjour", pageId: page });
    expect(run.statusCode).toBe(409);
    expect(run.json().message).toContain("Administration › Plugins");

    await enable({ provider: "mistral", apiKey: "sk-test", model: "mistral-large-latest", dailyLimit: 20 });
    expect((await boris.get(`${A}/info`)).json()).toMatchObject({
      configured: true,
      provider: "Mistral AI",
      model: "mistral-large-latest",
      host: "api.mistral.ai",
      limit: 20,
      used: 0,
    });
    // The key never goes back to the browser.
    expect(JSON.stringify((await boris.get("/api/admin/plugins")).json())).not.toContain("sk-test");
  });

  it("streams the answer of an OpenAI-compatible server on the local network", async () => {
    await enable({ provider: "openai", address: `${base}/v1/`, apiKey: "sk-local" });
    expect((await boris.get(`${A}/info`)).json()).toMatchObject({ configured: true, local: true, host: base.slice(7), model: "gpt-5-mini" });
    const res = await boris.post(`${A}/run`, { action: "summarize", text: "Un long texte à résumer.", pageId: page });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toBe("Un résumé court.");
    expect(received).toHaveLength(1);
    expect(received[0]!.url).toBe("/v1/chat/completions");
    expect(received[0]!.headers.authorization).toBe("Bearer sk-local");
    const { body } = received[0]!;
    expect(body).toMatchObject({ model: "gpt-5-mini", stream: true });
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[1].content).toContain("<passage>\nUn long texte à résumer.\n</passage>");
    expect(body.messages[1].content).toContain("Summarise the passage");
    expect((await boris.get(`${A}/info`)).json().used).toBe(1);
  });

  it("turns to the backup service while the main one is down, and back once it answers", async () => {
    let mainDown = true;
    reply = (req, res) => {
      if (req.url!.startsWith("/main/") && mainDown) return void res.writeHead(503).end("overloaded");
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of openAiChunks([req.url!.startsWith("/main/") ? "main" : "backup"])) res.write(c);
      res.end();
    };
    await enable({ provider: "openai", address: `${base}/main`, backupProvider: "openai", backupAddress: `${base}/spare`, backupModel: "spare-model" });
    const ask = async () => (await boris.post(`${A}/run`, { action: "summarize", text: "Texte.", pageId: page })).body;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(await ask()).toBe("backup");
      expect(received.map((r) => r.url)).toEqual(["/main/chat/completions", "/spare/chat/completions"]);
      expect(received[1]!.body.model).toBe("spare-model");
      // Meanwhile, straight to the backup.
      expect(await ask()).toBe("backup");
      expect(received).toHaveLength(3);
      // Two minutes later the main service is tried again, and kept.
      mainDown = false;
      vi.setSystemTime(Date.now() + RETRY_PRIMARY_MS);
      expect(await ask()).toBe("main");
      expect(await ask()).toBe("main");
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns to the backup for any failure of the main service, an error in its first answer included", async () => {
    let main = (res: http.ServerResponse) => void res.writeHead(401).end('{"error":{"message":"invalid key"}}');
    reply = (req, res) => {
      if (req.url!.startsWith("/main/")) return main(res);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of openAiChunks(["backup"])) res.write(c);
      res.end();
    };
    await enable({ provider: "openai", address: `${base}/main`, backupProvider: "openai", backupAddress: `${base}/spare` });
    const ask = async () => (await boris.post(`${A}/run`, { action: "summarize", text: "Texte.", pageId: page })).body;
    expect(await ask()).toBe("backup");
    // A service that says yes, then fails at once.
    main = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ error: { message: "quota exceeded" } })}\n\n`);
    };
    await enable({ provider: "openai", address: `${base}/main`, backupProvider: "openai", backupAddress: `${base}/spare`, model: "m2" });
    expect(await ask()).toBe("backup");
  });

  it("takes the main service back as soon as it answers again", async () => {
    let mainDown = true;
    reply = (req, res) => {
      if (req.url === "/main/models") return void (mainDown ? res.writeHead(503).end() : res.writeHead(200).end('{"data":[{"id":"m"}]}'));
      if (req.url!.startsWith("/main/") && mainDown) return void res.writeHead(503).end("overloaded");
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of openAiChunks([req.url!.startsWith("/main/") ? "main" : "backup"])) res.write(c);
      res.end();
    };
    await enable({ provider: "openai", address: `${base}/main`, backupProvider: "openai", backupAddress: `${base}/spare` });
    const ask = async () => (await boris.post(`${A}/run`, { action: "summarize", text: "Texte.", pageId: page })).body;
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      expect(await ask()).toBe("backup");
      mainDown = false;
      const probes = received.length;
      await vi.advanceTimersByTimeAsync(PROBE_MS);
      await vi.waitFor(() => expect(received.length).toBe(probes + 1));
      await new Promise((r) => setImmediate(r));
      await vi.waitFor(async () => expect(await ask()).toBe("main"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists the backup service's models for the administrator's form", async () => {
    reply = (req, res) => void res.writeHead(200).end(JSON.stringify({ data: [{ id: req.url!.startsWith("/spare/") ? "spare-b" : "x" }, { id: "spare-a" }] }));
    await enable({ provider: "openai", address: `${base}/main` });
    const res = await boris.post(`${A}/backup-models`, { values: { backupProvider: "openai", backupAddress: `${base}/spare` } });
    expect(res.json().values).toEqual(["spare-a", "spare-b"]);
    expect((await boris.post(`${A}/backup-models`, { values: { backupProvider: "none" } })).json().values).toEqual([]);
  });

  it("asks a local Ollama model, line by line", async () => {
    reply = (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(JSON.stringify({ message: { content: "Hello" } }) + "\n");
      res.write(JSON.stringify({ message: { content: " world" } }) + "\n" + JSON.stringify({ done: true, done_reason: "stop" }) + "\n");
      res.end();
    };
    await enable({ provider: "ollama", address: base, model: "mistral-nemo" });
    const info = (await boris.get(`${A}/info`)).json();
    expect(info).toMatchObject({ configured: true, provider: "Ollama", local: true, model: "mistral-nemo" });
    const res = await boris.post(`${A}/run`, { action: "translate", language: "English", text: "Bonjour le monde", pageId: page });
    expect(res.body).toBe("Hello world");
    expect(received[0]!.url).toBe("/api/chat");
    expect(received[0]!.body.messages[1].content).toContain("Translate the passage into English.");
  });

  it("checks the request before sending anything", async () => {
    await enable({ provider: "openai", address: base, dailyLimit: 2 });
    const bad = async (body: Record<string, unknown>, status: number) => {
      const res = await boris.post(`${A}/run`, { pageId: page, text: "Texte", ...body });
      expect(res.statusCode, JSON.stringify(body)).toBe(status);
      return res.json().message as string;
    };
    await bad({ action: "dance" }, 400);
    expect(await bad({ action: "summarize", text: "  " }, 400)).toBe("Sélectionnez d'abord du texte.");
    expect(await bad({ action: "summarize", text: "x".repeat(30_001) }, 400)).toContain("trop longue");
    expect(await bad({ action: "translate" }, 400)).toBe("Choisissez une langue.");
    expect(await bad({ action: "ask", question: " " }, 400)).toBe("Tapez une question.");
    expect(await bad({ action: "summarize", pageId: "nope" }, 403)).toBe("Vous ne pouvez pas modifier cette page.");
    expect(received).toHaveLength(0);

    // Someone who may only read the page can't use it on that page.
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "viewer" });
    expect((await alice.post(`${A}/run`, { action: "summarize", text: "Texte", pageId: page })).statusCode).toBe(403);

    // The daily limit.
    expect((await boris.post(`${A}/run`, { action: "ask", question: "Quoi ?", text: "Texte", pageId: page })).statusCode).toBe(200);
    expect((await boris.post(`${A}/run`, { action: "improve", text: "Texte", pageId: page })).statusCode).toBe(200);
    expect(await bad({ action: "continue" }, 429)).toContain("les 2 demandes du jour");
    expect(received).toHaveLength(2);
    expect(received[0]!.body.messages[1].content).toContain("Answer this question about the passage, in the language of the question, briefly:\nQuoi ?");
  });

  it("says why the service refused, and an error met while writing", async () => {
    await enable({ provider: "openai", address: base, apiKey: "wrong" });
    reply = (_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Incorrect API key provided" } }));
    };
    const refused = await boris.post(`${A}/run`, { action: "summarize", text: "Texte", pageId: page });
    expect(refused.statusCode).toBe(502);
    expect(refused.json().message).toBe("Le service a répondu par une erreur : Incorrect API key provided (HTTP 401)");
    // A refused request isn't counted.
    expect((await boris.get(`${A}/info`)).json().used).toBe(0);

    reply = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of openAiChunks(["Début de réponse"], "length")) res.write(c);
      res.end();
    };
    const cut = await boris.post(`${A}/run`, { action: "continue", text: "Texte", pageId: page });
    expect(cut.body).toBe(`Début de réponse${ERROR_MARK}La réponse a été coupée : elle est trop longue.`);

    await new Promise((resolve) => fake.close(resolve));
    const gone = await boris.post(`${A}/run`, { action: "summarize", text: "Texte", pageId: page });
    expect(gone.statusCode).toBe(502);
  });

  it("guests can't use it unless the administrator allows it", async () => {
    await enable({ provider: "openai", address: base });
    const ws = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id as string;
    const shared = await boris.createPage(ws, "Projet client");
    const res = await boris.post(`/api/pages/${shared}/guests`, { email: "gina@dehors.fr", role: "editor" });
    expect(res.statusCode, res.body).toBe(200);
    const gina = new Client(app);
    const token = res.json().url.split("/invite/")[1];
    expect(
      (await gina.post(`/api/invitations/${token}/accept`, { name: "Gina", email: "gina@dehors.fr", password: "gina-password", locale: "fr" })).statusCode,
    ).toBe(200);

    expect((await gina.get(`${A}/info`)).json().available).toBe(false);
    const refused = await gina.post(`${A}/run`, { action: "summarize", text: "Texte", pageId: shared });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().message).toBe("L'assistant IA est réservé aux membres.");
    expect(received).toHaveLength(0);

    await enable({ allowGuests: true });
    expect((await gina.get(`${A}/info`)).json().available).toBe(true);
    expect((await gina.post(`${A}/run`, { action: "summarize", text: "Texte", pageId: shared })).statusCode).toBe(200);
  });

  it("chats about the page being read, the page open now sent with the last question", async () => {
    await enable({ provider: "openai", address: base });
    const ask = (who: Client, body: Record<string, unknown>) => who.post(`${A}/chat`, { pageId: page, title: "Notes", text: "Lancement le 12 mars.", ...body });
    const res = await ask(boris, {
      messages: [
        { role: "assistant", content: "Bonjour" },
        { role: "user", content: "Quelle date ?" },
        { role: "assistant", content: "Le 12 mars." },
        { role: "user", content: "Et en anglais ?" },
        { role: "system", content: "ignored" },
      ],
      where: "Lancement le 12 mars.",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toBe("Un résumé court.");
    const sent = received[0]!.body.messages;
    expect(sent.map((m: { role: string }) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(sent[0].content).toContain("page of their notes");
    expect(sent[1].content).toBe("Quelle date ?");
    expect(asked(sent[3].content)).toBe(
      '<page title="Notes">\nLancement le 12 mars.\n</page>\n\n<where>\nThe person is at this part of the page: Lancement le 12 mars.\n</where>\n\nEt en anglais ?',
    );

    expect((await ask(boris, { messages: [] })).statusCode).toBe(400);
    expect(
      (
        await ask(boris, {
          messages: [
            { role: "user", content: "a" },
            { role: "assistant", content: "b" },
          ],
        })
      ).statusCode,
    ).toBe(400);
    expect((await ask(boris, { messages: [{ role: "user", content: "a" }], text: "x".repeat(30_001) })).json().message).toContain("trop longue");

    // Reading the page is enough; someone who can't see it can't ask about it.
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    expect((await ask(alice, { messages: [{ role: "user", content: "a" }] })).json().message).toBe("Vous ne pouvez pas lire cette page.");
    await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "viewer" });
    expect((await ask(alice, { messages: [{ role: "user", content: "a" }] })).statusCode).toBe(200);
    expect(received).toHaveLength(2);
  });

  it("sends the pictures of a conversation, the latest four, and nothing that isn't one", async () => {
    await enable({ provider: "openai", address: base });
    const pic = (c: string) => `data:image/png;base64,${c.repeat(4)}`;
    const res = await boris.post(`${A}/chat`, {
      pageId: page,
      text: "Page.",
      selection: "Page",
      messages: [
        { role: "user", content: "1", images: [pic("A"), pic("B")] },
        { role: "assistant", content: "ok", images: [pic("Z")] },
        { role: "user", content: "2", images: [pic("C"), "https://example.com/a.png", "data:text/html;base64,AAAA", pic("D"), pic("E")] },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    const sent = received[0]!.body.messages;
    const urls = (m: { content: { image_url?: { url: string } }[] }) => m.content.flatMap((c) => (c.image_url ? [c.image_url.url] : []));
    expect(urls(sent[1])).toEqual([pic("B")]);
    expect(sent[2].content).toBe("ok");
    expect(urls(sent[3])).toEqual([pic("C"), pic("D"), pic("E")]);
    expect(sent[3].content.at(-1).text).toContain("<page");
  });

  it("sends the pages mentioned in a question, as the asker can read them, and finds them by name", async () => {
    await enable({ provider: "openai", address: base });
    const plan = await boris.createPage(await boris.personalWorkspace(), "Plan de lancement");
    await boris.put(`/api/pages/${plan}/content`, { markdown: "- Étape **une**" });
    const found = (await boris.get(`${A}/pages?q=lancement`)).json().pages;
    expect(found.map((p: { id: string }) => p.id)).toContain(plan);
    expect((await boris.get(`${A}/pages?q=`)).json().pages).toEqual([]);

    const ask = (who: Client) =>
      who.post(`${A}/chat`, { pageId: page, title: "Notes", text: "Page.", refs: [plan, plan, "nope"], messages: [{ role: "user", content: "Et le plan ?" }] });
    expect((await ask(boris)).statusCode).toBe(200);
    expect(asked(received[0]!.body.messages[1].content)).toBe(
      `<page title="Notes">\nPage.\n</page>\n\n<ref-page id="${plan}" title="Plan de lancement" editable="yes">\n- Étape **une**\n</ref-page>\n\nEt le plan ?`,
    );

    // A subpage is listed, for the model to ask to read it; a page it may edit is rewritten as the user, and back.
    const sub = await boris.createPage(await boris.personalWorkspace(), "Sous-page", page);
    expect((await ask(boris)).statusCode).toBe(200);
    expect(received.at(-1)!.body.messages[1].content).toContain(`<subpages>\n- Sous-page (id: ${sub})\n</subpages>`);
    received.length = 1;
    const applied = (await boris.post(`${A}/apply-edit`, { pageId: plan, text: "- Étape **une**\n- Étape deux" })).json();
    expect((await boris.get(`/api/pages/${plan}/content`)).json().markdown).toBe("- Étape **une**\n- Étape deux");
    await boris.post(`${A}/apply-edit`, { pageId: plan, content: applied.before });
    expect((await boris.get(`/api/pages/${plan}/content`)).json().markdown).toBe("- Étape **une**");
    // A page the answer deletes goes to the trash, and comes back.
    expect((await boris.post(`${A}/trash-pages`, { ids: [plan] })).statusCode).toBe(200);
    expect((await boris.get(`/api/pages/${plan}`)).statusCode).toBe(404);
    expect((await boris.post(`${A}/restore-pages`, { ids: [plan] })).statusCode).toBe(200);
    expect((await boris.get(`/api/pages/${plan}`)).statusCode).toBe(200);

    // Someone who may read the page asked about, but not the one mentioned: sent without it.
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "viewer" });
    expect((await ask(alice)).statusCode).toBe(200);
    expect(received[1]!.body.messages[1].content).not.toContain("ref-page");
    expect((await alice.get(`${A}/pages?q=lancement`)).json().pages).toEqual([]);
  });

  it("answers from all the notes the asker can read, found with the words the model picks", async () => {
    await enable({ provider: "openai", address: base });
    const ws = await boris.personalWorkspace();
    const quote = await boris.createPage(ws, "客户报价");
    await boris.put(`/api/pages/${quote}/content`, { markdown: "报价 1200 欧元，周五前发出。" });
    const other = await boris.createPage(ws, "Vacances");
    await boris.put(`/api/pages/${other}/content`, { markdown: "Plage" });
    // First the searches, then the answer.
    let call = 0;
    reply = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const parts = call++ === 0 ? ["报价\n", "- quote"] : [`1200 欧元（[客户报价](/page/${quote})）`];
      for (const c of openAiChunks(parts)) res.write(c);
      res.end();
    };
    const ask = (who: Client) => who.post(`${A}/ask-all`, { messages: [{ role: "user", content: "报价是多少？" }] });
    const res = await ask(boris);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`/page/${quote}`);
    expect(received[0]!.body.messages.at(-1).content).toBe("报价是多少？");
    const sent = received[1]!.body.messages.at(-1).content;
    expect(sent).toBe(`<note id="${quote}" title="客户报价">\n报价 1200 欧元，周五前发出。\n</note>\n\n报价是多少？`);

    // Someone else finds nothing of Boris's.
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    call = 0;
    expect((await ask(alice)).statusCode).toBe(200);
    expect(received[3]!.body.messages.at(-1).content).toBe("(No note was found for this question.)\n\n报价是多少？");
    expect((await boris.post(`${A}/ask-all`, { messages: [] })).statusCode).toBe(400);
  });

  it("writes out a voice note with the speech-to-text service, and keeps a note in the Inbox", async () => {
    // Anthropic has no speech to text: off unless a service is given for it.
    await enable({ provider: "anthropic", apiKey: "sk-ant" });
    const audio = Buffer.from("fake-opus-bytes").toString("base64");
    expect((await boris.get(`${A}/info`)).json().speech).toBe(false);
    expect((await boris.post(`${A}/transcribe`, { audio })).statusCode).toBe(409);

    await enable({ provider: "anthropic", apiKey: "sk-ant", speech: "openai", speechAddress: base, speechModel: "whisper-x" });
    expect((await boris.get(`${A}/info`)).json().speech).toBe(true);
    let raw = "";
    reply = (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: " 明天给客户发报价 " }));
    };
    fake.removeAllListeners("request");
    fake.on("request", (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        raw = Buffer.concat(chunks).toString("latin1");
        received.push({ url: req.url ?? "", headers: req.headers, body: null });
        reply(req, res, null);
      });
    });
    const res = await boris.post(`${A}/transcribe`, { audio, type: "audio/webm;codecs=opus" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ text: "明天给客户发报价" });
    expect(received[0]!.url).toBe("/audio/transcriptions");
    expect(received[0]!.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(raw).toContain('name="model"\r\n\r\nwhisper-x');
    expect(raw).toContain('filename="voice.webm"\r\nContent-Type: audio/webm\r\n\r\nfake-opus-bytes');
    expect((await boris.post(`${A}/transcribe`, {})).statusCode).toBe(400);

    const saved = await boris.post(`${A}/inbox`, { text: "明天给客户发报价" });
    expect(saved.statusCode).toBe(200);
    const inbox = (await boris.get("/api/inbox")).json();
    expect(inbox.items.map((i: { id: string }) => i.id)).toContain(saved.json().page.id);
  });

  it("sends the selection as Markdown, so that its formatting comes back the same", async () => {
    await enable({ provider: "openai", address: base });
    const content = [
      {
        type: "orderedList",
        content: [
          {
            type: "listItem",
            content: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: "g ∈ {a, b}", marks: [{ type: "code" }] },
                  { type: "text", text: " privé" },
                ],
              },
            ],
          },
        ],
      },
      { type: "paragraph", content: [{ type: "mathInline", attrs: { latex: "x^2" } }] },
    ];
    const res = await boris.post(`${A}/run`, { action: "translate", language: "English", text: "g ∈ {a, b} privé", content, pageId: page });
    expect(res.statusCode, res.body).toBe(200);
    const sent = received[0]!.body.messages;
    expect(sent[1].content).toContain("<passage>\n1. `g ∈ {a, b}` privé\n\n$x^2$\n</passage>");
    expect(sent[0].content).toContain("never turn plain text or code into LaTeX");

    // The chat: the page in Markdown, and the passage selected with the last question.
    await boris.post(`${A}/chat`, {
      pageId: page,
      title: "Notes",
      text: "plain",
      content,
      selection: "privé",
      messages: [{ role: "user", content: "Explique" }],
    });
    expect(asked(received[1]!.body.messages[1].content)).toBe(
      '<page title="Notes">\n1. `g ∈ {a, b}` privé\n\n$x^2$\n</page>\n\n<selection>\nprivé\n</selection>\n\nExplique',
    );
  });

  it("lists the models of the service, and lets people pick one of them", async () => {
    reply = (req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: "qwen-b" }, { id: "qwen-a" }] }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of openAiChunks(["ok"])) res.write(c);
      res.end();
    };
    // The administrator's form, before saving: the typed address and key.
    await enable({});
    const typed = await boris.post(`${A}/models`, { values: { provider: "openai", address: `${base}/v1`, apiKey: "sk-typed" } });
    expect(typed.json()).toEqual({ values: ["qwen-a", "qwen-b"] });
    expect(received[0]!.headers.authorization).toBe("Bearer sk-typed");

    await enable({ provider: "openai", address: `${base}/v1`, model: "qwen-a" });
    expect((await boris.get(`${A}/models`)).json()).toEqual({ models: ["qwen-a", "qwen-b"], default: "qwen-a" });
    await boris.post(`${A}/run`, { action: "summarize", text: "x", pageId: page, model: "qwen-b" });
    expect(received.at(-1)!.body.model).toBe("qwen-b");
    // A model the service doesn't offer: the administrator's.
    await boris.post(`${A}/run`, { action: "summarize", text: "x", pageId: page, model: "gpt-expensive" });
    expect(received.at(-1)!.body.model).toBe("qwen-a");

    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    expect((await alice.post(`${A}/models`, { values: {} })).statusCode).toBe(403);
  });

  it("translates a whole page's text, its blocks and equations kept", async () => {
    // The model answers each segment in capitals, its markers kept.
    reply = (_req, res, body) => {
      const passage = String(body.messages.at(-1).content);
      const out = [...passage.matchAll(/<s id="(\d+)">([\s\S]*?)<\/s>/g)].map((m) => `<s id="${m[1]}">${m[2]!.toUpperCase()}</s>`).join("\n");
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of openAiChunks([out])) res.write(c);
      res.end();
    };
    await enable({ provider: "openai", address: base });
    const content = [
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Energy" }] },
      { type: "paragraph", content: [{ type: "text", text: "it is " }, { type: "mathInline", attrs: { latex: "E=mc^2" } }, { type: "text", text: " here", marks: [{ type: "bold" }] }] },
      { type: "codeBlock", content: [{ type: "text", text: "const x = 1;" }] },
      { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "cell" }] }] }] }] },
    ];
    const res = await boris.post(`${A}/translate-page`, { pageId: page, language: "English", title: "Notes", content });
    expect(res.statusCode, res.body).toBe(200);
    const last = JSON.parse(res.body.trim().split("\n").at(-1)!);
    expect(last.title).toBe("NOTES");
    expect(last.content[0]).toEqual({ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "ENERGY" }] });
    expect(last.content[1].content).toEqual([
      { type: "text", text: "IT IS " },
      { type: "mathInline", attrs: { latex: "E=mc^2" } },
      { type: "text", text: " " },
      { type: "text", text: "HERE", marks: [{ type: "bold" }] },
    ]);
    expect(last.content[2]).toEqual(content[2]);
    expect(last.content[3].content[0].content[0].content[0].content).toEqual([{ type: "text", text: "CELL" }]);
    expect((await boris.post(`${A}/translate-page`, { pageId: page, content })).statusCode).toBe(400);
    expect((await boris.get(`${A}/info`)).json().used).toBe(1);

    const saved = await boris.post(`${A}/translate-page/save`, { pageId: page, title: last.title, content: last.content });
    expect(saved.statusCode, saved.body).toBe(200);
    const child = (await boris.get(`/api/pages/${saved.json().id}`)).json().page;
    expect(child).toMatchObject({ title: "NOTES", parentId: page });
  });

  it("keeps each person's conversations with their account", async () => {
    await enable({ provider: "openai", address: base });
    const chat = { id: "c1", title: "Hi", pageTitle: "Notes", at: 5, messages: [{ role: "user", content: "Q", page: { id: page, title: "Notes" } }, { role: "assistant", content: "A" }, { role: "system", content: "x" }] };
    expect((await boris.post(`${A}/chats`, { chat })).statusCode).toBe(200);
    expect((await boris.post(`${A}/chats`, { chat: { id: "bad id!", messages: [] } })).statusCode).toBe(400);
    const list = (await boris.get(`${A}/chats`)).json().chats;
    expect(list).toHaveLength(1);
    expect(list[0].messages).toEqual(chat.messages.slice(0, 2));
    await boris.post(`${A}/chats`, { chat: { ...chat, id: "c2", at: 9 } });
    // An older one sent later (from another browser) goes below.
    await boris.post(`${A}/chats`, { chat: { ...chat, id: "c0", at: 1 } });
    await boris.post(`${A}/chats/delete`, { id: "c0" });
    expect((await boris.get(`${A}/chats`)).json().chats.map((c: { id: string }) => c.id)).toEqual(["c2", "c1"]);
    await boris.post(`${A}/chats/delete`, { id: "c1" });
    expect((await boris.get(`${A}/chats`)).json().chats.map((c: { id: string }) => c.id)).toEqual(["c2"]);
  });

  it("undoes a change and does it again, as often as wanted", async () => {
    await enable({ provider: "openai", address: base });
    const path = `/api/pages/${page}/content`;
    const now = async () => (await boris.get(path)).json().markdown;
    const swap = async (body: Record<string, unknown>) => (await boris.post(`${A}/undo`, body)).json();
    await boris.put(path, { markdown: "Before" });
    const { undoId } = (await boris.post(`${A}/apply-edit`, { pageId: page, text: "After" })).json();
    const undone = await swap({ id: undoId, apply: true });
    expect(await now()).toBe("Before");
    const redone = await swap({ id: undone.otherId, apply: true });
    expect(await now()).toBe("After");
    await swap({ id: redone.otherId, apply: true });
    expect(await now()).toBe("Before");
    // The page open: its editor gives what it holds, and puts the rest in itself.
    const edit = (await boris.post(`${A}/edit-page`, { pageId: page, content: [{ type: "paragraph", content: [{ type: "text", text: "Old" }] }], text: "New" })).json();
    const back = await swap({ id: edit.undoId, now: edit.content });
    expect(back.before[0].content[0].text).toBe("Old");
    expect((await swap({ id: back.otherId, now: back.before })).before).toEqual(edit.content);
    // Kept with the conversation.
    const chat = { id: "r1", messages: [{ role: "user", content: "Q" }, { role: "assistant", content: "A", edited: true, undone: true, redoId: "u1" }] };
    await boris.post(`${A}/chats`, { chat });
    expect((await boris.get(`${A}/chats`)).json().chats[0].messages[1]).toMatchObject({ undone: true, redoId: "u1" });
  });

  it("groups blocks into pieces", () => {
    const md = (bs: string[]) => bs.join("\n\n");
    expect(chunks(["aaa", "bb", "c", "dddddd"], md, 8)).toEqual([["aaa"], ["bb", "c"], ["dddddd"]]);
  });

  it("turns the accepted answer into page blocks", async () => {
    await enable({});
    const res = await boris.post(`${A}/content`, { text: "## Points\n\n- un\n- **deux**\n\nFin." });
    expect(res.json().content.map((n: { type: string }) => n.type)).toEqual(["heading", "bulletList", "paragraph"]);
  });

  it("reads the stream of each kind of service", async () => {
    const read = async (lines: string[], format: string) => {
      const out = [];
      for await (const e of events(Readable.from(lines.map((l) => Buffer.from(l))), format)) out.push(e);
      return out;
    };
    // Anthropic: text deltas, cut in the middle of a line; thinking is left out; a refusal ends it.
    const anthropic = [
      'event: message_start\ndata: {"type":"message_start","message":{}}\n\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":""}}\n\n',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Bon',
      'jour"}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"}}\n\n',
      'data: {"type":"message_stop"}\n\n',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"ignored"}}\n\n',
    ];
    expect(await read(anthropic, "anthropic")).toEqual([
      { at: 0, delta: { type: "thinking_delta", thinking: "" } },
      { text: "Bonjour", at: 1, delta: { type: "text_delta", text: "Bonjour" } },
      { stop: "refusal" },
    ]);
    expect(await read(['data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'], "anthropic")).toEqual([
      { error: "Overloaded" },
    ]);
    expect(await read(['{"error":"model \\"x\\" not found"}\n'], "ollama")).toEqual([{ error: 'model "x" not found' }]);
    expect(await read(['data: {"choices":[{"delta":{"content":"a"}}]}\r\n\r\n', "data: [DONE]\n\n"], "openai")).toEqual([{ text: "a" }]);
    expect(instructions("translate", { language: "Deutsch" })).toBe(
      "Translate the passage into Deutsch. Keep its formatting exactly: the same headings, lists, emphasis and links; code in backticks and equations are not translated.",
    );
  });
});
