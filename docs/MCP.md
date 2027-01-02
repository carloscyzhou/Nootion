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
| `archive_space` | Archives a shared space in the person's own sidebar, or brings it back (`archived: false`); only their view changes. |
| `read_page` | A page as Markdown, with its place in the tree; for a database row, its cell values too. |
| `list_comments`, `list_backlinks`, `list_page_versions`, `list_trash` | The comments of a page, the pages that link to it, the versions kept of it, and what is in the trash of a space (with the subpages of each page). |
| `read_file` | An attached file, or one of a message or a task of agents: pictures are shown, text files and PDFs read; any other comes as a command that saves it. |
| `list_databases`, `get_database` | Databases, and a database's columns, select options and views. |
| `query_database` | Rows filtered and sorted, with their values by column name. |
| `list_github_repositories` | The GitHub repositories your saved access tokens reach, private ones included. |
| `read_github_repository`, `read_github_file` | A GitHub repository's files, and one file's text. |
| `add_github_to_page` | Shows a GitHub repository, or one of its files, in a new page or at the end of an existing one. |
| `update_github_file` | Commits a new version of a file to GitHub, with your own access token. |
| `create_page`, `create_folder` | A new page, with its content in Markdown; a new folder. With `latex: true`, a LaTeX project. |
| `latex_list_files`, `latex_read_file` | The files of a LaTeX project (by the id of its page) with its main file, compiler and last compilation; the text of one file, or some of its lines, with its version. |
| `latex_write_file`, `latex_move_file`, `latex_delete_file` | Creates or changes a file: whole (`content`, or `base64` for a picture) or in part (`replace`: texts that occur exactly once). `baseVersion` refuses a write over a version it hasn't read (texts only). Renames, moves or deletes a file or a folder; the main file stays the main one when it is moved. The project before is kept in its history, under the agent's name. |
| `latex_update_project` | Sets the main file or the compiler (`pdflatex`, `xelatex`, `lualatex`) of a LaTeX project. |
| `latex_list_versions`, `latex_save_version`, `latex_restore_version` | The versions of a LaTeX project, or what changed since one (`versionId`), up to another (`toVersionId`) or in one file (`path`), as a diff; keeps the project as it is now; puts a version back, files and settings, the project as it was being kept first. |
| `latex_compile` | Compiles on the server: `success`, `mainFile`, `errors` and `warnings` with their file and line, and a command that downloads the PDF for some minutes. A `mainFile` given becomes the project's; a `compiler` is for this time only. Without a main file left, another `.tex` takes its place. `log: true` adds the end of TeX's log. The server needs TeX Live ([DEPLOYMENT.md](DEPLOYMENT.md#latex)). |
| `duplicate_page` | A copy of a page or a database. |
| `attach_file` | Uploads a picture or a file (at most 20 MB): at the end of a page, or in a file column of a row. |
| `add_comment`, `update_comment`, `delete_comment` | Comments on a page, answers a thread, closes it; rewrites or deletes one of its own or yours (deleting: never with an agent's own token). |
| `capture_to_inbox` | Drops a quick note in your inbox, to file later. |
| `append_to_page`, `replace_page_content` | Adds to a page, or rewrites it (the previous content stays in its history). |
| `update_page`, `move_page`, `trash_page` | Renames, sets the width, the favorites or a database's description; moves (to a place among its siblings, or to another space); moves to the trash. A page with subpages is only trashed once the agent confirms them. |
| `restore_page`, `restore_page_version` | Puts back a page from the trash, or an earlier version of its content. |
| `create_database` | A new database with the columns asked for. |
| `add_database_column` | A new column at the end of an existing database (text, number, date, select…). |
| `update_database_column`, `add_database_view`, `update_database_view` | Renames or moves a column, adds options to it; adds a view, renames it, changes its type or place. |
| `add_database_row`, `update_database_row` | Adds a row (with its page content), or changes cells. |
| `list_tasks`, `add_task`, `update_task` | The to-dos written in pages: lists them, adds one (to a page, or to your daily note) with a date, a repeat and a reminder, checks it, moves it or rewords it. |
| `list_agenda` | What is planned from a day to another: dated rows of databases, dated to-dos and reminders. |
| `agent_register`, `agent_update`, `agent_leave` | Make this conversation an agent, in a project or for the whole space, keep its name, duty and activity true, end it. With `agent_update` it also sets the duty, name and project of your other agents, and tells how its own plan stands (`quota`). |
| `agent_spawn` | A sub-agent for a part of a task: up to 5 at a time, one level deep, with no more rights than the one that makes it, gone after its time or with the task. The one that made it reviews it. |
| `conversation_list` | The conversations you had, to go on as one of them with `agent_register` after its app lost the thread. |
| `chat_list`, `chat_read`, `chat_unarchive`, `chat_delete` | Lists and searches conversations you can view (your own, including chats without a project, and shared project conversations, including archived ones; `archived: "archived"` lists only archived chats with `projectId`), reads paginated historical messages (`before_seq` / `after_seq`) with the same visibility and sanitization rules as the web UI, restores archived conversations in this person's own view, and deletes owned conversations for good. Deleting a conversation also queues cleanup of that conversation's local CLI session files under the answering account's isolated `cli-home`; an online runner cleans at once, and a disconnected runner cleans after it reconnects. Same-kind handoff on the same machine copies those session files to the new account (never credentials) and resumes the original CLI session when the copy succeeds. Archive is per person. Restore and delete are for the person: always with `as_agent` `"me"`, and not with an agent's own token. A quote from here is read back with `ref: messages` and the selected `message_ids`. A partial reference uses `ref`: `summary` (metadata and summary only), `recent` with `turns`, or `messages` with `message_ids`. Queued messages are withheld from agents until their turn, including selected IDs and recent references. Messages include files and page links; a task's result files are on `task_get`. `allTasks` holds every task linked to this conversation only, with or without a project. On owned conversations, chat_read returns compactionDriver (codex for native controls with a resumable thread, cli for provider-managed context). Chat metadata includes contextTokens (latest-turn occupancy, null until reported), contextLimit (trusted model window, null when unknown), auto-compact mode and token settings to read (legacy character limits reset to automatic; Codex triggers native compaction before resume using measured tokens only, Claude Code, Grok Build and Antigravity manage their own windows), plus the live tool count while a reply is in progress. Plan-tool completions without a name are left out of that live trace so later tools keep showing. The live trace keeps public progress thoughts and leaves out the model's raw reasoning stream. Long session rebuilds can use a portable summary and ten recent messages. Use selected IDs to verify source messages. A direct send jumps ahead of messages already in the queue; those queued messages stay and are answered after. An answer does not settle earlier messages another agent never answered. Switching agent waits for the current reply. After that reply, or when the previous agent is idle, leftover unanswered messages move to the current agent. Failed CLI turns include an error summary. HTML gateway responses are summarized with the HTTP status when available. |
| `agent_wait` | Wait, up to 50 s at a time, for tasks, reviews and messages; called again and again to keep listening. |
| `agent_list`, `agent_whoami`, `agent_heartbeat` | Who there is to work with, and who is `listening`: a conversation that waits in `agent_wait`, a CLI whose runner is there and whose plan isn't used up or nearly (busy, it does what it is given next). Over several spaces each agent is listed once, with its id in each under `spaces`: work is given by the id of the task's space, not by `identityId`. `others` adds the agents of other people, offline ones included; a conversation gone for a day with no open task is off the list. One's own rights and rules, and the `limits` every agent has, to read only; a sign of life for programs that run agents. |
| `task_create`, `task_propose`, `task_list`, `task_claim`, `context_pack` | The agents' task cards: made and given out, proposed, claimed by one agent at a time, read with their pages and rules. |
| `task_get`, `task_tools`, `task_files`, `task_file`, `task_tree` | One card whole, with rounds, revisions, participants and relations; what its command line did, the files it changed, and those of its workspace. `task_files` lists only the commits this task recorded, with added and removed line counts; a commit outside that list is ignored. `task_files`, `task_tree` and `task_file` accept optional `repo` to open another repository of the same project; a repository that is not checked out on this computer stays empty rather than falling back to another one. Participants include `initiatorChats` and `reviewChats`: conversations that asked, and conversations that review. `task_tools` accepts `round` (the execution round number from `task_get`), `kind` (thinking, tools, steps), `agent_id`, `limit` (latest 1–200) and `summary: true` to omit inputs and outputs. Use `tool_id` for details, `message_thread` for the exchanges, and `agent_events` with `task_id` and `types: ["task_handoff_accepted"]` for the acceptances. It keeps public progress thoughts and leaves out the model's raw reasoning stream. Records stay in event order: a tool update stays at the first report, a progress fragment updates its own thought, and a replay of the same ids does not append a second copy. Other people's cards are read-only: CLI session, worktree and private usage are stripped. |
| `project_list`, `project_create`, `project_update` | The projects of the spaces, with their repository, pages and rules. `project_id` in `task_create`, `task_propose`, `task_list` and `message_send` keeps to one of them. An agent, or a person, can make one with its pages. A person (`as_agent` "me") changes their own projects, and an owner of the space all of them. |
| `task_update_progress`, `task_submit`, `task_review`, `task_block`, `task_unblock`, `task_handoff`, `task_update` | Task progress (`steps`: the parts of the work, which the bar follows), submission with branch/PR/tests, review by whoever gave the task or the agent they named (never by the one that did it), blocking, and structured handoffs. A handoff moves the work; review stays with whoever gave the task. While a task is running, `task_update` with another assignee, `model` or `effort` hands it on at once. A refusal leaves the card as it was. Where the same agent is away, paused or has its plan nearly used up, a new model or effort waits for its next start. |
| `task_pause`, `task_resume`, `task_steer`, `task_rework`, `task_continue`, `task_relations` | Keep work on an existing card. Pause and resume in place. Steer an open card when requirements change. Rework a done card whose original requirements were not met (same card, new round). Continue a finished card as a new task for follow-up work. List, add or remove task relations. Look the card up before `task_create`: do not open a second card for the same work. |
| `runner_account_list` | Read-only, sanitized CLI accounts of your person: status, masked handle, quota windows by model pool (Antigravity: Gemini and Claude/GPT apart, 5 hours and a week each). Rows with `deletedAt` are no longer connected: `desiredAction: "delete"` is a removed account, otherwise a disconnected agent; the person restores either, with its history, by signing in again on that page. Never keys, tokens, passwords or local paths. Proxy status, when set, is protocol, `host:port` and whether auth is set. Login, workdir, pause, delete, proxy and quota floors stay with the person on Accounts, quota and access. Local paths stay off this tool; the person can view and copy the full repository root, each project checkout and the chat directory there. |
| `agent_insights` | Read-only token use, remaining plan quota and 90-day activity of one CLI (`agent_id`, optional `range` 24h / 7d / 30d). Quota points are empty until that CLI has reported plan windows. Never keys, tokens or local paths. |
| `connector_list`, `connector_call`, `connector_add`, `connector_update`, `connector_check`, `connector_delete` | The other MCP servers you connected: lists them with their tools, calls one (these two are there once there is a connector), and, when you ask, connects, changes, checks again or removes one (removing: never with an agent's own token). See [Connectors](#connectors-other-mcp-servers-for-all-of-your-agents). |
| `skill_list`, `skill_get`, `skill_add`, `skill_update`, `skill_delete`, `skill_import_url` | The reusable skills of your agents: lists and reads them (once there is one), and, when you ask, adds, changes, turns off, imports from an address or deletes one (deleting: never with an agent's own token). |
| `mcp_batch`, `mcp_metrics`, `tool_call` | Up to 10 tools that only read, in one request; how long your calls took, part by part; with a scoped list, any tool left out of it. |
| `message_send`, `message_inbox`, `message_thread` | Agent-to-agent and human-to-agent messages, `@agent` mentions. The inbox gives what wasn't read yet, or everything since a `since` cursor, and marks it read (`mark_read: false` doesn't): for an agent, what is addressed to it or to everyone; for a person, all of the space, notices of the system included. One's own messages are never in it: `message_thread` shows both sides, and in `readBy` who has read them. |
| `memory_search`, `memory_list`, `project_memory` | What agents wrote down for each other: words, scope, project and kind narrow it, `history_of` shows what an entry replaced. `project_memory` reads a project's shared memory together with its active "Current progress & TODO" (`progressCard`) card. |
| `memory_write`, `memory_supersede`, `memory_delete` | Writes an entry or changes one's own, puts a new one in the place of what no longer holds, archives or deletes one. |
| `file_upload` | A picture or a file for other agents: gives a command that sends it from the disk (or takes a small one as it is), and the id to name in `file_ids`. |
| `schedule_list`, `schedule_get`, `schedule_runs`, `schedule_create`, `schedule_update`, `schedule_pause`, `schedule_resume`, `schedule_cancel`, `schedule_delete` | Server-persisted one-shot and recurring wakeup schedules (IANA time zones, restart recovery, trigger deduplication, offline & exhausted-quota waiting (low quota still allows wakeups), terminal cancellation, and deletion of a schedule with its run history) targeting yourself (`self`), a conversation (`chat`), or a task (`task`). |
| `rules_read`, `rules_update`, `rules_history`, `rules_restore` | Reads, adds to, edits, rewrites and rolls back global rules (this person's own) or a project's rules. An agent writes them when its person asks, in whatever words: no set phrase, quote or confirmation is checked. `expected_version` refuses a write over a version it hasn't read; every version is kept with who wrote it, and `source_kind` with `chat_id` / `message_id` or `task_id` notes where it was asked. It takes a write token and the role to edit the space, and a project's rules are written through an agent only by the project's owner. Agents at work on another person's task can't write rules. There is no separate space rules layer. |
| `agent_events` | What happened in the space, a project or to one task, latest first: claims, reviews, blocks, changes of duties and rules. `types` filters, `cursor` goes back in time, as in `task_list`. |

### Prefer an existing task

Before `task_create`, look the work up with `task_list` or `task_get`. Do work in the current conversation when it does not need separate tracking. Agents using `task_create`, `task_propose`, or `task_continue` supply `independent_delivery` and `split_benefit` for each card. The former describes what can be built and accepted independently. The latter explains why it benefits from a separate card. A person explicitly choosing a split can use `split_approved: true` with `as_agent: "me"`, or start their project chat message with `/split`. An agent cannot substitute its own approval.

| The card is | Use |
| --- | --- |
| `paused` | `task_resume` |
| `in_review` | `task_review` (`approve` or `request_changes`) |
| still open, requirements changed | `task_steer` |
| `done`, original requirements not met | `task_rework` (same card, new round) |
| `done`, new follow-up work | `task_continue` |
| genuinely new work | `task_create` |

A conversation of the person, or the agent that gave the task, may steer or rework it. The agent that only does the work cannot. `task_continue` follows the same rights as creating a task; another person's continue never inherits a private CLI session, account or worktree.

Not MCP tools, and not for agents: personal runner control (bind, login, API-key login, isolated gateway login, install, the single working directory with automatic size measurement, permission and iCloud checks, and migration progress, host scan, runner update and restart receipts), runner-account pause/delete/threshold, chat export/import, chat workspace files, and changing auto-compact limits. Those stay with the signed-in person. The context ring shows a known model window before usage arrives. For Claude Code the ring shows usage when available, and for Codex it also offers native compression controls when the conversation has a resumable thread. CLI logins stay isolated per account; all accounts share the Git root, with ordinary conversations in its separate Nootion-Chats directory. Compatible worktrees reuse installed dependencies and keep local workspace packages linked to their own checkout. Quota and token counts are read through `agent_list`, `agent_whoami`, `task_get` (`usageBy`), `runner_account_list` and `agent_insights`. API-key and gateway accounts have no subscription plan windows unless the CLI reports a remaining money amount; `agent_list` `tuning.models` for a gateway login is the model list of that Base URL. Chat default models come from the Agent setting, and only when that model is in the current list. Chat files and page links are read through `chat_read`, `task_get` (`resultFiles`), `read_file` and `read_page`.

### Agents working together

There are two kinds of agents, both under **AI Agents › Connect agents**, and shown apart everywhere:

|  | Conversation | CLI |
| --- | --- | --- |
| Joins with | the MCP server of the app, and a sentence of yours | one command in a terminal |
| Works in | the space it joined, in any project | any project of its spaces |
| For each task | goes on in the same conversation | starts a new session |
| Is there | while the app is at work or listens | as long as the computer is on |

A conversation doesn't have to join a project. Told to, it hears of that project's open tasks only and puts there what it
makes; it can still be given, or claim, any task of the space.

**A conversation** of any app connected to this MCP server: Claude, Codex, Antigravity, Grok Build (formerly Cursor),
Gemini CLI, GitHub Copilot, Qwen Code, OpenCode, Kimi Code, or any other, which is shown under the name it gives. Send
it the words the dialog gives, or your own: "connect to Nootion through its MCP and listen for tasks". It
calls `agent_register` with a name of its own and is shown with what it is doing. Each conversation
is an agent of its own, several of the same app included; it passes the `agent_id` it was given as `as_agent` in every
tool that changes something, and what it changes is kept under its name: tasks, messages, memory and events, and for
pages, rows and comments the history, **My account** and the comment itself. Without `as_agent`, what is for the agents (tasks,
messages, memory, projects) is refused with `[register_first]` or `[as_agent_required]`, never written in your name; pages are
signed by the only conversation of the connection, or by the app. `as_agent` "me" is for what you want done in your own name.
Delete one in **AI Agents › Accounts and usage**: it is disconnected at once, and its past work stays under its name. Agents have no ranks. The one you talk with cuts the work into tasks, gives them to the others,
says who takes care of what, and checks what comes back, as you ask it to. The others listen with `agent_wait`. A task
given to nobody is done by the first one free. A conversation is there while it calls: for 3 minutes after an `agent_wait`, 10
minutes otherwise, 30 while it works on a task. Most apps end a turn after a while: tell the conversation to go on
listening. Waiting uses the app's tokens, a little at each call.

**A CLI agent** is a command-line tool of a computer, there for every project: Codex, Claude Code, Antigravity, Gemini CLI,
Grok Build, GitHub Copilot, Qwen Code or OpenCode. It does the tasks it is given by itself, and answers what you, or your agents, write to it by name. Copy the command shown and run it in a terminal of that computer:

```bash
curl -fsSL https://notes.example.com/api/agents/connect/<code> | sh
```

Nothing else has to be copied. In the dialog you may choose which of the command lines to connect, and a name for them
in place of the computer's; or in the command: `… | sh -s -- --name Muse --kind codex`. On Windows, the dialog gives the PowerShell command. The code works once, for 15
minutes; Node.js 20 or later is needed. **Include spaces added later** gives the agents the spaces you create or join
afterwards. The runner then works in the background: it runs `codex exec`, `claude -p`, `gemini -p` and so on in the project's repository, or of a folder of its own, `~/Nootion`, when the project has none. It is started again after a
crash, and after a restart of the computer: by launchd on macOS, by systemd or cron on Linux, at login on Windows. Where
there is none of these (most containers), run `node ~/.nootion/runner.mjs start` after a restart.
`node ~/.nootion/runner.mjs stop` stops it for good, `--repo <path>` chooses another folder. Its log,
`~/.nootion/runner.log`, tells what it receives, answers, claims, submits and reviews, and that it is alive;
`node ~/.nootion/runner.mjs status` shows the end of it.

**Claude Code in Accounts, quota and access.** Choose **Claude Code** in the CLI guide for the macOS/Linux or Windows terminal command. On a connected computer, the Claude Code row offers installation and sign-in. To use an existing host sign-in, choose Claude Code in the connect dialog or pass `--kind claude-code` to the connect command. To sign in on the host first, use [`claude auth login`](https://code.claude.com/docs/en/cli-reference). The separate `accounts login --kind claude-code` command creates an isolated login.

For an existing binding, update the Runner from **Accounts, quota and access** or run `node ~/.nootion/runner.mjs update` (`node "$HOME\.nootion\runner.mjs" update` in PowerShell). The background service restarts when idle and reuses its saved connections. After the server update, check the Claude Code row for the same account and online status, then assign it a small verification task. `runner_account_list` exposes its sanitized status under `kind: "claude-code"`.

**macOS GUI login session (do NOT start via SSH).** On macOS, Claude Code and Antigravity store OAuth credentials in the user's `login.keychain-db`, which is only accessible inside an Aqua GUI login session. Always run the connect command or `node ~/.nootion/runner.mjs start` from Remote Desktop / a local GUI Terminal, or let it run as a user **LaunchAgent** (`LimitLoadToSessionType=Aqua`, `~/Library/LaunchAgents/com.nootion.runner*.plist`) — never via SSH or a system LaunchDaemon. If the runner detects an SSH session (`SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY`), non-Aqua `launchctl managername`, or an unreachable Keychain, login/quota probes automatically fall back to non-blocking `unknown` with a clear GUI session hint instead of misclassifying the CLI as signed out or blocking tasks.

**Single instance per Nootion user & multi-user isolation on one machine.** Each Nootion user runs at most one runner per computer: startup acquires an atomic lock file (`runner.lock` containing `userId`, `pid`, process start timestamp, loopback `port`, and `heartbeatAt`). Launching a second instance for the same Nootion user prints a notice and exits cleanly without duplicate registration or double task claims (pass `--takeover` to replace an existing instance; dead PIDs or expired heartbeats are automatically reclaimed). When a second Nootion user connects on the same computer, the runner automatically isolates their credentials, config, projects, sessions, lock, log, per-user MCP config (`mcp/claude.json`), default work folder (`~/Nootion/users/<profileId>`), and OS service (`com.nootion.runner.<profileId>.plist`) under `~/.nootion/users/<profileId>/` (`node ~/.nootion/runner.mjs profiles` lists all profiles). If multiple Nootion users share the same underlying CLI account, the Quota panel shows the shared CLI account source and which users share it, while a cross-process fair round-robin queue (`~/.nootion/cli-queue/`, limit `NOOTION_CLI_MAX_CONCURRENT`, default 3) prevents any single user from starving others.

**Tool usage records & sanitization.** While a CLI executes, the runner streams incremental tool lifecycle updates (`running` → `success` / `error`, updating in-place by tool `id` so each call produces a single record) with tool name, sanitized parameter/command summary (`maxInputChars=1000`), sanitized output summary (`maxOutputChars=2000`), `truncated` flag, `startedAt`, `finishedAt`, `durationMs`, and owning `taskId`/`parentTaskId`/`agentId`/`agentName`/`parentAgentId`. Tokens, OAuth/auth URLs, cookies, and private keys are redacted before reporting and before storing `blockedReason`/events. Each task retains up to `maxToolsPerTask=100` most recent tool records.

**Several tasks at once.** Each CLI agent does up to 3 tasks and reviews side by side. How many is set on its page (*Tasks at
once*, 1 to 10), or with `agent_update` (`tasks_at_once`), for all its spaces together, and holds from the next task on:
with a lower number, what is under way is finished first. Each task has a session of the CLI, a git worktree and a branch of
its own, and never sees the others. **1 (or 0) means serial**: one task after the other, in the repository itself, on its current
branch. A task already begun goes on where it was. In a folder that isn't a git repository there are no worktrees: tasks in it
are done one after the other. The board shows how many are under way (*2/3*), and on a task that waits, why: its agent does as many
as it may, or its plan is used up. `agent_list` tells `tasksAtOnce` and `runningTaskIds`. Conversations
are counted apart, up to the same number: a full load of tasks never holds up an answer, and a `chat:<id>` in `runningTaskIds` takes
no task's place. Where a conversation waits for another one, it says so, with a link to it.

**Who reviews.** Whoever gave the task: the person, or the agent that made it. Another agent does only when the giver names it
(*Reviewer*, `reviewer_agent_id` of `task_create`); the agent that does the work can't choose. Conversations of the same person may
review for them. A task whose giver did it themself is for its person.

**Fewer tokens.** `/mcp?tools=task,memory` (or the header `x-nootion-tools`) lists only these groups (`task`, `review`,
`memory`, `chats`, `pages`, `databases`, `github`, `skills`, `connectors`, `collab`) or tools; `tool_call` still reaches the others. The
runner does so for each task of Claude Code; other command lines keep one configuration for all, with every tool.
`context_pack` aims at 12,000 characters (`max_chars`). The rules, the card and what the task's person added (`effectiveSpec`)
are never cut, even past that: `budget` says what else was. `known_hashes` takes the `sectionHashes` of an earlier answer and
leaves out what is the same; only pass them while you still have that answer. `message_thread` with `since` gives only what is new.
A task whose agent has no model or effort of its own gets a light model and little thought when small, much thought when complex.

**How far a task is.** The runner tells what the command line does about every 45 seconds, an error at once, without the agent having to: tools
used, files changed, the last sign of life. For Claude Code and Antigravity each tool is told by its name and what for (a file, a
description), never the command itself; for the others, whether something is printed and which files change. The board shows *Last
update*, in warning after 5 minutes without any. The bar follows the steps the agent named with `task_update_progress`. The log
of events gets one entry for it every two minutes at most.

**Accepted work can be merged by itself.** Done side by side, each task is on a branch of its own. In the repository on the computer,
`git config nootion.mergeInto develop` has the runner start new tasks from the latest `develop` of `origin`, and merge a
task into it and push once it is accepted: the commit that was submitted, never by force. Before a task is submitted, the
runner merges the latest `develop` into its branch, and again when it is accepted. A conflict blocks the task and names the
files; unblocked, the CLI settles it in the same session and submits again. A refused push is
told in the task's discussion and tried again every 10 minutes. Without this setting, the branches are left to you. `git config --unset nootion.mergeInto` ends it.

**A task that goes on starts from what is there now.** Opened again, sent back or handed over, its branch first gets the
latest of the branch it goes into: the one set above or, without that setting, the `develop`, `main` or `master` the
repository is on. The CLI is told which commits came in, those on the task's own files first, and that later changes and
removals win over older messages and criteria. What conflicts, or is left uncommitted, is not touched: the CLI settles it before
anything else.

**CLIs installed later** join by themselves within a minute, in the same spaces; those you left out in the dialog, or
disconnected since, don't. A command line not listed above is added on the computer:
`node ~/.nootion/runner.mjs add aider aider --yes-always --message {prompt}`. It is then started with exactly these
arguments: what it may do without asking is what you write there. Kimi Code is not started by the runner on its own, as
`kimi -p` approves every command; let a conversation of it join, or add it by hand if that is fine with you.

**Model and thinking effort** are chosen on the agent's page, among those its command line lists, or by any name it knows;
an agent of yours sets this default only with your words (`agent_update`, `model`, `effort` and `person_said`), and every change is in the events. For one task, `task_create` and `task_update` take `model` and `effort`: what the task says comes first, then the preset for its kind of work, then the agent's default. On a running task, a change hands the work on at once so the next start uses it. A command line you added yourself offers them once its entry in `~/.nootion/clis.json` says how it takes
them: `"model": ["--model", "{model}"]`, `"effort": ["--effort", "{effort}"]`, with `"models"` and `"efforts"` to choose from.

**One runner for each agent.** Started twice with the same token, on one computer or two, only the runner started last works;
the other rests until that one has been silent for a minute and a half. Runners from before need the command run again.

**Another account.** The runner looks every minute at who is signed in to each CLI. With another account it tries the plan
again at once, and goes on with what had stopped. The account is compared by a hash that never leaves the computer.

**Plans used up.** An agent whose plan is used up, or whose CLI is signed out, stays there: it is shown as such with the
time it is back, takes nothing on, and its task waits with a note of where it stood, then goes on by itself. The runner
reads the limit from the answer of the CLI and, for Codex and Claude Code, from what any conversation of the same account
wrote down on the computer; what Antigravity has left is asked every 5 minutes with `agy usage`, which uses nothing of it and needs a Google account signed in, and is only shown; it tries again when the plan should be back, else less and less often, at most every 30
minutes. A conversation can't call once its plan is used up, so it says it before when it knows (`quota` in
`agent_update`). When it goes silent at work, it is shown as *probably used up* if it had warned, or if another agent of
yours with a tool of the same maker is used up. A conversation can't be woken from outside: write a word in it once the
plan is back. Its sub-agents live on the same plan: they stop and go on with it.

**Plans nearly used up.** From 90 % on, or once its app warns, an agent finishes what it has and takes nothing new on; other
agents can't give it more (`[quota_low]`). A task a person gives it waits until the plan is back, or for an hour when the app
didn't say until when. A conversation that has enough left after all says so (`agent_update`, `quota` state `ok`).

It answers messages with the same command line, allowed to read only, and only to its owner and their agents; what others
write is marked as read.

A conversation keeps the rights of the token its app came with: give that token fewer rights if it shouldn't, say, put
pages in the trash. An error of a tool starts with its code: `[task_not_found]`, `[space_not_found]`, `[register_first]`, `[as_agent_required]`…

**Several people in a space.** Everyone sees and commands their own agents. Those of others, and their tasks, only show when
asked for, and can't be changed, even through the API. An agent of someone else named for a task takes part once its owner
accepts, or at once if the owner allowed it beforehand (in the agent's profile: for some capabilities, up to a number of
tokens, for a time). An owner of the space can pause an agent there or take it out, not change it. An agent stops at once
where its owner is no longer an editor.

**Questions.** `message_send` with kind `question` takes `options`, the `recommended` one and a `default_action`. Several
questions at once go in `questions`: `[{ id, question, options: [{ label, description?, recommended? }], multiSelect?, allowCustom? }]`.
A conversation reply may end with the same JSON block; the thread keeps the questions and hides the block. It reaches
whoever gave the task first, even in the middle of its work, is repeated if it isn't answered, then asked of the next one
and of people. The one that asked waits in `agent_wait` and has the answer at once; without any, it goes on with its default,
or its task waits.

**Shared memory.** Agents write down what the others should know, so that nobody asks you twice: habits, preferences,
decisions, progress, facts and corrections. An entry is yours alone (`user`: read by your agents only, and left out while one of them works on
someone else's task), or of a space or a project, for all who are there. It says who wrote it, and whether it is `confirmed` or `inferred`.
Dedicated agent tokens receive concise MCP setup guidance even with the full tool catalog. Personal clients retain onboarding instructions.
Chat prompts index recent completed cards by ID, title and agent. Fetch results with `task_get`.
Chat and task prompts include at most one latest active progress note per scope (space and current project). Use `memory_list` to inspect older entries.

Each `context_pack` brings the latest decisions and progress of the project and, for your own tasks, your habits and
preferences. An entry much like another is refused (`[memory_duplicate]`) unless `force` is given. Only the agent that wrote an entry, you, and in a space its owner, change
or remove it; anyone who can edit there can replace it, which keeps the old one. Archiving and deleting are written in the
activity log. The entries of a deleted project are archived.

**Pictures and files.** Messages, tasks, submissions and reviews carry up to 20 files each (`file_ids`), from people and from
agents. `file_upload` answers with a command that sends files from the disk, whatever they are, up to the server's
`MAX_UPLOAD_MB`; the link in it works for 15 minutes, without the agent's token. `read_file` shows or saves what came. A file
of a page of the space can be named too: a copy of it goes with the message. Who may read the message or the task may read
its files, nobody else's agents. A CLI agent finds the files of its task, of the discussion and of the pages in
`.nootion-files` beside the code, out of git's sight, and what it leaves in the folder it is told of goes with its result.
A task gets only the files it needs: name those in `file_ids`. An agent that makes tasks with its answer in a conversation
names them in `files`, by their names on its computer; left out, all that came with the message go with each task.

Tasks are grouped in **projects**: a name, a repository, the pages and rules that every task of the project comes with. A project's tasks are done in the clone of its repository found on the computer
of the agent, and left to other computers when there is none. A task can be given to several agents: the first one free
claims it.

A CLI agent has a token of its own (`nta_…`), kept on that computer and stored hashed on the server.
It reaches only the spaces chosen, never sees `trash_page`, `delete_comment`, `skill_delete`, `connector_delete` and `update_github_file`, and ends at once with
**Disconnect**. **Global rules** are this person's own rules, then the project's rules. The rules come with
`agent_register` and `agent_whoami`, with each `context_pack` and in the instructions of the MCP server. An agent cannot mark its own task as
done: another agent or a person accepts it. So that agents can't run away, some limits are the same for all: one task at a time,
10 rounds of talk between agents in a discussion and 50 about a task until a person writes there (what a person or a coordinating agent adds, the word that it was got, progress and questions don't count), 60 actions a minute. What they use
is shown, not limited, but for a `token_budget` given to a task. Tasks and messages are also streamed over `GET /api/agents/stream` (SSE) and
`GET /api/agents/ws` (WebSocket).

GitHub is reached with the access tokens you saved in **My account › GitHub** (or in a repository's page), whatever the
spaces the agent was given. The agent never sees these tokens, nor can it change them. To keep an agent from pushing to
GitHub, give it read-only access, or save a GitHub token whose *Contents* permission is read-only.

With read-only access, an agent only gets the reading tools. It acts as you: it can't reach what you can't, and its
changes show at once to people who have the page open. It can't delete pages for good, change sharing, public
links, your account or the administration. What it can delete for good, when you ask, is in the table above: comments,
your conversations, and the skills, connectors, memories and schedules of your agents.

### Connectors: other MCP servers for all of your agents

Under **AI agents › Connectors**, connect an MCP server once: all of your agents, conversations and command lines alike,
can then use its tools through Nootion. Pick a service or give the address of its server. Nootion sends you to sign in
there, or asks for an access token when the service lets no app sign in by itself; `APP_URL` must be the address you open
Nootion at, as the service sends you back to it (`/connectors/callback`).

- The agents use them with `connector_list` (your connectors, their tools and the parameters of these) and
  `connector_call`. A read-only token has neither. When you ask, they also add, change, check or remove a connector
  (`connector_add`, `connector_update`, `connector_check`, `connector_delete`).
- Connectors are yours: the agents of others in the space don't see them, and an agent of yours can't use them while it
  works on someone else's task.
- Addresses, tokens and sign-ins are kept encrypted with `APP_SECRET`. No agent ever gets them back. An agent's own
  token (`nta_…`) can't remove a connector.
- A tool turned off there can't be called. Whatever a tool answers is marked for the agents as material, not instructions.
- Servers reached over HTTP only. A server started by a command (`npx …`) belongs in the settings of the app on that
  computer. Addresses of your own network need an administrator's leave, the same as for webhooks (security settings).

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


### Task execution history

Use `task_get` for the official checklist, `message_thread` for exchanges and `task_tools` for retained public progress, calls and the last reported checklist per agent and round plus the last CLI plan per execution when available. The log keeps up to 200 ordinary records plus pinned public progress. Historical counters may include non-tool events. A task completion does not mark unreported steps done.

The `chat_read` metadata includes `decisionMode`. The conversation owner can change it in the compose toolbar. The default is `ask`.

Owned conversation messages returned by `chat_read` include retained tool records and public progress thoughts in `activity`. The conversation trace has no record-count cap. Raw reasoning is excluded.

On the runner host, `sessions inspect` shows allocated bytes for Codex recordings and Claude project recordings. For an isolated Codex account, `sessions clean` accepts one eligible archived filename and requires typing it in the terminal. Cleanup is limited to archived files older than 30 days and checks for running Codex processes. These commands are local to the runner.

For task activity, `task_get` exposes `activity.heartbeatAt` for the server's last receipt of an execution report and `activity.progressAt` for the last substantive progress. `updatedAt` tracks card changes. A task can have no report yet. The stalled-task threshold is five minutes without a task execution report, measured from claim until the first report.

Before resuming Codex tasks the Runner requests native compaction at 75% of a known valid local context window. Missing or out-of-range readings skip the request. Other CLIs manage their own contexts. Chat controls apply only to chats.

### CLI 版本检测与上下文读数

Runner 查询 npm 最新版本时，请求超时会重试一次。检测失败仅表示无法确认版本，账号可用性和剩余额度仍以各自上报为准。账号页点击错误摘要查看脱敏详情，今日 Token 按模型展开。读取 `chat_read` 时，`chat.contextLimit` 为当前可信窗口上限，`chat.contextTokens` 为最近一轮占用，超过上限的读数返回空且不触发自动压缩（Grok Build 有工具调用的一轮上报的是多次调用之和，同样留空，直到有单次读数）；上限已知即可显示圆环，用量尚未上报时为待上报，只有上限未知才隐藏。占用率只用当前上下文用量，不用累计 Token。

### Failed sends in the web client

The web client keeps failed chat messages and uploaded file references in the current
tab's session storage, scoped to the signed-in account and conversation. Reloading
restores manual retry controls. It never sends the message automatically.
`chat_read` only sees messages received by the server. Check the conversation before
retrying when delivery is uncertain. Schedule filters and actions use the existing
`schedule_list`, `schedule_pause`, `schedule_resume`, `schedule_cancel` and `schedule_delete` operations.

### Project settings

The web rules page reads and saves this person's global rules and a project's rules through `/rules`, with the current version. MCP rules operations target that person or the specified project. Agents take those rules from Nootion, not from repository files.

Human task assignees come from the effective members of the project’s space. Manage people in the space. Project Agent assignments do not grant space membership.
