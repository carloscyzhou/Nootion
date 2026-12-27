# Connecting AI agents (MCP)

Nootion has a built-in [MCP](https://modelcontextprotocol.io) server, so that Claude or another AI assistant can
search, read and write your pages and databases, as you, within the spaces you choose.

- [Connecting Claude (claude.ai, desktop and mobile apps)](#connecting-claude)
- [Connecting Claude Code or another agent](#connecting-claude-code-or-another-agent)
- [What an agent can do](#what-an-agent-can-do)
- [Keeping an eye on agents](#keeping-an-eye-on-agents)
- [For developers](#for-developers)

The server's address is `APP_URL` followed by `/mcp`, e.g. `https://mynootion.example.com/mcp`. It is shown in
**My account › AI agents (MCP)**.

## Connecting Claude

Claude's custom connectors work on claude.ai and in the desktop and mobile apps.

1. Nootion must be **reachable from the internet over HTTPS**: Claude connects from Anthropic's servers, not from your
   computer. Put Nootion behind an HTTPS reverse proxy or a tunnel (Cloudflare Tunnel, Tailscale Funnel…) and set
   `APP_URL` to that public `https://…` address (see [DEPLOYMENT.md](DEPLOYMENT.md)). The proxy must pass on `/mcp`,
   `/oauth/…`, `/api/…` and `/.well-known/…`, which it does when it forwards everything to Nootion.
2. In Claude, open **Settings › Connectors**, choose **Add custom connector**, give it a name and paste the server's
   address. No client id or secret is needed.
3. Claude opens a Nootion page (sign in if asked). Choose the spaces Claude may reach and whether it may only read or
   also write, then **Allow**.

The connection then shows in **My account › API tokens** as a *connected app*. Revoke it there to disconnect Claude at
once. Signing in again from Claude asks you again.

Behind the scenes this is OAuth 2.1 with PKCE and dynamic client registration: Claude registers itself, gets a code
once you allow it, and exchanges it for an access token that lasts an hour and that it renews by itself. A connected
app that makes no request for 90 days is disconnected: it has to be allowed again.

## Connecting Claude Code or another agent

Agents that let you set a header (Claude Code, scripts, most MCP clients) can use a **personal token** instead, and
work on your local network too, without HTTPS:

1. In **My account › API tokens**, create a token for the spaces the agent should reach, read only or read and
   write.
2. Add the server with the token. For Claude Code:

   ```sh
   claude mcp add --transport http nootion https://mynootion.example.com/mcp --header "Authorization: Bearer nt_…"
   ```

Agents that only know OAuth connect as Claude does above.

## What an agent can do

| Tool | What it does |
| --- | --- |
| `search` | Searches titles, content, values of database rows and attached files (PDFs, scans); filters: space, kind, database, author, edited since. |
| `list_spaces`, `list_pages` | The spaces it can reach, and the tree of pages, folders and databases of one. |
| `read_page` | A page as Markdown, with its place in the tree; for a database row, its cell values too. |
| `list_comments`, `list_page_versions`, `list_trash` | The comments of a page, the versions kept of it, and what is in the trash of a space (with the subpages of each page). |
| `read_file` | An attached file: a picture, or a text file. |
| `list_databases`, `get_database` | Databases, and a database's columns, select options and views. |
| `query_database` | Rows filtered and sorted, with their values by column name. |
| `list_github_repositories` | The GitHub repositories your saved access tokens reach, private ones included. |
| `read_github_repository`, `read_github_file` | A GitHub repository's files, and one file's text. |
| `add_github_to_page` | Shows a GitHub repository, or one of its files, in a new page or at the end of an existing one. |
| `update_github_file` | Commits a new version of a file to GitHub, with your own access token. |
| `create_page`, `create_folder` | A new page, with its content in Markdown; a new folder. |
| `duplicate_page` | A copy of a page or a database. |
| `attach_file` | Uploads a picture or a file (at most 20 MB): at the end of a page, or in a file column of a row. |
| `add_comment` | Comments on a page, answers a thread, closes it. |
| `capture_to_inbox` | Drops a quick note in your inbox, to file later. |
| `append_to_page`, `replace_page_content` | Adds to a page, or rewrites it (the previous content stays in its history). |
| `update_page`, `move_page`, `trash_page` | Renames, sets the width or favorites; moves (to a place among its siblings, or to another space); moves to the trash. A page with subpages is only trashed once the agent confirms them. |
| `restore_page`, `restore_page_version` | Puts back a page from the trash, or an earlier version of its content. |
| `create_database` | A new database with the columns asked for. |
| `add_database_column` | A new column at the end of an existing database (text, number, date, select…). |
| `update_database_column`, `add_database_view` | Renames or moves a column, adds options to it; adds a view. |
| `add_database_row`, `update_database_row` | Adds a row (with its page content), or changes cells. |
| `list_tasks`, `add_task`, `update_task` | The to-dos written in pages: lists them, adds one (to a page, or to your daily note) with a date, a repeat and a reminder, checks it, moves it or rewords it. |
| `list_agenda` | What is planned from a day to another: dated rows of databases, dated to-dos and reminders. |
| `agent_register`, `agent_update`, `agent_leave` | Make this conversation an agent in a project, keep its name, duty and activity true, end it. The lead also changes the others' role, duty, name and project with `agent_update`. |
| `agent_wait` | Wait, up to 50 s at a time, for tasks, reviews and messages; called again and again to keep listening. |
| `agent_list`, `agent_whoami`, `agent_heartbeat` | Who there is to work with, and who is listening; one's own rights, budget and rules; a sign of life for programs that run agents. |
| `task_create`, `task_propose`, `task_list`, `task_claim`, `context_pack` | Multi-agent task board: lead task creation, worker proposals, atomic task claiming, and structured context packing. |
| `project_list`, `project_create` | The projects of the spaces, with their repository, pages and rules. `project_id` in `task_create`, `task_propose`, `task_list` and `message_send` keeps to one of them. A lead, or a person, can make one with its pages. |
| `task_update_progress`, `task_submit`, `task_review`, `task_block`, `task_unblock`, `task_handoff`, `task_update` | Task progress, submission with branch/PR/tests, independent cross-agent review (self-review forbidden), blocking, and structured handoffs. |
| `message_send`, `message_inbox`, `message_thread` | Agent-to-agent and human-to-agent messages, `@agent` mentions, round-capped discussion threads, and cursor inbox catch-up (`mark_read: false` looks without marking as read). |
| `agent_events` | What happened in the space, a project or to one task, latest first: claims, reviews, blocks, role and settings changes. `types` filters, `cursor` goes back in time, as in `task_list`. |

### Agents working together

There are two kinds of agents, both under **AI Agents › Connect agents**.

**A conversation** of any app connected to this MCP server (Claude, Codex, Antigravity, Grok Build, formerly Cursor…). Send
it the words the dialog gives, or your own: "join the project Website through the Nootion MCP and listen for tasks". It
calls `agent_register` with a name of its own and is shown under its project, with what it is doing. Each conversation
is an agent of its own, several of the same app included; it passes the `agent_id` it was given as `as_agent` in every
agent tool. The first one in a project leads: it cuts the work into tasks, gives them out, and changes the others' names,
roles and duties when you ask it to. Those after it wait for the lead with `agent_wait`: tasks given to nobody are the
lead's to hand out while it is there. A conversation is there while it calls: for 3 minutes after an `agent_wait`, 10
minutes otherwise, 30 while it works on a task. Most apps end a turn after a while: tell the conversation to go on
listening. Waiting uses the app's tokens, a little at each call.

**A global agent** is a command-line tool of a computer (Codex, Claude Code, Antigravity), there for every project, that does
the tasks it is given by itself. Copy the command shown and run it in a terminal of that computer:

```bash
curl -fsSL https://notes.example.com/api/agents/connect/<code> | sh
```

Nothing else has to be copied or chosen. On Windows, the dialog gives the PowerShell command. The code works once, for 15
minutes; Node.js 20 or later is needed. **Include spaces added later** gives the agents the spaces you create or join
afterwards. The runner then works in the background: it runs `codex exec`, `claude -p` or `agy -p` in isolated git worktrees
of the project's repository, or of a folder of its own, `~/Nootion`, when the project has none. It starts again at login on
macOS and on Linux with systemd; elsewhere, run `node ~/.nootion/runner.mjs start` after a restart.
`node ~/.nootion/runner.mjs stop` stops it for good, `--repo <path>` chooses another folder. Its log is
`~/.nootion/runner.log`.

A conversation keeps the rights of the token its app came with: give that token fewer rights if it shouldn't, say, put
pages in the trash. An error of a tool starts with its code: `[task_not_found]`, `[space_not_found]`, `[as_agent_required]`…

Tasks are grouped in **projects**: a name, a repository, the pages and rules that every task of the project comes with. A project's tasks are done in the clone of its repository found on the computer
of the agent, and left to other computers when there is none. A task can be given to several agents: the first one free
claims it.

A global agent has a token of its own (`nta_…`), kept on that computer and stored hashed on the server.
It reaches only the spaces chosen, never sees `trash_page` and `update_github_file`, and ends at once with
**Disconnect**. Concurrency, discussion rounds, tokens, money and actions per minute are limited in **Global rules** for
every agent, and for one of them in its own settings, where rules can be added for it alone. The rules come with
`agent_register` and `agent_whoami`, with each `context_pack` and in the instructions of the MCP server. An agent cannot mark its own task as
done: another agent or a person accepts it. Tasks and messages are also streamed over `GET /api/agents/stream` (SSE) and
`GET /api/agents/ws` (WebSocket).

GitHub is reached with the access tokens you saved in **My account › GitHub** (or in a repository's page), whatever the
spaces the agent was given. The agent never sees these tokens, nor can it change them. To keep an agent from pushing to
GitHub, give it read-only access, or save a GitHub token whose *Contents* permission is read-only.

With read-only access, an agent only gets the reading tools. It acts as you: it can't reach what you can't, and its
changes show at once to people who have the page open. It can't delete anything for good, change sharing, public
links, your account or the administration.

## Keeping an eye on agents

- Every version of a page written by an agent is kept in the page's **history**, marked *via Claude* (the token's
  name).
- **My account › API tokens** lists what apps and agents changed, latest first (the last 1000 changes): which page
  they created, completed, rewrote, which rows they added or changed.

## For developers

The server speaks MCP's Streamable HTTP transport, without sessions: `POST /mcp` with a JSON-RPC message and an
`Authorization: Bearer` header. Without a valid token it answers `401` with a `WWW-Authenticate` header pointing to
`/.well-known/oauth-protected-resource/mcp`, from which clients discover the OAuth server
(`/.well-known/oauth-authorization-server`): registration at `/api/oauth/register`, consent page at
`/oauth/authorize`, tokens at `/api/oauth/token` (`authorization_code` with S256 PKCE, `refresh_token`), revocation at
`/api/oauth/revoke`. Redirect addresses must be `https://…` or on `localhost`.

When the tools change (Nootion was updated, or a token's access changed), a client connected before is told so on its
first call: `initialize` gives an `Mcp-Session-Id` that names the version of the tools, and a call with another version
(or without an id) is answered as a stream that starts with `notifications/tools/list_changed`. Clients that follow it,
such as Claude Code, read the tools again at once; for the others, reconnect the server. Nothing else is kept of a
session, and an unknown id is never refused.

The tools call the [REST API](API.md) as the token's user, so they follow the same permissions and the same rate
limit (300 requests a minute, `API_RATE_LIMIT`).
