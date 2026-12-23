import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { OPTION_COLORS, SEARCH_KINDS, uniqueIdText, type AgendaItem, type CellValue, type DatabaseProperty, type RelatedRow, type TaskEntry, type TasksResponse, type WorkspaceSummary } from "@nootion/shared";
import { findTokenUser, type TokenScope } from "./api-tokens.js";
import { githubBlock } from "./github-address.js";

const VERSION = "1.4.0";

const INSTRUCTIONS = `Nootion is a self-hosted notes and databases app, like Notion. Content is organised in spaces; a space holds a tree of pages.
A page can be a plain page, a database (a table whose rows are pages with cell values) or a database row.
Find things with search or list_pages, read pages as Markdown with read_page, and query databases with query_database.
Columns and select options are named by their names. Changes show at once to people who have the page open, and each version you write is kept in the page's history, marked with your name.
To-dos written in pages: list_tasks, add_task, update_task. What is planned on some days (dated rows, to-dos, reminders): list_agenda.
Prefer append_to_page to add to a page; replace_page_content rewrites all of it.
Pages can show GitHub repositories and files, read with the person's own GitHub access token (private ones too): list_github_repositories, read_github_repository, read_github_file, add_github_to_page. In a page's Markdown such a block is a line "[GitHub: owner/repo](https://github.com/owner/repo)": keep that line as it is when rewriting the page.`;

/** An error to show the agent: what the API answered. */
class ApiError extends Error {}

type Call = <T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown) => Promise<T>;

/** Calls the API as the token's user: the same checks, limits and logs as any request made with the token. */
function apiCaller(app: FastifyInstance, req: FastifyRequest): Call {
  return async (method, url, body) => {
    const res = await app.inject({
      method,
      url: `/api${url}`,
      headers: {
        authorization: req.headers.authorization!,
        ...(req.headers["accept-language"] ? { "accept-language": req.headers["accept-language"] } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    const json = res.body ? JSON.parse(res.body) : {};
    if (res.statusCode >= 400) throw new ApiError(json.message ?? json.error ?? `HTTP ${res.statusCode}`);
    return json;
  };
}

const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] });
const json = (value: unknown): CallToolResult => text(JSON.stringify(value, null, 1));

/** Cell values keyed by column name, with option, people and row names instead of ids. */
function readable(properties: DatabaseProperty[], values: Record<string, CellValue>, people: Record<string, string>, related: Record<string, RelatedRow>) {
  const out: Record<string, unknown> = {};
  for (const p of properties) {
    const v = values[p.id];
    if (v === null || v === undefined || (Array.isArray(v) && !v.length)) continue;
    const option = (id: string) => p.config.options?.find((o) => o.id === id)?.name ?? id;
    switch (p.type) {
      case "select":
      case "status":
        out[p.name] = option(String(v));
        break;
      case "multi_select":
        out[p.name] = (v as string[]).map(option);
        break;
      case "unique_id":
        out[p.name] = uniqueIdText(p, v);
        break;
      case "person":
      case "created_by":
      case "last_edited_by":
        out[p.name] = (Array.isArray(v) ? (v as string[]) : [v as string]).map((id) => people[id] ?? id);
        break;
      case "relation":
        out[p.name] = (v as string[]).map((id) => ({ id, title: related[id]?.title ?? null }));
        break;
      case "file":
        out[p.name] = (v as { name: string }[]).map((f) => f.name);
        break;
      default:
        out[p.name] = v;
    }
  }
  return out;
}

const columns = (properties: DatabaseProperty[]) =>
  properties.map((p) => ({ id: p.id, name: p.name, type: p.type, ...(p.config.options ? { options: p.config.options.map((o) => o.name) } : {}) }));

interface DatabaseAnswer {
  database: { id: string; title: string; properties: DatabaseProperty[]; views: { id: string; name: string; type: string }[]; rows: unknown[] };
}
interface QueryAnswer {
  properties: DatabaseProperty[];
  rows: { id: string; title: string; values: Record<string, CellValue>; createdAt: string; updatedAt: string }[];
  total: number;
  nextCursor: string | null;
  people: Record<string, string>;
  related: Record<string, RelatedRow>;
}

interface GithubRepoAnswer {
  owner: string;
  repo: string;
  name: string;
  description: string | null;
  url: string;
  private: boolean;
  ref: string;
  truncated: boolean;
  entries: { path: string; type: "blob" | "tree" }[];
}
/** Files listed at most by read_github_repository. */
const MAX_FILES = 1000;

const id = (what: string) => z.string().min(1).describe(`The ${what}'s id.`);
const markdown = z.string().max(2_000_000).describe("Content in Markdown: headings, lists, to-dos (- [ ]), quotes, code, tables, links, images.");
const cellValues = z
  .record(z.string(), z.unknown())
  .describe(
    'Cell values by column name: text, number, true/false, a date as {"start": "2026-11-15"} or {"start": "2026-11-15T09:00"}, an option name for a select or a status, a list of names for a multi-select, user ids for a person, row ids for a relation; null empties a cell.',
  );
const filterSchema = z.object({
  column: z.string().describe("Column name."),
  operator: z
    .string()
    .describe(
      "text: contains, not_contains, is, is_not, starts_with, ends_with; number: eq, neq, gt, lt, gte, lte; date: is, before, after, on_or_before, on_or_after, between, within; checkbox: checked, unchecked; select: is, is_not; multi-select, person, relation: contains, not_contains; any: is_empty, is_not_empty.",
    ),
  value: z
    .unknown()
    .optional()
    .describe(
      "Text, number, option name, a date (2026-11-15, today, tomorrow, one_week_ago…), between: 2026-11-01/2026-11-30; within (relative to today): this:week, this:month, past:7:day, next:2:week…; person: a user id or me.",
    ),
});

/** The version of the tools a client gets, by access: it changes with any tool's name, description or parameters. */
const versions = new Map<boolean, string>();

/** The tools a token gets: reading always, writing unless it is read-only. */
function buildServer(call: Call, scope: TokenScope): { server: McpServer; toolsVersion: string } {
  const defined: unknown[] = [];
  const server = new McpServer({ name: "nootion", version: VERSION }, { instructions: INSTRUCTIONS });
  defineTools(call, scope, (name, config, run) => {
    if (!versions.has(scope.readOnly)) defined.push([name, config.title, config.description, config.annotations, z.toJSONSchema(z.object(config.inputSchema))]);
    server.registerTool(name, config, run as never);
  });
  let toolsVersion = versions.get(scope.readOnly);
  if (!toolsVersion) {
    toolsVersion = createHash("sha256")
      .update(JSON.stringify([VERSION, defined]))
      .digest("hex")
      .slice(0, 16);
    versions.set(scope.readOnly, toolsVersion);
  }
  return { server, toolsVersion };
}

interface ToolConfig<A extends z.ZodRawShape> {
  title: string;
  description: string;
  inputSchema: A;
  annotations: ToolAnnotations;
}

type Run = (args: Record<string, unknown>) => Promise<CallToolResult>;

/** A tool as the server's plugins get it (the AI assistant): its parameters as a JSON schema, and what runs it. */
export interface UserTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  /** Never throws for wrong arguments or a refusal: `error` tells it, with the reason in `text`. */
  run: (args: unknown) => Promise<{ text: string; error: boolean }>;
}

/** The tools an agent gets here, run with a user's own rights: `request` calls the API as them. */
export function userTools(request: Call, timeZone?: string): UserTool[] {
  const tools: UserTool[] = [];
  const call: Call = async (method, url, body) => {
    try {
      return await request(method, url, body);
    } catch (err) {
      throw new ApiError(err instanceof Error ? err.message : String(err));
    }
  };
  const scope: TokenScope = { tokenId: "", name: "", workspaceIds: [], readOnly: false };
  defineTools(
    call,
    scope,
    (name, config, run) => {
      const shape = z.object(config.inputSchema);
      const { $schema: _, ...inputSchema } = z.toJSONSchema(shape, { io: "input" }) as Record<string, unknown>;
      const types = (inputSchema.properties ?? {}) as Record<string, { type?: string }>;
      tools.push({
        name,
        description: config.description,
        inputSchema,
        readOnly: config.annotations.readOnlyHint === true,
        run: async (args) => {
          const given = Object.entries(args && typeof args === "object" ? args : {}).map(([k, v]) => {
            // Some models write objects, lists and numbers as text.
            if (typeof v !== "string" || !types[k] || types[k].type === "string") return [k, v];
            try {
              return [k, JSON.parse(v)];
            } catch {
              return [k, v];
            }
          });
          const parsed = shape.safeParse(Object.fromEntries(given));
          if (!parsed.success) return { error: true, text: `Wrong arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
          const res = await run(parsed.data);
          return { error: res.isError === true, text: res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") };
        },
      });
    },
    timeZone,
  );
  return tools;
}

function defineTools(call: Call, scope: TokenScope, define: (name: string, config: ToolConfig<z.ZodRawShape>, run: Run) => void, timeZone?: string) {
  const read: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
  const write: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const tool = <A extends z.ZodRawShape>(name: string, config: ToolConfig<A>, run: (args: z.infer<z.ZodObject<A>>) => Promise<CallToolResult>) =>
    define(name, config, async (args) => {
      try {
        return await run(args as z.infer<z.ZodObject<A>>);
      } catch (err) {
        if (err instanceof ApiError) return { isError: true, content: [{ type: "text", text: err.message }] };
        throw err;
      }
    });

  tool(
    "search",
    {
      title: "Search",
      description:
        'Searches page titles, page content, the values of database rows ("Customer: Dupont") and attached files (PDFs, scans) in the spaces this connection can reach. ' +
        "Filters narrow the results; with filters and no query, lists the most recently changed pages that match them.",
      inputSchema: {
        query: z.string().max(200).optional().describe("Words to find; every word must appear, the last one may be unfinished."),
        space_id: z.string().optional().describe("Only in this space (see list_spaces)."),
        kind: z.enum(SEARCH_KINDS).optional().describe("Only pages, databases, database rows or attached files."),
        database_id: z.string().optional().describe("Only rows of this database."),
        author_id: z.string().optional().describe("Only pages created (files: added) by this person."),
        edited_since: z
          .string()
          .regex(/^(\d{1,4}d|\d{4}-\d{2}-\d{2})$/)
          .optional()
          .describe('Only pages changed since a number of days ("7d") or a date ("2026-01-31").'),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: read,
    },
    async ({ query, space_id, kind, database_id, author_id, edited_since, limit }) => {
      const params = new URLSearchParams({ q: query ?? "", limit: String(limit ?? 20) });
      const filters = { workspaceId: space_id, kind, databaseId: database_id, authorId: author_id, editedSince: edited_since };
      for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
      return json((await call<{ results: unknown[] }>("GET", `/search?${params}`)).results);
    },
  );

  tool(
    "list_spaces",
    { title: "List spaces", description: "The spaces this connection can reach, with your role in each.", inputSchema: {}, annotations: read },
    async () => {
      const { workspaces } = await call<{ workspaces: WorkspaceSummary[] }>("GET", "/workspaces");
      return json(workspaces.map((w) => ({ id: w.id, name: w.kind === "personal" ? "Personal space" : w.name, kind: w.kind, role: w.role })));
    },
  );

  tool(
    "list_pages",
    {
      title: "List pages",
      description: "Every page and database of a space, as a tree (parentId null at the root). Database rows are not listed: use query_database.",
      inputSchema: { spaceId: id("space") },
      annotations: read,
    },
    async ({ spaceId }) => {
      const { pages } = await call<{ pages: { id: string; parentId: string | null; kind: string; title: string; icon: string | null }[] }>(
        "GET",
        `/workspaces/${encodeURIComponent(spaceId)}/pages`,
      );
      return json(pages.map((p) => ({ id: p.id, parentId: p.parentId, kind: p.kind, title: p.title, ...(p.icon ? { icon: p.icon } : {}) })));
    },
  );

  tool(
    "read_page",
    {
      title: "Read a page",
      description:
        "A page's title, place and content as Markdown. For a database row, also its cell values. For a database, use get_database and query_database.",
      inputSchema: { pageId: id("page") },
      annotations: read,
    },
    async ({ pageId }) => {
      const pid = encodeURIComponent(pageId);
      const { page } = await call<{
        page: { id: string; kind: string; title: string; parentId: string | null; breadcrumb: { title: string }[]; updatedAt: string };
      }>("GET", `/pages/${pid}`);
      if (page.kind === "database") return text(`"${page.title}" is a database: use get_database and query_database with id ${page.id}.`);
      const content = await call<{ markdown: string }>("GET", `/pages/${pid}/content`);
      const head: Record<string, unknown> = {
        id: page.id,
        title: page.title,
        kind: page.kind,
        path: page.breadcrumb.map((b) => b.title).join(" / "),
        updatedAt: page.updatedAt,
      };
      if (page.kind === "row" && page.parentId) {
        const db = await call<QueryAnswer>("POST", `/databases/${encodeURIComponent(page.parentId)}/query`, { limit: 1000 });
        const row = db.rows.find((r) => r.id === page.id);
        head.databaseId = page.parentId;
        if (row) head.values = readable(db.properties, row.values, db.people, db.related);
      }
      return text(`${JSON.stringify(head, null, 1)}\n\n${content.markdown}`);
    },
  );

  tool("list_databases", { title: "List databases", description: "The databases this connection can read.", inputSchema: {}, annotations: read }, async () =>
    json((await call<{ databases: unknown[] }>("GET", "/databases")).databases),
  );

  tool(
    "get_database",
    {
      title: "Get a database",
      description: "A database's columns (name, type, select options) and views, and how many rows it has.",
      inputSchema: { databaseId: id("database") },
      annotations: read,
    },
    async ({ databaseId }) => {
      const { database } = await call<DatabaseAnswer>("GET", `/databases/${encodeURIComponent(databaseId)}`);
      return json({
        id: database.id,
        title: database.title,
        columns: columns(database.properties),
        views: database.views.map((v) => ({ id: v.id, name: v.name, type: v.type })),
        rowCount: database.rows.length,
      });
    },
  );

  tool(
    "query_database",
    {
      title: "Query a database",
      description: "Rows of a database, filtered and sorted, with their cell values by column name. Returns nextCursor while more rows remain.",
      inputSchema: {
        databaseId: id("database"),
        filters: z.array(filterSchema).max(20).optional(),
        filterMode: z.enum(["and", "or"]).optional(),
        sorts: z
          .array(z.object({ column: z.string(), direction: z.enum(["asc", "desc"]) }))
          .max(5)
          .optional(),
        viewId: z.string().optional().describe("Use a view's filters and sorts instead."),
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().optional(),
      },
      annotations: read,
    },
    async ({ databaseId, filters, filterMode, sorts, viewId, limit, cursor }) => {
      const res = await call<QueryAnswer>("POST", `/databases/${encodeURIComponent(databaseId)}/query`, {
        ...(filters ? { filters: filters.map((f) => ({ propertyId: f.column, operator: f.operator, value: f.value ?? null })) } : {}),
        ...(filterMode ? { filterMode } : {}),
        ...(sorts ? { sorts: sorts.map((s) => ({ propertyId: s.column, direction: s.direction })) } : {}),
        ...(viewId ? { viewId } : {}),
        limit: limit ?? 50,
        ...(cursor ? { cursor } : {}),
      });
      return json({
        total: res.total,
        nextCursor: res.nextCursor,
        rows: res.rows.map((r) => ({ id: r.id, title: r.title, values: readable(res.properties, r.values, res.people, res.related), updatedAt: r.updatedAt })),
      });
    },
  );

  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  tool(
    "list_tasks",
    {
      title: "List to-dos",
      description:
        "The to-dos (checkboxes) written in the pages one can read, still to do, with the date of each; `done` lists those checked in the last 7 days when asked. Tasks kept as rows of a database are not here: use query_database.",
      inputSchema: {
        spaceId: z.string().optional().describe("Only in this space."),
        until: day.optional().describe("Only those dated up to this day, late ones included (2026-12-31)."),
        mine: z.boolean().optional().describe("Only those that mention the person."),
        done: z.boolean().optional().describe("Also those checked lately."),
      },
      annotations: read,
    },
    async ({ spaceId, until, mine, done }) => {
      const params = new URLSearchParams({ ...(spaceId ? { workspaceId: spaceId } : {}), ...(mine ? { mine: "1" } : {}), ...(until ? { dated: "1" } : {}) });
      const res = await call<TasksResponse>("GET", `/tasks?${params}`);
      const short = (x: TaskEntry) => ({
        pageId: x.pageId,
        page: x.pageTitle,
        key: x.key,
        text: x.text,
        date: x.date,
        ...(x.repeat ? { repeat: x.repeat } : {}),
        ...(x.checked ? { checkedAt: x.checkedAt } : {}),
      });
      const open = res.tasks.filter((x) => !until || x.date!.slice(0, 10) <= until);
      return json({ total: open.length, tasks: open.slice(0, 200).map(short), ...(done ? { done: res.done.map(short) } : {}) });
    },
  );

  tool(
    "list_agenda",
    {
      title: "What is planned",
      description: "What is planned from a day to another, in order: rows of databases by their dates (meetings, deadlines…), dated to-dos and reminders.",
      inputSchema: { from: day.describe("First day, as 2026-12-01."), to: day.describe("Last day.") },
      annotations: read,
    },
    async ({ from, to }) => json((await call<{ items: AgendaItem[] }>("GET", `/agenda?${new URLSearchParams({ from, to })}`)).items),
  );

  const repository = z.string().min(1).max(500).describe('The repository: "owner/name", or its address on GitHub.');
  const branch = z.string().max(200).optional().describe("A branch, a tag or a commit; the default branch otherwise.");
  const inPage = z.string().optional().describe("The page the repository is shown in: a token shared with that page is then used too.");
  const github: ToolAnnotations = { ...read, openWorldHint: true };
  const repo = (address: string, ref?: string, pageId?: string) =>
    call<GithubRepoAnswer>("GET", `/github/repo?${new URLSearchParams({ url: address, ...(ref ? { ref } : {}), ...(pageId ? { page: pageId } : {}) })}`);

  tool(
    "list_github_repositories",
    {
      title: "List GitHub repositories",
      description: "The GitHub repositories the person's own access tokens reach, private ones included, last changed first.",
      inputSchema: {
        query: z.string().max(200).optional().describe("Only those whose name or description contains this."),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: github,
    },
    async ({ query, limit }) => {
      const { token, repos } = await call<{ token: boolean; repos: { name: string; description: string | null }[] }>("GET", "/github/repos");
      if (!token)
        return text(
          "No GitHub access token is saved. The person can add one in Nootion, in My account › GitHub. Public repositories can be read without one: read_github_repository.",
        );
      const q = query?.trim().toLowerCase();
      const found = q ? repos.filter((x) => `${x.name} ${x.description ?? ""}`.toLowerCase().includes(q)) : repos;
      return json({ total: found.length, repositories: found.slice(0, limit ?? 100) });
    },
  );

  tool(
    "read_github_repository",
    {
      title: "Read a GitHub repository",
      description: "A GitHub repository's description, branch and files (private ones with the person's access token). Read a file with read_github_file.",
      inputSchema: { repository, ref: branch, folder: z.string().max(1000).optional().describe("Only the files under this folder."), pageId: inPage },
      annotations: github,
    },
    async ({ repository: address, ref, folder, pageId }) => {
      const { entries, truncated, ...r } = await repo(address, ref, pageId);
      const under = folder?.replace(/^\/+|\/+$/g, "");
      const files = entries.filter((e) => e.type === "blob" && (!under || e.path.startsWith(`${under}/`)));
      return json({
        name: r.name,
        description: r.description,
        private: r.private,
        url: r.url,
        ref: r.ref,
        fileCount: files.length,
        files: files.slice(0, MAX_FILES).map((e) => e.path),
        ...(truncated || files.length > MAX_FILES ? { note: "Not every file is listed: name a folder to see its own." } : {}),
      });
    },
  );

  tool(
    "read_github_file",
    {
      title: "Read a GitHub file",
      description:
        "A text file of a GitHub repository (up to 1 MB). Its sha, given when the person has their own access token, is needed by update_github_file.",
      inputSchema: { repository, path: z.string().min(1).max(1000).describe("The file's path in the repository."), ref: branch, pageId: inPage },
      annotations: github,
    },
    async ({ repository: address, path, ref, pageId }) => {
      const r = await repo(address, ref, pageId);
      const params = new URLSearchParams({ owner: r.owner, repo: r.repo, ref: r.ref, path, ...(pageId ? { page: pageId } : {}) });
      const head = { repository: r.name, path, ref: r.ref };
      try {
        const own = await call<{ text: string; sha: string }>("GET", `/github/source?${params}`);
        return text(`${JSON.stringify({ ...head, sha: own.sha })}\n\n${own.text}`);
      } catch (err) {
        // No token of their own that reads it: the page's, the server's, or none.
        if (!(err instanceof ApiError)) throw err;
      }
      params.set("format", "text");
      const file = await call<{ kind: string; text?: string }>("GET", `/github/file?${params}`);
      if (file.text === undefined) return text(`${path} can't be read as text (${file.kind}).`);
      return text(`${JSON.stringify(head)}\n\n${file.text}`);
    },
  );

  if (scope.readOnly) return;

  tool(
    "add_github_to_page",
    {
      title: "Add a GitHub repository",
      description:
        "Shows a GitHub repository (its files, documents and code), or one of its files, in Nootion: at the end of the page pageId, or in a new page of the space spaceId. " +
        "Give one of the two. A private repository needs the person's access token (My account › GitHub); everyone who can read the page then reads it there.",
      inputSchema: {
        url: z
          .string()
          .min(1)
          .max(2000)
          .describe(
            'The repository ("owner/name", https://github.com/owner/name, …/tree/branch) or a file\'s address (https://github.com/owner/name/blob/main/README.md, with #L10-L20 for lines).',
          ),
        pageId: z.string().optional().describe("An existing page to add it to."),
        spaceId: z.string().optional().describe("The space to make a new page in (see list_spaces)."),
        parentId: z.string().nullable().optional().describe("The new page's parent; none for the root of the space."),
        title: z.string().max(500).optional().describe("The new page's title; the repository's name otherwise."),
      },
      annotations: { ...write, openWorldHint: true },
    },
    async ({ url, pageId, spaceId, parentId, title }) => {
      if (!!pageId === !!spaceId) throw new ApiError("Give either pageId (an existing page) or spaceId (a new page).");
      const block = githubBlock(url);
      if (!block) throw new ApiError("Not a GitHub repository's or file's address.");
      // Read first: a wrong address, or a private repository without a token, is told instead of shown broken.
      const r = await repo(block.attrs.url, undefined, pageId);
      const content = { type: "doc", content: [block, { type: "paragraph" }] };
      const added = { repository: r.name, private: r.private, url: block.attrs.url };
      // Everyone who can read the page reads it there, with the person's token.
      const share = (page: string) => call("PUT", "/github/page", { page, url: block.attrs.url });
      if (pageId) {
        await call("POST", `/pages/${encodeURIComponent(pageId)}/content`, { content });
        await share(pageId);
        return json({ id: pageId, ...added });
      }
      const { page } = await call<{ page: { id: string } }>("POST", "/pages", {
        workspaceId: spaceId,
        parentId: parentId ?? null,
        title: title?.trim() || r.name,
      });
      await call("PUT", `/pages/${page.id}/content`, { content });
      await share(page.id);
      // As the interface makes them: the files and the file read side by side.
      await call("PATCH", `/pages/${page.id}`, { fullWidth: true });
      return json({ id: page.id, created: true, ...added });
    },
  );

  tool(
    "update_github_file",
    {
      title: "Change a GitHub file",
      description:
        "Commits a new version of an existing text file to a branch of a GitHub repository, with the person's own access token (it needs Contents read and write). " +
        "Read the file first with read_github_file. This changes GitHub, not Nootion: do it only when asked.",
      inputSchema: {
        repository,
        path: z.string().min(1).max(1000),
        branch: z.string().max(200).optional().describe("The branch to commit to; the default branch otherwise."),
        sha: z.string().describe("The sha given by read_github_file: refused if the file changed since."),
        text: z
          .string()
          .max(1024 * 1024)
          .describe("The whole file, as it must be."),
        message: z.string().max(500).optional().describe("The commit's message."),
      },
      annotations: { ...write, destructiveHint: true, openWorldHint: true },
    },
    async ({ repository: address, path, branch: to, sha, text: body, message }) => {
      const r = await repo(address, to);
      return json(await call("PUT", "/github/source", { owner: r.owner, repo: r.repo, ref: r.ref, path, sha, text: body, ...(message ? { message } : {}) }));
    },
  );

  tool(
    "create_page",
    {
      title: "Create a page",
      description: "Creates a page at the root of a space or inside another page, with its content in Markdown.",
      inputSchema: {
        spaceId: id("space"),
        parentId: z.string().nullable().optional().describe("The parent page's id; none for the root of the space."),
        title: z.string().max(500),
        icon: z.string().max(16).optional().describe("An emoji."),
        markdown: markdown.optional(),
      },
      annotations: write,
    },
    async ({ spaceId, parentId, title, icon, markdown: md }) => {
      const { page } = await call<{ page: { id: string } }>("POST", "/pages", {
        workspaceId: spaceId,
        parentId: parentId ?? null,
        title,
        ...(icon ? { icon } : {}),
        ...(md ? { markdown: md } : {}),
      });
      return json({ id: page.id, created: true });
    },
  );

  tool(
    "capture_to_inbox",
    {
      title: "Add to the inbox",
      description: "Drops a quick note in your inbox (a page of your personal space), to be filed later. The first line becomes its title unless one is given.",
      inputSchema: {
        text: markdown.describe("The note, in Markdown."),
        title: z.string().max(500).optional(),
        url: z.string().max(4000).optional().describe("A link the note is about."),
      },
      annotations: write,
    },
    async ({ text: note, title, url }) => {
      const { page } = await call<{ page: { id: string; title: string } }>("POST", "/inbox", { text: note, title, url });
      return json({ id: page.id, title: page.title, created: true });
    },
  );

  tool(
    "update_page",
    {
      title: "Rename a page",
      description: "Changes a page's title or icon.",
      inputSchema: { pageId: id("page"), title: z.string().max(500).optional(), icon: z.string().max(16).nullable().optional() },
      annotations: { ...write, idempotentHint: true },
    },
    async ({ pageId, title, icon }) => {
      await call("PATCH", `/pages/${encodeURIComponent(pageId)}`, { ...(title !== undefined ? { title } : {}), ...(icon !== undefined ? { icon } : {}) });
      return json({ ok: true });
    },
  );

  tool(
    "append_to_page",
    {
      title: "Add to a page",
      description: "Adds Markdown at the end of a page or database row.",
      inputSchema: { pageId: id("page"), markdown },
      annotations: write,
    },
    async ({ pageId, markdown: md }) => {
      await call("POST", `/pages/${encodeURIComponent(pageId)}/content`, { markdown: md });
      return json({ ok: true });
    },
  );

  tool(
    "replace_page_content",
    {
      title: "Rewrite a page",
      description: "Replaces all of a page's content with this Markdown. The previous content stays in the page's history. Read the page first.",
      inputSchema: { pageId: id("page"), markdown },
      annotations: { ...write, destructiveHint: true, idempotentHint: true },
    },
    async ({ pageId, markdown: md }) => {
      await call("PUT", `/pages/${encodeURIComponent(pageId)}/content`, { markdown: md });
      return json({ ok: true });
    },
  );

  tool(
    "move_page",
    {
      title: "Move a page",
      description: "Moves a page under another page of the same space, or to its root.",
      inputSchema: { pageId: id("page"), parentId: z.string().nullable().describe("The new parent's id, or null for the root.") },
      annotations: { ...write, idempotentHint: true },
    },
    async ({ pageId, parentId }) => {
      await call("POST", `/pages/${encodeURIComponent(pageId)}/move`, { parentId });
      return json({ ok: true });
    },
  );

  tool(
    "trash_page",
    {
      title: "Move to the trash",
      description: "Moves a page, a database or a database row to the trash, with its subpages. People can restore it from the trash.",
      inputSchema: { pageId: id("page") },
      annotations: { ...write, destructiveHint: true, idempotentHint: true },
    },
    async ({ pageId }) => {
      await call("DELETE", `/pages/${encodeURIComponent(pageId)}`);
      return json({ ok: true });
    },
  );

  const when = z.string().describe("A day (2026-12-31) or a day and a time (2026-12-31T09:00), in the person's own time.");
  const zone = timeZone ? { timeZone } : {};
  const today = () =>
    timeZone ? { today: new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()) } : {};
  const remind = z.number().int().min(0).optional().describe("Reminds the person this many minutes before the date (at 9:00 for a day without a time).");
  tool(
    "add_task",
    {
      title: "Add a to-do",
      description: "Writes a to-do at the end of a page, or in the person's daily note when no page is given; with a date and a reminder when wanted.",
      inputSchema: {
        text: z.string().min(1).max(500).describe("What is to be done, without its date."),
        date: when.optional(),
        remindMinutesBefore: remind,
        repeat: z.string().optional().describe('How it repeats: "1d" each day, "1w:1,3" each week on Monday and Wednesday (0 is Sunday), "1m:15", "1y"…'),
        pageId: z.string().optional(),
      },
      annotations: write,
    },
    async ({ text: what, date, remindMinutesBefore, repeat, pageId }) =>
      json({
        created: true,
        ...(await call<object>("POST", "/tasks", {
          text: what,
          ...(date ? { date } : {}),
          ...(date && remindMinutesBefore !== undefined ? { reminder: remindMinutesBefore } : {}),
          ...(repeat ? { repeat } : {}),
          ...(pageId ? { pageId } : {}),
          ...today(),
          ...zone,
        })),
      }),
  );

  tool(
    "update_task",
    {
      title: "Change a to-do",
      description: "Checks or unchecks a to-do, or changes its text, date or reminder. Its pageId, key and text come from list_tasks or list_agenda.",
      inputSchema: {
        pageId: id("page"),
        key: z.string().min(1),
        text: z.string().describe("Its text as it is now."),
        checked: z.boolean().optional(),
        newText: z.string().min(1).max(500).optional(),
        date: when.nullable().optional().describe("Its new day (2026-12-31) or day and time (2026-12-31T09:00); null removes it."),
        remindMinutesBefore: remind,
      },
      annotations: { ...write, idempotentHint: true },
    },
    async ({ pageId, key, text: now, checked, newText, date, remindMinutesBefore }) => {
      if (newText !== undefined || date !== undefined || remindMinutesBefore !== undefined)
        await call("PATCH", "/tasks", {
          pageId,
          key,
          text: now,
          ...(newText !== undefined ? { newText } : {}),
          ...(date !== undefined ? { date } : {}),
          ...(remindMinutesBefore !== undefined ? { reminder: remindMinutesBefore } : {}),
          ...zone,
        });
      if (checked !== undefined) await call("POST", "/tasks/check", { pageId, key, text: newText?.replace(/\s+/g, " ").trim() ?? now, checked, ...today() });
      return json({ ok: true });
    },
  );

  /** A column, as create_database and add_database_column take it. */
  const column = z.object({
    name: z.string().min(1).max(100),
    type: z.enum(["text", "number", "currency", "percent", "checkbox", "date", "select", "multi_select", "status", "person", "url", "email", "phone", "file"]),
    options: z
      .array(z.string().min(1).max(100))
      .max(100)
      .optional()
      .describe("For select and multi_select: the option names. A status column starts with Not started, In progress and Done."),
  });
  const addColumn = async (databaseId: string, c: z.infer<typeof column>) => {
    const options =
      c.type === "status"
        ? undefined
        : c.options?.map((name, i) => ({ id: randomUUID().slice(0, 8), name, color: OPTION_COLORS[(i + 1) % OPTION_COLORS.length] }));
    await call("POST", `/databases/${databaseId}/properties`, { name: c.name, type: c.type, config: options ? { options } : {} });
  };

  tool(
    "create_database",
    {
      title: "Create a database",
      description: "Creates a database (a table): a title column, then the columns given.",
      inputSchema: {
        spaceId: id("space"),
        parentId: z.string().nullable().optional().describe("The parent page's id; none for the root of the space."),
        title: z.string().max(500),
        columns: z.array(column).max(50).optional(),
      },
      annotations: write,
    },
    async ({ spaceId, parentId, title, columns: cols }) => {
      const { database } = await call<DatabaseAnswer>("POST", "/databases", { workspaceId: spaceId, parentId: parentId ?? null, title });
      // The columns a new database starts with, besides its title, give way to the ones asked for.
      if (cols?.length) for (const p of database.properties) if (p.type !== "title") await call("DELETE", `/databases/${database.id}/properties/${p.id}`);
      for (const c of cols ?? []) await addColumn(database.id, c);
      const { database: done } = await call<DatabaseAnswer>("GET", `/databases/${database.id}`);
      return json({ id: done.id, columns: columns(done.properties) });
    },
  );

  tool(
    "add_database_column",
    {
      title: "Add a column to a database",
      description: "Adds a column at the end of an existing database; its rows start empty in it.",
      inputSchema: { databaseId: id("database"), ...column.shape },
      annotations: write,
    },
    async ({ databaseId, ...c }) => {
      await addColumn(databaseId, c);
      const { database } = await call<DatabaseAnswer>("GET", `/databases/${databaseId}`);
      return json({ id: database.id, columns: columns(database.properties) });
    },
  );

  tool(
    "add_database_row",
    {
      title: "Add a row",
      description: "Adds a row to a database, with its cell values by column name and, optionally, page content in Markdown.",
      inputSchema: { databaseId: id("database"), values: cellValues, markdown: markdown.optional() },
      annotations: write,
    },
    async ({ databaseId, values, markdown: md }) => {
      const { row } = await call<{ row: { id: string } }>("POST", `/databases/${encodeURIComponent(databaseId)}/rows`, {
        values,
        ...(md ? { markdown: md } : {}),
      });
      return json({ id: row.id, created: true });
    },
  );

  tool(
    "update_database_row",
    {
      title: "Change a row",
      description: "Changes cells of a database row; cells not named stay as they are.",
      inputSchema: { databaseId: id("database"), rowId: id("row"), values: cellValues },
      annotations: { ...write, idempotentHint: true },
    },
    async ({ databaseId, rowId, values }) => {
      await call("PATCH", `/databases/${encodeURIComponent(databaseId)}/rows/${encodeURIComponent(rowId)}`, { values });
      return json({ ok: true });
    },
  );
}

/**
 * The MCP server (Streamable HTTP, without sessions), for AI agents such as Claude: each request is answered on its
 * own, with the tools of the token it carries. Tokens are personal API tokens, or tokens given to an app with OAuth.
 */
export const mcpRoutes: FastifyPluginAsync = async (app) => {
  const metadata = `${app.config.appUrl}/.well-known/oauth-protected-resource/mcp`;
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id",
    "access-control-expose-headers": "www-authenticate, mcp-session-id",
  };
  const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0", error: { code, message }, id: null });

  // Clients keep the list of tools they read when they connected. The session's id given then names the version of the
  // tools ("<version>.<random>"): on the first call of a client that has another version (Nootion was updated since, or
  // the token's access changed), or none (connected before ids were given), the answer first says that the tools
  // changed, and the client reads them again. Nothing else is kept of a session.
  const upToDate = new Set<string>();
  const seen = (client: string) => {
    if (upToDate.size >= 10_000) upToDate.delete(upToDate.values().next().value!);
    upToDate.add(client);
  };

  app.options("/mcp", async (_req, reply) =>
    reply
      .headers({ ...cors, "access-control-allow-methods": "GET, POST, DELETE, OPTIONS" })
      .status(204)
      .send(),
  );

  app.post("/mcp", async (req, reply) => {
    reply.headers(cors);
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const found = bearer ? findTokenUser(app.db, bearer) : null;
    if (!found) {
      // Tells the app where to sign in (OAuth discovery).
      return reply
        .status(401)
        .header("www-authenticate", `Bearer resource_metadata="${metadata}"${bearer ? ', error="invalid_token"' : ""}`)
        .send(rpcError(-32001, "Unauthorized"));
    }
    const { server, toolsVersion } = buildServer(apiCaller(app, req), found.scope);
    const messages = (Array.isArray(req.body) ? req.body : [req.body]) as ({ method?: unknown } | null | undefined)[];
    const asks = (method: string) => messages.some((m) => m?.method === method);
    const session = req.headers["mcp-session-id"];
    const client = `${typeof session === "string" ? session.slice(0, 100) : `token:${found.scope.tokenId}`} ${toolsVersion}`;
    const outdated = asks("tools/call") && !(typeof session === "string" && session.startsWith(`${toolsVersion}.`)) && !upToDate.has(client);
    if (outdated || asks("tools/list")) seen(client);
    // Only a stream can carry a notification before the answer.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: !outdated });
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    if (outdated) {
      const handle = transport.onmessage;
      let told = false;
      transport.onmessage = (message, extra) => {
        if (!told && "method" in message && message.method === "tools/call" && "id" in message) {
          told = true;
          void transport.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }, { relatedRequestId: message.id });
        }
        handle?.(message, extra);
      };
    }
    reply.hijack();
    for (const [k, v] of Object.entries(cors)) reply.raw.setHeader(k, v);
    if (asks("initialize")) reply.raw.setHeader("mcp-session-id", `${toolsVersion}.${randomUUID()}`);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  // Without sessions, there is no stream to open or session to end.
  for (const method of ["GET", "DELETE"] as const) {
    app.route({
      method,
      url: "/mcp",
      handler: async (_req, reply) =>
        reply
          .headers({ ...cors, allow: "POST" })
          .status(405)
          .send(rpcError(-32000, "Method not allowed.")),
    });
  }
};
