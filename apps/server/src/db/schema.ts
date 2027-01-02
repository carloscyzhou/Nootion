import { sql } from "drizzle-orm";
import { blob, index, type AnySQLiteColumn, integer, primaryKey, sqliteTable, sqliteView, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type {
  AgentAccepts,
  AgentChoiceQuestion,
  AgentBudget,
  AgentPresets,
  AgentOverrides,
  AgentEventType,
  AgentTaskActivity,
  AgentTaskRun,
  AgentTaskStep,
  AgentToolUse,
  TaskHandoff,
  TaskPause,
  AgentKind,
  AgentMessageKind,
  AgentPauseReason,
  AgentDispatchQuotaFloor,
  AgentPlan,
  AgentQuota,
  AgentRuleScope,
  AgentRuleSourceKind,
  AgentRuleVersionMode,
  AgentScheduleFrequency,
  AgentScheduleKind,
  AgentScheduleRunStatus,
  AgentScheduleStatus,
  AgentScheduleTargetType,
  AgentTuning,
  RunnerAccountDesiredAction,
  RunnerAccountEnvironment,
  RunnerAccountProxyProtocol,
  RunnerAccountState,
  RunnerCliToolInfo,
  RunnerCommandStatus,
  RunnerCommandType,
  RunnerOnlineState,
  RunnerWorkspaceConfig,
  ConnectorState,
  ConnectorTool,
  AgentScope,
  AgentStatus,
  AgentTaskPriority,
  AgentTaskStatus,
  ChatAutoCompactMode,
  ChatAutoCompactUnit,
  ChatBackupMode,
  ChatDecisionMode,
  CoverCredit,
  CustomTheme,
  DatabaseFormConfig,
  LatexCompiler,
  LatexProblem,
  LatexVersion,
  MemoryConfidence,
  MemoryKind,
  MemoryScope,
  MemoryStatus,
  PdfHighlightColor,
  PdfRect,
} from "@nootion/shared";
import type { UsageBy } from "../agent-usage.js";

const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch('subsec') * 1000)`);

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    passwordHash: text("password_hash").notNull(),
    // "guest": someone from outside, who only sees the pages shared with them (see guests.ts).
    role: text("role", { enum: ["admin", "member", "guest"] })
      .notNull()
      .default("member"),
    disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
    // File name of the profile picture in <data>/avatars, or null.
    avatar: text("avatar"),
    // Interface language ("en", "fr"…).
    locale: text("locale").notNull().default("en"),
    // The language the AI writes in for them (a BCP 47 tag such as "zh-Hans"); null: that of the interface.
    aiLanguage: text("ai_language"),
    // Pages the user makes are full width (they can still narrow each one).
    fullWidthPages: integer("full_width_pages", { mode: "boolean" }).notNull().default(true),
    // The user's home page (a page of their personal workspace), created on first visit.
    homePageId: text("home_page_id"),
    // The page quick notes land in (in their personal workspace), created on first capture.
    inboxPageId: text("inbox_page_id"),
    // The page daily notes live under (in their personal workspace), created on the first one (see journal.ts).
    journalPageId: text("journal_page_id"),
    // The page template each new daily note is a copy of; null for an empty page.
    journalTemplateId: text("journal_template_id"),
    // "Today's note" shows in the sidebar, the palette and with Ctrl+Alt+J; off until the person turns it on.
    dailyNotes: integer("daily_notes", { mode: "boolean" }).notNull().default(false),
    // "Local graph" is offered in the page menus and the palette; on until the person turns it off.
    localGraph: integer("local_graph", { mode: "boolean" }).notNull().default(true),
    // "Restore this block" is offered on the changes shown in a page's history; on until the person turns it off.
    blockRestore: integer("block_restore", { mode: "boolean" }).notNull().default(true),
    pdfPreview: integer("pdf_preview", { mode: "boolean" }).notNull().default(true),
    // A page this person creates opens with the cursor in its title, ready to be named; on until they turn it off.
    nameNewPages: integer("name_new_pages", { mode: "boolean" }).notNull().default(true),
    // Sound when the open chat's agent finishes a turn: none, a built-in key, or custom.
    chatDoneSound: text("chat_done_sound").notNull().default("none"),
    // Stored file of the custom sound in <data>/chat-done-sounds, or null.
    chatDoneSoundFile: text("chat_done_sound_file"),
    // Original name of that file, shown in settings.
    chatDoneSoundName: text("chat_done_sound_name"),
    // How the properties of database rows opened as pages show for this person, unless a page chooses for everyone.
    pageProperties: text("page_properties", { enum: ["shown", "collapsed", "hidden"] })
      .notNull()
      .default("shown"),
    // E-mails the user turned off, by kind (EmailPrefs); missing kinds are on.
    emailPrefs: text("email_prefs", { mode: "json" }).$type<Record<string, boolean>>().notNull().default({}),
    // The daily digest e-mail: its hour in the person's time zone, and the last day it was sent (null: off).
    digest: text("digest", { mode: "json" }).$type<{ hour: number; minute?: number; tz: string; weekly?: boolean; sentOn?: string }>(),
    // The colour themes the user made (My account › Themes), in order.
    themes: text("themes", { mode: "json" }).$type<CustomTheme[]>().notNull().default([]),
    // Shared spaces this person has put away from their own sidebar (My account lists them again).
    // Only this person: everyone else still sees the space where it is.
    archivedWorkspaces: text("archived_workspaces", { mode: "json" }).$type<string[]>().notNull().default([]),
    // The account at the SSO provider (the "sub" of its tokens), once linked.
    ssoSubject: text("sso_subject").unique(),
    // The provider's id for the account, given over SCIM.
    scimExternalId: text("scim_external_id"),
    // The newest release this administrator said not to be told about again.
    dismissedUpdate: text("dismissed_update"),
    // The release whose "What's new" this user last closed; "" for a new account, null for one from before 3.4.
    seenVersion: text("seen_version").default(""),
    // The guided tour of what Nootion can do is still to be shown: true for a new account, false for one from before 3.7.
    tourPending: integer("tour_pending", { mode: "boolean" }).notNull().default(true),
    // Two-factor sign-in: the authenticator app's secret (encrypted with APP_SECRET), null while it is off.
    totpSecret: text("totp_secret"),
    // A secret shown to the user but not confirmed with a code yet.
    totpPending: text("totp_pending"),
    // The last 30-second step a code was accepted for: a code works only once.
    totpLastStep: integer("totp_last_step"),
    // SHA-256 of the unused recovery codes.
    recoveryCodes: text("recovery_codes", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** This person's own standing rules for their agents, in Markdown. */
    agentRules: text("agent_rules").notNull().default(""),
    agentRulesVersion: integer("agent_rules_version").notNull().default(1),
    agentRulesUpdatedAt: integer("agent_rules_updated_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("users_email_unique").on(t.email)],
);

/** A password checked, waiting for the second factor: the cookie that finishes the sign-in. */
export const loginChallenges = sqliteTable("login_challenges", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  // Wrong codes typed for it: past a few, the password has to be typed again.
  attempts: integer("attempts").notNull().default(0),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: createdAt(),
});

/** A passkey: a key pair kept by the person's device (or password manager), which signs them in on its own. */
export const passkeys = sqliteTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The credential id the authenticator gave, in base64url.
    credentialId: text("credential_id").notNull(),
    // The public key, COSE-encoded: the private key never leaves the device.
    publicKey: blob("public_key", { mode: "buffer" }).notNull(),
    // The authenticator's signature counter (0 for most synced passkeys).
    counter: integer("counter").notNull().default(0),
    transports: text("transports", { mode: "json" }).$type<string[]>().notNull().default([]),
    // Synced to the person's other devices (a password manager, the phone's keychain).
    backedUp: integer("backed_up", { mode: "boolean" }).notNull().default(false),
    name: text("name").notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("passkeys_credential_unique").on(t.credentialId), index("passkeys_user_idx").on(t.userId)],
);

/** A WebAuthn challenge waiting for the device's answer: adding a passkey (user known) or signing in (user not known yet). */
export const passkeyChallenges = sqliteTable("passkey_challenges", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  purpose: text("purpose", { enum: ["register", "login"] }).notNull(),
  challenge: text("challenge").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: createdAt(),
});

export const sessions = sqliteTable(
  "sessions",
  {
    // SHA-256 of the cookie token: a leaked database does not leak live sessions.
    tokenHash: text("token_hash").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const invitations = sqliteTable("invitations", {
  id: text("id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  email: text("email"),
  role: text("role", { enum: ["admin", "member", "guest"] })
    .notNull()
    .default("member"),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  // A guest's invitation: the page shared with them, and how, once their account exists.
  pageId: text("page_id").references((): AnySQLiteColumn => pages.id, { onDelete: "cascade" }),
  pageRole: text("page_role", { enum: ["viewer", "commenter", "editor"] }),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  usedAt: integer("used_at", { mode: "timestamp_ms" }),
  usedBy: text("used_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind", { enum: ["personal", "shared"] }).notNull(),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

export const workspaceMembers = sqliteTable(
  "workspace_members",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["owner", "editor", "commenter", "viewer"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] }), index("workspace_members_user_idx").on(t.userId)],
);

export const pages = sqliteTable(
  "pages",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    parentId: text("parent_id"),
    // "database": the page is a database (its rows are its children). "row": a database row. "block": the content of a
    // synced block, under the page where it was made (synced-blocks.ts).
    kind: text("kind", { enum: ["page", "database", "row", "block", "latex"] })
      .notNull()
      .default("page"),
    title: text("title").notNull().default(""),
    icon: text("icon"),
    // Databases only: a few lines shown under the title (a database page has rows, not free text).
    description: text("description").notNull().default(""),
    // New pages take their creator's setting (users.fullWidthPages): see newPageWidth().
    fullWidth: integer("full_width", { mode: "boolean" }).notNull().default(false),
    /** The page's font ("sans", "serif", "mono" or a custom font of the server, see pageFontSchema); null follows the server's default. */
    font: text("font"),
    /** Rows only: how their properties show on this page, for everyone ("shown", "collapsed", "hidden"); null follows each reader's choice. */
    propertiesDisplay: text("properties_display", { enum: ["shown", "collapsed", "hidden"] }),
    /** Banner at the top of the page: an attachment, an image link or a built-in gradient (see coverSchema). */
    cover: text("cover"),
    /** Vertical position of the cover image, from 0 (top) to 100 (bottom). */
    coverPosition: integer("cover_position").notNull().default(50),
    /** The photographer of a cover found in a photo library (CoverCredit); null otherwise. */
    coverCredit: text("cover_credit", { mode: "json" }).$type<CoverCredit>(),
    // Fractional-free ordering: siblings are sorted by position, then creation time.
    position: integer("position").notNull().default(0),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
    // Who changed the page (title, content, cells) last; null until someone does, or for changes made on another device.
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    // Set on the page that was moved to the trash; its descendants are trashed through it.
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    deletedBy: text("deleted_by").references(() => users.id, { onDelete: "set null" }),
    // Collaborative document (Yjs update encoding). Source of truth for the content.
    contentState: blob("content_state", { mode: "buffer" }),
    // Derived from contentState on every save: ProseMirror JSON (exports, public pages) and plain text (search).
    contentJson: text("content_json", { mode: "json" }),
    contentText: text("content_text"),
    // Rows only: their cell values as plain text ("Customer: Dupont · Status: Paid"), for search (search-index.ts).
    cellsText: text("cells_text"),
    // Rows only: cell values by property id.
    props: text("props", { mode: "json" }).$type<Record<string, unknown>>(),
    // Sync with another Nootion (desktop app, sync.ts): when the page last changed (ms), and when each of its fields
    // did, by column name, or "p:<property id>" for a cell.
    syncClock: integer("sync_clock").notNull().default(0),
    fieldClock: text("field_clock", { mode: "json" }).$type<Record<string, number>>(),
    // A page template (offered when starting an empty page), or a row template of its database (hidden from its rows).
    template: integer("template", { mode: "boolean" }).notNull().default(false),
    // A folder: a page that only holds others, opened and closed in the sidebar rather than shown.
    folder: integer("folder", { mode: "boolean" }).notNull().default(false),
    // Databases only: the row template new rows start from, if any.
    defaultTemplateId: text("default_template_id"),
    // Locked: the content (and, for a database, its columns and views) can't be changed until someone unlocks it.
    locked: integer("locked", { mode: "boolean" }).notNull().default(false),
    // Daily notes only: the day ("YYYY-MM-DD") the note is about, whatever its title becomes (see journal.ts).
    journalDate: text("journal_date"),
  },
  (t) => [
    index("pages_workspace_idx").on(t.workspaceId),
    index("pages_journal_idx").on(t.parentId, t.journalDate),
    // Children of a page; with the clocks, so that a database's version is read from the index alone (databaseVersion).
    index("pages_parent_clock_idx").on(t.parentId, t.syncClock, t.updatedAt),
  ],
);

/** Pages a user starred, in the order shown at the top of their sidebar. */
export const favorites = sqliteTable(
  "favorites",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.pageId] })],
);

export const pagePermissions = sqliteTable(
  "page_permissions",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["full", "editor", "commenter", "viewer"] }).notNull(),
    grantedBy: text("granted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.userId] }), index("page_permissions_user_idx").on(t.userId)],
);

/**
 * Groups of people, made by administrators (or by the company's directory through SCIM). A space or a page is shared
 * with a group as with a person: everyone in it gets that access, and permissions.ts takes the best of the person's
 * own access and that of their groups. Guests are never in a group.
 */
export const groups = sqliteTable("groups", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  // The group's id in the company's directory, when SCIM made it.
  scimExternalId: text("scim_external_id"),
  // Made through SCIM: its members follow the directory.
  scim: integer("scim", { mode: "boolean" }).notNull().default(false),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

export const groupMembers = sqliteTable(
  "group_members",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.userId] }), index("group_members_user_idx").on(t.userId)],
);

/** A shared space opened to a group. Never "owner": the people who manage a space are named one by one. */
export const workspaceGroupMembers = sqliteTable(
  "workspace_group_members",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["editor", "commenter", "viewer"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.groupId] }), index("workspace_group_members_group_idx").on(t.groupId)],
);

/** A page shared with a group (and its subpages, as for a person). */
export const pageGroupPermissions = sqliteTable(
  "page_group_permissions",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["full", "editor", "commenter", "viewer"] }).notNull(),
    grantedBy: text("granted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.groupId] }), index("page_group_permissions_group_idx").on(t.groupId)],
);

/**
 * Who is in a space, and who a page is shared with, counting groups: one row per person and way in (someone in a space
 * directly and through a group has two rows; take the best role). Views made by migration 0047.
 */
export const effectiveWorkspaceMembers = sqliteView("effective_workspace_members", {
  workspaceId: text("workspace_id").notNull(),
  userId: text("user_id").notNull(),
  role: text("role", { enum: ["owner", "editor", "commenter", "viewer"] }).notNull(),
}).existing();

export const effectivePagePermissions = sqliteView("effective_page_permissions", {
  pageId: text("page_id").notNull(),
  userId: text("user_id").notNull(),
  role: text("role", { enum: ["full", "editor", "commenter", "viewer"] }).notNull(),
}).existing();

export const publicLinks = sqliteTable("public_links", {
  // One public link per page; the token is random and unguessable.
  pageId: text("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  includeSubpages: integer("include_subpages", { mode: "boolean" }).notNull().default(true),
  // Optional protection: visitors type the password first (argon2 hash), and the link stops working after the date.
  passwordHash: text("password_hash"),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  // Mini-site: the page and its subpages published as a site, with a header, a search box and the site's own colour.
  site: integer("site", { mode: "boolean" }).notNull().default(false),
  siteTitle: text("site_title"),
  siteDescription: text("site_description"),
  // The image shown when the site is shared (an attachment of the published page); null: the page's cover.
  siteImage: text("site_image"),
  // The site's accent colour (#rrggbb); null: the server's blue.
  siteAccent: text("site_accent"),
  // A domain of its own (docs.example.org), lower-case, pointed at this server.
  siteDomain: text("site_domain").unique(),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

export const attachments = sqliteTable(
  "attachments",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    // Text read from the file (PDF text, OCR of images and scans), for search.
    text: text("text"),
    textStatus: text("text_status", { enum: ["pending", "done", "unsupported", "failed"] })
      .notNull()
      .default("pending"),
  },
  (t) => [index("attachments_page_idx").on(t.pageId)],
);

/**
 * Attached files that nothing showed at the last sweep (attachment-uses.ts), and since when: one still unused after
 * a grace period is deleted, row and file. One used again leaves this table.
 */
export const attachmentUnused = sqliteTable("attachment_unused", {
  attachmentId: text("attachment_id")
    .primaryKey()
    .references(() => attachments.id, { onDelete: "cascade" }),
  since: integer("since", { mode: "timestamp_ms" }).notNull(),
});

export const databaseProperties = sqliteTable(
  "database_properties",
  {
    id: text("id").primaryKey(),
    databaseId: text("database_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type").notNull(),
    config: text("config", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    position: integer("position").notNull().default(0),
    createdAt: createdAt(),
    /** When it last changed (ms), for sync. */
    syncClock: integer("sync_clock").notNull().default(0),
  },
  (t) => [index("database_properties_db_idx").on(t.databaseId)],
);

export const databaseViews = sqliteTable(
  "database_views",
  {
    id: text("id").primaryKey(),
    databaseId: text("database_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type").notNull().default("table"),
    config: text("config", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    position: integer("position").notNull().default(0),
    createdAt: createdAt(),
    /** When it last changed (ms), for sync. */
    syncClock: integer("sync_clock").notNull().default(0),
    /**
     * Views of a linked view: the page showing the database and the id of its block there (`linkId`). Views without
     * an owner are those of the database itself.
     */
    ownerPageId: text("owner_page_id").references(() => pages.id, { onDelete: "cascade" }),
    ownerBlockId: text("owner_block_id"),
    /** Since when the block is no longer in its page (ms): its views go after a while, so that undo can bring them back. */
    orphanedAt: integer("orphaned_at"),
  },
  (t) => [index("database_views_db_idx").on(t.databaseId), index("database_views_owner_idx").on(t.ownerPageId, t.ownerBlockId)],
);

export const plugins = sqliteTable("plugins", {
  id: text("id").primaryKey(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  /** Setting values by key; passwords are encrypted. */
  settings: text("settings", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** What a plugin keeps for one user (e.g. their account on another service), encrypted. */
export const pluginUserData = sqliteTable(
  "plugin_user_data",
  {
    pluginId: text("plugin_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    value: text("value").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.userId] })],
);

/** Notion workspace imported into a Nootion space: its integration token, for importing again. */
export const notionConnections = sqliteTable("notion_connections", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  // Encrypted with APP_SECRET.
  token: text("token").notNull(),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  lastImportAt: integer("last_import_at", { mode: "timestamp_ms" }),
});

/** Which Nootion page each imported Notion page, database or row became: a new import updates them. */
export const notionLinks = sqliteTable(
  "notion_links",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    notionId: text("notion_id").notNull(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // Notion's last_edited_time when it was imported: unchanged pages are skipped next time.
    notionEditedAt: text("notion_edited_at"),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.notionId] }), index("notion_links_page_idx").on(t.pageId)],
);

/** Which Nootion column each imported Notion database property became. */
export const notionPropertyLinks = sqliteTable(
  "notion_property_links",
  {
    propertyId: text("property_id")
      .primaryKey()
      .references(() => databaseProperties.id, { onDelete: "cascade" }),
    databaseId: text("database_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    notionPropertyId: text("notion_property_id").notNull(),
  },
  (t) => [uniqueIndex("notion_property_links_unique").on(t.databaseId, t.notionPropertyId)],
);

/** Private iCal links: a user's read-only feed of the dates shown by one calendar block. */
export const calendarFeeds = sqliteTable(
  "calendar_feeds",
  {
    // Random and unguessable; calendar apps keep the whole link, so it is stored as is, like public links.
    token: text("token").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // The block's id attribute, in the page content.
    blockId: text("block_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("calendar_feeds_block_unique").on(t.userId, t.pageId, t.blockId)],
);

/** Last time each user opened each page, for "Recently visited". */
export const pageVisits = sqliteTable(
  "page_visits",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    visitedAt: integer("visited_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.pageId] }), index("page_visits_recent_idx").on(t.userId, t.visitedAt)],
);

/** Versions of a page's content kept over time, for its history. */
export const pageSnapshots = sqliteTable(
  "page_snapshots",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    // ProseMirror JSON of the content at that time.
    content: text("content", { mode: "json" }).notNull(),
    // Who edited the page since the previous version.
    authors: text("authors", { mode: "json" }).$type<string[]>().notNull().default([]),
    // Set on the version a restore produced: when the restored version was made.
    restoredFrom: integer("restored_from", { mode: "timestamp_ms" }),
    // Set on a version written by an app or AI agent through the API: its token's name.
    agent: text("agent"),
    createdAt: createdAt(),
  },
  (t) => [index("page_snapshots_page_idx").on(t.pageId, t.createdAt)],
);

/** Reminders set on dates written in pages: one per date and per page, for the user who set it. */
export const reminders = sqliteTable(
  "reminders",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // The date's id in the page content.
    mentionId: text("mention_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The date as written: "2026-11-15" or "2026-11-15T09:00".
    date: text("date").notNull(),
    remindAt: integer("remind_at", { mode: "timestamp_ms" }).notNull(),
    // The line of text the date is in.
    text: text("text").notNull().default(""),
    // Sent to the user's devices.
    notifiedAt: integer("notified_at", { mode: "timestamp_ms" }),
    // Marked as done by the user.
    dismissedAt: integer("dismissed_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("reminders_mention_unique").on(t.pageId, t.mentionId), index("reminders_user_idx").on(t.userId, t.remindAt)],
);

/** Devices that receive notifications (Web Push), one per browser or installed app. */
export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    endpoint: text("endpoint").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("push_subscriptions_user_idx").on(t.userId)],
);

/** Phones with the Nootion app that receive notifications (push.ts). */
export const pushDevices = sqliteTable(
  "push_devices",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    platform: text("platform", { enum: ["ios", "android"] }).notNull(),
    // What Apple or Google know it by.
    token: text("token"),
    sandbox: integer("sandbox", { mode: "boolean" }).notNull().default(false),
    name: text("name").notNull().default(""),
    // What the app connects with: it has no session of its own.
    secretHash: text("secret_hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("push_devices_user_idx").on(t.userId)],
);

/** What was sent to phones in the last day, for those that weren't connected. */
export const pushMessages = sqliteTable(
  "push_messages",
  {
    // Never given twice: a phone says which it got last.
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    payload: text("payload", { mode: "json" }).$type<{ title: string; body: string; url: string; tag: string }>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("push_messages_user_idx").on(t.userId, t.seq)],
);

/** Personal API tokens: each one acts as its user, limited to some spaces, and possibly to reading. */
export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // SHA-256 of the token: it is shown once, at creation.
    tokenHash: text("token_hash").notNull(),
    // Its first characters, to tell tokens apart in the list.
    prefix: text("prefix").notNull(),
    workspaceIds: text("workspace_ids", { mode: "json" }).$type<string[]>().notNull(),
    // Set when the token also reaches the spaces its user gets later: all of theirs, except these.
    exceptWorkspaceIds: text("except_workspace_ids", { mode: "json" }).$type<string[]>(),
    readOnly: integer("read_only", { mode: "boolean" }).notNull().default(true),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    // Tokens given to an app connected with OAuth: the app, and the token that renews the access when it expires.
    clientId: text("client_id").references(() => oauthClients.id, { onDelete: "cascade" }),
    refreshHash: text("refresh_hash"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("api_tokens_hash_unique").on(t.tokenHash),
    uniqueIndex("api_tokens_refresh_unique").on(t.refreshHash),
    index("api_tokens_user_idx").on(t.userId),
  ],
);

/** Apps that registered themselves to connect with OAuth (such as Claude's connectors). */
export const oauthClients = sqliteTable("oauth_clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  redirectUris: text("redirect_uris", { mode: "json" }).$type<string[]>().notNull(),
  createdAt: createdAt(),
});

/** Codes given to an app once the user allowed it, exchanged within minutes for its token. */
export const oauthCodes = sqliteTable("oauth_codes", {
  codeHash: text("code_hash").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClients.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  redirectUri: text("redirect_uri").notNull(),
  // PKCE: the S256 hash of the secret the app proves it holds.
  codeChallenge: text("code_challenge").notNull(),
  workspaceIds: text("workspace_ids", { mode: "json" }).$type<string[]>().notNull(),
  exceptWorkspaceIds: text("except_workspace_ids", { mode: "json" }).$type<string[]>(),
  readOnly: integer("read_only", { mode: "boolean" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

/** What apps and agents changed with a user's tokens, for "My account". */
export const agentActivity = sqliteTable(
  "agent_activity",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The agent's or the token's name when it was used: kept after either is gone.
    agent: text("agent").notNull(),
    // The agent's identity (agent_identities), when it said who it is.
    agentId: text("agent_id"),
    // What was done, e.g. "page.create", "content.replace", "row.update".
    action: text("action").notNull(),
    pageId: text("page_id"),
    createdAt: createdAt(),
  },
  (t) => [index("agent_activity_user_idx").on(t.userId, t.createdAt)],
);

/** Links to a button's form, for people without an account: their answers run the button's steps as its author. */
export const publicForms = sqliteTable(
  "public_forms",
  {
    token: text("token").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    blockId: text("block_id").notNull(),
    // Who made the link: the steps run with their rights.
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Same protection as public links: a password (argon2 hash) and an end date, both optional.
    passwordHash: text("password_hash"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("public_forms_block_unique").on(t.pageId, t.blockId)],
);

/** A database's public form: people without an account answer its questions, each answer making a row. */
export const databaseForms = sqliteTable("database_forms", {
  // One form per database.
  databaseId: text("database_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  // Questions, texts and thank-you page (DatabaseFormConfig).
  config: text("config", { mode: "json" }).notNull().$type<DatabaseFormConfig>(),
  // Off: the link says the form is closed.
  accepting: integer("accepting", { mode: "boolean" }).notNull().default(true),
  // Who made the form: rows are added with their rights.
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  // Answers received.
  responses: integer("responses").notNull().default(0),
  // Same protection as public links: a password (argon2 hash) and an end date, both optional.
  passwordHash: text("password_hash"),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  createdAt: createdAt(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch('subsec') * 1000)`),
});

/** A discussion on a page: about a passage (anchor) or the whole page. Its messages are in `comments`. */
export const commentThreads = sqliteTable(
  "comment_threads",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // Encoded Yjs relative positions (base64) of the passage's start and end; null for the whole page.
    anchorStart: text("anchor_start"),
    anchorEnd: text("anchor_end"),
    quote: text("quote").notNull().default(""),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
    resolvedBy: text("resolved_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    // When it last changed, for the sync (sync.ts).
    syncClock: integer("sync_clock").notNull().default(0),
  },
  (t) => [index("comment_threads_page_idx").on(t.pageId)],
);

export const comments = sqliteTable(
  "comments",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id")
      .notNull()
      .references(() => commentThreads.id, { onDelete: "cascade" }),
    authorId: text("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The agent that wrote it for its person, if one did: its identity, and its name then.
    agentId: text("agent_id"),
    agentName: text("agent_name"),
    // Plain text; `<@userId>` mentions someone.
    body: text("body").notNull(),
    editedAt: integer("edited_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    // When it last changed, for the sync (sync.ts).
    syncClock: integer("sync_clock").notNull().default(0),
  },
  (t) => [index("comments_thread_idx").on(t.threadId)],
);

/**
 * Words highlighted in an attached PDF (pdf.ts). Who may see or add them follows the page the file is attached to;
 * a highlight may start a comment thread on that page.
 */
export const pdfHighlights = sqliteTable(
  "pdf_highlights",
  {
    id: text("id").primaryKey(),
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => attachments.id, { onDelete: "cascade" }),
    // Page of the file, from 1.
    page: integer("page").notNull(),
    // Fractions of the page's width and height.
    rects: text("rects", { mode: "json" }).$type<PdfRect[]>().notNull(),
    text: text("text").notNull(),
    color: text("color").$type<PdfHighlightColor>().notNull().default("yellow"),
    threadId: text("thread_id").references(() => commentThreads.id, { onDelete: "set null" }),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("pdf_highlights_attachment_idx").on(t.attachmentId), index("pdf_highlights_thread_idx").on(t.threadId)],
);

/** Someone was mentioned in a comment, or a thread they take part in got a reply. */
export const commentNotifications = sqliteTable(
  "comment_notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    commentId: text("comment_id")
      .notNull()
      .references(() => comments.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["mention", "reply"] }).notNull(),
    readAt: integer("read_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [index("comment_notifications_user_idx").on(t.userId, t.createdAt), uniqueIndex("comment_notifications_unique").on(t.userId, t.commentId)],
);

/** "When this happens to a row of the database, run these steps" (see automations.ts). */
export const automations = sqliteTable(
  "automations",
  {
    id: text("id").primaryKey(),
    databaseId: text("database_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    name: text("name").notNull().default(""),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    trigger: text("trigger", { mode: "json" }).notNull(),
    steps: text("steps", { mode: "json" }).notNull(),
    // The steps run as this person, with their rights.
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [index("automations_database_idx").on(t.databaseId)],
);

export const automationRuns = sqliteTable(
  "automation_runs",
  {
    id: text("id").primaryKey(),
    automationId: text("automation_id")
      .notNull()
      .references(() => automations.id, { onDelete: "cascade" }),
    rowId: text("row_id"),
    // For dates reached: "<row>:<date>", so that each date sets it off once.
    key: text("key"),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [index("automation_runs_idx").on(t.automationId, t.createdAt), uniqueIndex("automation_runs_key_unique").on(t.automationId, t.key)],
);

/** A template that makes a new page or row on a schedule (see recurrences.ts). */
export const recurrences = sqliteTable("recurrences", {
  templateId: text("template_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  rule: text("rule", { mode: "json" }).notNull(),
  nextRunAt: integer("next_run_at", { mode: "timestamp_ms" }),
  lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }),
  lastError: text("last_error"),
  // New pages are made as this person, with their rights.
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
});

/** People mentioned in page content ("@Name"): one row per mention, which is also their notification. */
export const pageMentions = sqliteTable(
  "page_mentions",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // The id of the mention in the content.
    mentionId: text("mention_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    // The line it is on, as it was written.
    excerpt: text("excerpt").notNull().default(""),
    readAt: integer("read_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [index("page_mentions_user_idx").on(t.userId, t.createdAt), uniqueIndex("page_mentions_unique").on(t.pageId, t.mentionId, t.userId)],
);

/** The schedule of automatic backups (one row, "default"), and how the last one went. */
export const backupSchedules = sqliteTable("backup_schedules", {
  id: text("id").primaryKey(),
  // BackupScheduleInput, without the WebDAV password.
  config: text("config", { mode: "json" }).notNull(),
  // The WebDAV password, encrypted with APP_SECRET.
  secret: text("secret"),
  nextRunAt: integer("next_run_at", { mode: "timestamp_ms" }),
  lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }),
  lastError: text("last_error"),
  lastName: text("last_name"),
  lastSize: integer("last_size"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Images people uploaded to use as page icons, shared by everyone on the server. Pages refer to one as "icon:<id>". */
export const customIcons = sqliteTable("custom_icons", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  // The file's name in the "icons" folder of the data folder.
  file: text("file").notNull(),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

/** How the server sends e-mail (one row, "default"): SMTP or Resend. */
/** Searching photo libraries for page covers (one row, "default"). */
export const coverSearchSettings = sqliteTable("cover_search_settings", {
  id: text("id").primaryKey(),
  // { openverse, allowNonCommercial }.
  config: text("config", { mode: "json" }).notNull(),
  // API keys of Unsplash and Pexels, encrypted with APP_SECRET.
  unsplashKey: text("unsplash_key"),
  pexelsKey: text("pexels_key"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const mailSettings = sqliteTable("mail_settings", {
  id: text("id").primaryKey(),
  // MailSettingsInput, without the password or key.
  config: text("config", { mode: "json" }).notNull(),
  // The SMTP password or the Resend key, encrypted with APP_SECRET.
  secret: text("secret"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Links sent by "Forgot password", valid for an hour and once. */
export const passwordResets = sqliteTable(
  "password_resets",
  {
    // SHA-256 of the token in the link.
    tokenHash: text("token_hash").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [index("password_resets_user_idx").on(t.userId)],
);

export const ssoSettings = sqliteTable("sso_settings", {
  id: text("id").primaryKey(),
  // SsoSettingsInput, without the client secret.
  config: text("config", { mode: "json" }).notNull(),
  // The client secret, encrypted with APP_SECRET.
  secret: text("secret"),
  // SHA-256 of the SCIM token, or null when SCIM is off.
  scimTokenHash: text("scim_token_hash"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Choices administrators make for the whole server (one row, "default"): see InstanceSettings. */
export const instanceSettings = sqliteTable("instance_settings", {
  id: text("id").primaryKey(),
  config: text("config", { mode: "json" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * What changed, in order, for the desktop app's sync (see sync.ts). Filled by SQLite triggers (migration 0034), so
 * every way of changing data is recorded. `origin` is the peer whose changes were being applied, if any.
 */
export const syncChanges = sqliteTable(
  "sync_changes",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    entity: text("entity", { enum: ["page", "property", "view", "attachment", "thread", "comment"] }).notNull(),
    entityId: text("entity_id").notNull(),
    workspaceId: text("workspace_id"),
    deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
    origin: text("origin"),
    at: integer("at").notNull(),
  },
  (t) => [index("sync_changes_ws_idx").on(t.workspaceId, t.seq), index("sync_changes_entity_idx").on(t.entityId)],
);

/** Read by the sync triggers: `applying` holds the peer whose changes are being written, while they are. */
export const syncState = sqliteTable("sync_state", {
  key: text("key").primaryKey(),
  value: text("value"),
});

/** Desktop app, local mode: a space kept in sync with a space of a Nootion server. */
export const syncLinks = sqliteTable("sync_links", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  serverUrl: text("server_url").notNull(),
  clientId: text("client_id").notNull(),
  /** Encrypted with APP_SECRET (secrets.ts). */
  accessToken: text("access_token").notNull(),
  refreshToken: text("refresh_token").notNull(),
  accessExpiresAt: integer("access_expires_at", { mode: "timestamp_ms" }).notNull(),
  /** This peer's id, sent with each push so its own changes aren't sent back. */
  peerId: text("peer_id").notNull(),
  /** The account here that made the link, and its account on the server: the same person (authors of comments…). */
  userId: text("user_id"),
  remoteUserId: text("remote_user_id"),
  /** Last change of the server already pulled, and last local change already pushed. */
  pulledSeq: integer("pulled_seq").notNull().default(0),
  pushedSeq: integer("pushed_seq").notNull().default(0),
  lastSyncAt: integer("last_sync_at", { mode: "timestamp_ms" }),
  lastError: text("last_error"),
  createdAt: createdAt(),
});

/** Rows whose cells_text must be computed again (their cells or their database's columns changed): filled by triggers. */
export const searchStale = sqliteTable("search_stale", {
  pageId: text("page_id").primaryKey(),
});

/** A search with its filters, saved under a name by a user. */
export const savedSearches = sqliteTable(
  "saved_searches",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    query: text("query").notNull().default(""),
    filters: text("filters", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("saved_searches_user_idx").on(t.userId)],
);

/**
 * The to-dos written in pages, one row per to-do in the order of its page ("Tasks"). Derived from the content: rebuilt
 * for a page each time its content changes (see tasks.ts), except `checkedAt`, carried over from the previous rows.
 */
export const pageTasks = sqliteTable(
  "page_tasks",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // Its rank among the to-dos of the page.
    position: integer("position").notNull(),
    blockId: text("block_id"),
    // Its line, without its date.
    text: text("text").notNull().default(""),
    checked: integer("checked", { mode: "boolean" }).notNull().default(false),
    // The first date written in its line.
    date: text("date"),
    // The people it mentions.
    mentions: text("mentions", { mode: "json" }).$type<string[]>().notNull().default([]),
    repeat: text("repeat"),
    // When it was seen checked (null when it was already checked when first seen).
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.position] }), index("page_tasks_checked_idx").on(t.checked, t.checkedAt)],
);

/** Pages whose to-dos must be read again (their content changed): filled by triggers. */
export const pageTasksStale = sqliteTable("page_tasks_stale", {
  pageId: text("page_id").primaryKey(),
});

/**
 * The activity log for administrators (audit.ts): who signed in, shared, published, exported, deleted, or changed a
 * role or a setting. Only ever added to, and emptied by age. The person's name and the target's label are copied so
 * that a line still reads after they are gone; no page content is kept.
 */
export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    createdAt: createdAt(),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    actorName: text("actor_name"),
    actorEmail: text("actor_email"),
    // What was done, e.g. "auth.login", "page.shared", "settings.changed" (AUDIT_ACTIONS).
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    targetLabel: text("target_label"),
    details: text("details", { mode: "json" }).$type<Record<string, unknown>>(),
    ip: text("ip"),
  },
  (t) => [
    index("audit_events_created_idx").on(t.createdAt),
    index("audit_events_actor_idx").on(t.actorId, t.createdAt),
    index("audit_events_action_idx").on(t.action, t.createdAt),
  ],
);

/**
 * Templates administrators share with the whole server (gallery.ts): a copy of a template page, or of a template
 * file, offered in every space's template gallery whoever can read the page it came from.
 */
export const serverTemplates = sqliteTable("server_templates", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  icon: text("icon"),
  // The template itself, as in a .nootion-template.json file (TemplateFile).
  data: text("data", { mode: "json" }).notNull(),
  // What it holds, for the gallery's cards (GalleryTemplate["contents"]), so that listing doesn't read every copy.
  contents: text("contents", { mode: "json" }).$type<unknown[]>().notNull(),
  // The template page it was shared from: sharing it again updates this copy. Null for an imported file.
  sourcePageId: text("source_page_id"),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Per-space safety, concurrency, rate-limit and budget defaults for multi-agent collaboration (§4.5, §7). */
export const spaceAgentSettings = sqliteTable("space_agent_settings", {
  spaceId: text("space_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  // What every agent of the space must follow, in Markdown, written by its people.
  rules: text("rules").notNull().default(""),
  rulesVersion: integer("rules_version").notNull().default(1),
  // The most a new task may use before it asks; null: as much as it takes.
  taskTokenBudget: integer("task_token_budget"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch('subsec') * 1000)`),
});

/** An agent of someone (Codex on their laptop…) with its token: one identity, whatever the spaces it works in. */
export const agentIdentities = sqliteTable(
  "agent_identities",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").$type<AgentKind>().notNull().default("other"),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    scope: text("scope").$type<AgentScope>().notNull().default("global"),
    // A conversation has no token (token_hash is then a name nothing hashes to): the one it joined with, a personal
    // token's id or "agent:<id of an identity>".
    apiTokenId: text("api_token_id"),
    // Made by another agent (an id of agents), for a part of its work: until then, or until the task it was made for ends.
    parentAgentId: text("parent_agent_id"),
    forTaskId: text("for_task_id"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    // The plan of its app, while it isn't as usual.
    quota: text("quota", { mode: "json" }).$type<AgentQuota>(),
    // How much of that plan was used, as its app last told.
    plan: text("plan", { mode: "json" }).$type<AgentPlan>(),
    // When it last looked at it, whether anything had changed or not.
    planCheckedAt: integer("plan_checked_at", { mode: "timestamp_ms" }),
    // How its command line is started; empty: as set there.
    model: text("model").notNull().default(""),
    effort: text("effort").notNull().default(""),
    presets: text("presets", { mode: "json" }).$type<AgentPresets>().notNull().default({}),
    tuning: text("tuning", { mode: "json" }).$type<AgentTuning>(),
    // How many tasks its command line does at once; null: as usual.
    tasksAtOnce: integer("tasks_at_once"),
    // Those its runner last said it does; null when it says nothing.
    runningTaskIds: text("running_task_ids", { mode: "json" }).$type<string[]>(),
    // Whether it is let in the spaces its owner gets later.
    newSpaces: integer("new_spaces", { mode: "boolean" }).notNull().default(false),
    // The computer whose command line it is.
    computerId: text("computer_id"),
    // Personal runner that owns this CLI account, when bound via personal runner control plane.
    runnerId: text("runner_id"),
    // Per-account toggleable remaining quota floor below which new task/handoff dispatch stops.
    dispatchQuotaFloorEnabled: integer("dispatch_quota_floor_enabled", { mode: "boolean" }).notNull().default(false),
    dispatchQuotaFloorPercent: integer("dispatch_quota_floor_percent").notNull().default(15),
    /** Per-window remaining floors (name, minutes, percent). Null: only the single fallback percent applies. */
    dispatchQuotaFloors: text("dispatch_quota_floors", { mode: "json" }).$type<AgentDispatchQuotaFloor[]>(),
    // Non-secret hash of the CLI account signed in (enforces 1 CLI account = 1 Agent per owner + kind).
    accountFingerprint: text("account_fingerprint"),
    // The spaces it was kept or taken out of: never let in by itself.
    exceptSpaceIds: text("except_space_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    /** Hidden from the removed-agent list after a thorough delete. History stays on the identity. */
    purgedAt: integer("purged_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("agent_identities_token_hash_unique").on(t.tokenHash),
    index("agent_identities_owner_idx").on(t.ownerUserId),
    index("agent_identities_api_token_idx").on(t.apiTokenId),
    index("agent_identities_account_fp_idx").on(t.ownerUserId, t.kind, t.accountFingerprint),
  ],
);

/**
 * A computer that was connected: its token connects the command lines installed on it later, as agents like those it has.
 * It does nothing else, and nothing any more once all of its agents were disconnected.
 */
export const agentComputers = sqliteTable(
  "agent_computers",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    machine: text("machine").notNull().default(""),
    // What the person called it, if they did.
    name: text("name").notNull().default(""),
    // The command lines the person left out when connecting it.
    skippedKinds: text("skipped_kinds", { mode: "json" }).$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("agent_computers_token_hash_unique").on(t.tokenHash), index("agent_computers_owner_idx").on(t.ownerUserId)],
);

/** Sanitized local runner accounts synced to Nootion (never stores tokens, passwords, or raw CLI credentials). */
export const runnerAccounts = sqliteTable(
  "runner_accounts",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    label: text("label").notNull(),
    kind: text("kind").$type<AgentKind>().notNull(),
    environment: text("environment").$type<RunnerAccountEnvironment>().notNull().default("isolated"),
    machine: text("machine").notNull().default(""),
    runnerId: text("runner_id"),
    agentId: text("agent_id"),
    dispatchQuotaFloorEnabled: integer("dispatch_quota_floor_enabled", { mode: "boolean" }).notNull().default(false),
    dispatchQuotaFloorPercent: integer("dispatch_quota_floor_percent").notNull().default(15),
    /** Per-window remaining floors (name, minutes, percent). Null: only the single fallback percent applies. */
    dispatchQuotaFloors: text("dispatch_quota_floors", { mode: "json" }).$type<AgentDispatchQuotaFloor[]>(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    state: text("state").$type<RunnerAccountState>().notNull().default("offline"),
    desiredAction: text("desired_action").$type<RunnerAccountDesiredAction | null>(),
    clearOnDelete: integer("clear_on_delete", { mode: "boolean" }).notNull().default(false),
    maskedHandle: text("masked_handle"),
    fingerprint: text("fingerprint"),
    quota: text("quota", { mode: "json" }).$type<AgentQuota>(),
    plan: text("plan", { mode: "json" }).$type<AgentPlan>(),
    lastHeartbeatAt: integer("last_heartbeat_at", { mode: "timestamp_ms" }),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    /** Hidden from the removed-agent list after a thorough delete. The row stays so a later login can merge. */
    purgedAt: integer("purged_at", { mode: "timestamp_ms" }),
    proxyProtocol: text("proxy_protocol").$type<RunnerAccountProxyProtocol | null>(),
    proxyHost: text("proxy_host"),
    proxyPort: integer("proxy_port"),
    proxyUsername: text("proxy_username"),
    /** Encrypted with APP_SECRET; never returned to the web UI, logs, or MCP. */
    proxyPassword: text("proxy_password"),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [
    uniqueIndex("runner_accounts_owner_machine_acct_unique").on(t.ownerUserId, t.machine, t.accountId),
    index("runner_accounts_owner_idx").on(t.ownerUserId, t.deletedAt),
  ],
);

/** Remaining plan quota of a CLI, written when a plan is reported and kept for the insights charts. */
export const runnerQuotaSnapshots = sqliteTable(
  "runner_quota_snapshots",
  {
    id: text("id").primaryKey(),
    /** Identity of the CLI this snapshot belongs to. */
    agentId: text("agent_id").notNull(),
    accountId: text("account_id"),
    windowName: text("window_name").notNull().default(""),
    windowMinutes: integer("window_minutes"),
    leftPercent: integer("left_percent").notNull(),
    recordedAt: integer("recorded_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("runner_quota_snapshots_agent_time_idx").on(t.agentId, t.recordedAt),
    index("runner_quota_snapshots_agent_window_idx").on(t.agentId, t.windowName, t.windowMinutes, t.recordedAt),
  ],
);

/** Personal local runner daemon bound strictly to one Nootion user (never shared with space/project members). */
export const personalRunners = sqliteTable(
  "personal_runners",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    machine: text("machine").notNull().default(""),
    name: text("name").notNull().default(""),
    platform: text("platform").notNull().default(""),
    arch: text("arch").notNull().default(""),
    runnerVersion: text("runner_version").notNull().default(""),
    status: text("status").$type<RunnerOnlineState>().notNull().default("offline"),
    cliTools: text("cli_tools", { mode: "json" }).$type<RunnerCliToolInfo[]>().notNull().default([]),
    workspaceConfig: text("workspace_config", { mode: "json" }).$type<RunnerWorkspaceConfig | null>(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [
    uniqueIndex("personal_runners_token_hash_unique").on(t.tokenHash),
    index("personal_runners_owner_idx").on(t.ownerUserId, t.revokedAt),
  ],
);

/** Server-dispatched whitelisted control commands for a user's personal runner (strictly isolated by ownerUserId). */
export const runnerCommands = sqliteTable(
  "runner_commands",
  {
    id: text("id").primaryKey(),
    runnerId: text("runner_id")
      .notNull()
      .references(() => personalRunners.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").$type<RunnerCommandType>().notNull(),
    payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    status: text("status").$type<RunnerCommandStatus>().notNull().default("pending"),
    progress: text("progress").notNull().default(""),
    logs: text("logs").notNull().default(""),
    authUrl: text("auth_url"),
    result: text("result", { mode: "json" }).$type<Record<string, unknown> | null>(),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("runner_commands_runner_status_idx").on(t.runnerId, t.status, t.createdAt),
    index("runner_commands_owner_idx").on(t.ownerUserId, t.createdAt),
  ],
);

/** Last CLI session a runner used for a conversation, kept so delete can clean the local files. */
export const agentChatCliSessions = sqliteTable(
  "agent_chat_cli_sessions",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => agentChats.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    kind: text("kind").notNull(),
    accountId: text("account_id"),
    runnerId: text("runner_id"),
    cliSessionId: text("cli_session_id").notNull(),
    fingerprint: text("fingerprint"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [primaryKey({ columns: [t.chatId, t.agentId] }), index("agent_chat_cli_sessions_chat_idx").on(t.chatId)],
);

/**
 * Durable queue of local CLI session files to delete after a conversation is removed.
 * Chat rows are gone by then, so this table keeps the ids the runner needs.
 */
export const cliSessionCleanups = sqliteTable(
  "cli_session_cleanups",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    runnerId: text("runner_id"),
    accountId: text("account_id"),
    agentId: text("agent_id"),
    kind: text("kind").notNull(),
    cliSessionId: text("cli_session_id"),
    chatId: text("chat_id"),
    status: text("status").$type<"pending" | "succeeded">().notNull().default("pending"),
    createdAt: createdAt(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("cli_session_cleanups_runner_status_idx").on(t.runnerId, t.status, t.createdAt),
    index("cli_session_cleanups_agent_status_idx").on(t.agentId, t.status, t.createdAt),
  ],
);

/** An MCP server a person connected for their agents, who reach it through Nootion (connectors.ts). */
export const connectors = sqliteTable(
  "connectors",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Its address, its key and what signing in gave, encrypted.
    secret: text("secret").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    state: text("state").$type<ConnectorState>().notNull().default("signin"),
    error: text("error").notNull().default(""),
    tools: text("tools", { mode: "json" }).$type<Omit<ConnectorTool, "off">[]>().notNull().default([]),
    toolsOff: text("tools_off", { mode: "json" }).$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [index("connectors_owner_idx").on(t.ownerUserId)],
);

/** An agent as a member of a space: its role, capabilities, limits and state there (§3.1, §6, §8). */
export const agents = sqliteTable(
  "agents",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // An id of agent_identities.
    identityId: text("identity_id").notNull().default(""),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").$type<AgentKind>().notNull().default("other"),
    capabilities: text("capabilities", { mode: "json" }).$type<string[]>().notNull().default([]),
    memoryScope: text("memory_scope"),
    // The project a conversation joined.
    projectId: text("project_id").references((): AnySQLiteColumn => agentProjects.id, { onDelete: "set null" }),
    duty: text("duty").notNull().default(""),
    activity: text("activity").notNull().default(""),
    // When it last waited for work; empty again once it does something else.
    waitedAt: integer("waited_at", { mode: "timestamp_ms" }),
    status: text("status").$type<AgentStatus>().notNull().default("offline"),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
    paused: integer("paused", { mode: "boolean" }).notNull().default(false),
    pausedReason: text("paused_reason").$type<AgentPauseReason>(),
    lastHeartbeatAt: integer("last_heartbeat_at", { mode: "timestamp_ms" }),
    currentTaskId: text("current_task_id"),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    budget: text("budget", { mode: "json" }).$type<AgentBudget>().notNull(),
    // What other people may give it without its owner being asked.
    accepts: text("accepts", { mode: "json" }).$type<AgentAccepts>(),
    // The rules of this agent alone.
    overrides: text("overrides", { mode: "json" }).$type<AgentOverrides>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [
    index("agents_identity_idx").on(t.identityId, t.spaceId),
    index("agents_space_idx").on(t.spaceId, t.status),
    index("agents_owner_idx").on(t.ownerUserId),
  ],
);

/** Multi-agent task cards, state machine, isolation branches/PRs, and handoff metadata (§3.2). */
/** What a line of work has for all its tasks: its pages, rules, agents and repository. */
export const agentProjects = sqliteTable(
  "agent_projects",
  {
    color: text("color"),
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    pageIds: text("page_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    rules: text("rules").notNull().default(""),
    rulesVersion: integer("rules_version").notNull().default(1),
    repository: text("repository").notNull().default(""),
    repositories: text("repositories", { mode: "json" }).$type<string[]>().notNull().default([]),
    assigneeAgentIds: text("assignee_agent_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    reviewerAgentId: text("reviewer_agent_id").references(() => agents.id, { onDelete: "set null" }),
    // What people make in it themselves is done once it is submitted.
    skipReview: integer("skip_review", { mode: "boolean" }).notNull().default(true),
    archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [index("agent_projects_space_idx").on(t.spaceId)],
);

/** Who works on a project: they stay when their tasks are over, also when gone, until a person takes them out. */
export const agentProjectMembers = sqliteTable(
  "agent_project_members",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => agentProjects.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    joinedAt: createdAt(),
    /** Taken out by a person: kept, so that it isn't let in again by its next task. */
    removedAt: integer("removed_at", { mode: "timestamp_ms" }),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.agentId] })],
);

/** The tools a command line used on a task, the last ones, with what they were given and answered: without secrets, shortened. */
export const agentTaskTools = sqliteTable(
  "agent_task_tools",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => agentTasks.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    agentId: text("agent_id").references(() => agents.id, { onDelete: "set null" }),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
    name: text("name").notNull(),
    what: text("what").notNull().default(""),
    input: text("input"),
    output: text("output"),
    ok: integer("ok", { mode: "boolean" }),
    ms: integer("ms"),
    status: text("status"),
    exitCode: integer("exit_code"),
    outputState: text("output_state"),
    statusReason: text("status_reason"),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.id] }), index("agent_task_tools_at_idx").on(t.taskId, t.at)],
);

/** What a runner tells of a task, and how much of it is in the log of events already: that one can't be changed, only added to. */
export interface StoredActivity extends AgentTaskActivity {
  logged: { at: number; toolCalls: number; filesChanged: number | null };
}

export const agentTasks = sqliteTable(
  "agent_tasks",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // Whose it is: the person who made it, or whose agent did.
    ownerUserId: text("owner_user_id").notNull().default(""),
    projectId: text("project_id").references(() => agentProjects.id, { onDelete: "set null" }),
    repository: text("repository"),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    status: text("status").$type<AgentTaskStatus>().notNull().default("todo"),
    assigneeAgentId: text("assignee_agent_id").references(() => agents.id, { onDelete: "set null" }),
    // Every agent the task was given to: any of them may claim it.
    assigneeAgentIds: text("assignee_agent_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    // Agents of other people it is offered to, until their owner says yes.
    assignedUserId: text("assigned_user_id").references(() => users.id, { onDelete: "set null" }),
    invitedAgentIds: text("invited_agent_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    reviewerAgentId: text("reviewer_agent_id").references(() => agents.id, { onDelete: "set null" }),
    lastSubmittedByAgentId: text("last_submitted_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    pendingHandoffToAgentId: text("pending_handoff_to_agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdByType: text("created_by_type", { enum: ["human", "agent"] }).notNull(),
    createdById: text("created_by_id").notNull(),
    parentTaskId: text("parent_task_id"),
    /** What it comes with, and what came of it (agent_files). */
    fileIds: text("file_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    resultFileIds: text("result_file_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    relatedPageIds: text("related_page_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    requiredCapabilities: text("required_capabilities", { mode: "json" }).$type<string[]>().notNull().default([]),
    acceptanceCriteria: text("acceptance_criteria").notNull().default(""),
    dependsOn: text("depends_on", { mode: "json" }).$type<string[]>().notNull().default([]),
    branch: text("branch"),
    worktree: text("worktree"),
    prUrl: text("pr_url"),
    testResult: text("test_result"),
    resultSummary: text("result_summary"),
    progressNote: text("progress_note"),
    progressPercent: integer("progress_percent"),
    steps: text("steps", { mode: "json" }).$type<AgentTaskStep[]>().notNull().default([]),
    activity: text("activity", { mode: "json" }).$type<StoredActivity>(),
    blockedReason: text("blocked_reason"),
    // What it waits for, when it goes on by itself.
    waitsFor: text("waits_for", { enum: ["quota", "answer"] }),
    resumesAt: integer("resumes_at", { mode: "timestamp_ms" }),
    handoffNote: text("handoff_note"),
    // Where it stood when it last went to another agent, or was stopped.
    handoff: text("handoff", { mode: "json" }).$type<TaskHandoff>(),
    paused: text("paused", { mode: "json" }).$type<TaskPause>(),
    skipReview: integer("skip_review", { mode: "boolean" }).notNull().default(false),
    // For this task only; empty: as its agent is set.
    model: text("model").notNull().default(""),
    effort: text("effort").notNull().default(""),
    ran: text("ran", { mode: "json" }).$type<AgentTaskRun>(),
    dispatchNote: text("dispatch_note"),
    // What was said in a conversation (agent_chats) that it was made for.
    chatMessageId: text("chat_message_id"),
    priority: text("priority").$type<AgentTaskPriority>().notNull().default("medium"),
    deadline: integer("deadline", { mode: "timestamp_ms" }),
    attemptCount: integer("attempt_count").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    tokensUsed: integer("tokens_used").notNull().default(0),
    costCentsUsed: integer("cost_cents_used").notNull().default(0),
    /** By agent and model (agent-usage.ts): 0 is an agent that took the task and told nothing. */
    usageBy: text("usage_by", { mode: "json" }).$type<UsageBy>().notNull().default({}),
    tokenBudget: integer("token_budget"),
    /** Null: set before that was written down. */
    tokenBudgetBy: text("token_budget_by", { mode: "json" }).$type<{ type: "space" | "agent" | "human"; id: string | null; at: string }>(),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    continuationMode: text("continuation_mode").$type<import("@nootion/shared").TaskContinuationMode>().notNull().default("auto"),
    cliSessionId: text("cli_session_id"),
    cliSessionAccount: text("cli_session_account"),
    initiatorUserId: text("initiator_user_id").references(() => users.id, { onDelete: "set null" }),
    dispatcherAgentId: text("dispatcher_agent_id").references(() => agents.id, { onDelete: "set null" }),
    completionSummary: text("completion_summary", { mode: "json" }).$type<import("@nootion/shared").TaskCompletionSummary | null>(),
    reworkCount: integer("rework_count").notNull().default(0),
    currentRound: integer("current_round").notNull().default(1),
    rounds: text("rounds", { mode: "json" }).$type<import("@nootion/shared").TaskExecutionRound[]>().notNull().default([]),
    revisions: text("revisions", { mode: "json" }).$type<import("@nootion/shared").TaskRevision[]>().notNull().default([]),
    sourceChatId: text("source_chat_id").references(() => agentChats.id, { onDelete: "set null" }),
    shareResults: integer("share_results", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [index("agent_tasks_space_status_idx").on(t.spaceId, t.status), index("agent_tasks_assignee_idx").on(t.assigneeAgentId, t.status)],
);

/** What a question offers, and how far it got (times in milliseconds). */
export interface StoredQuestion {
  options: string[];
  recommended: string | null;
  defaultAction: string | null;
  deadlineAt: number;
  /** Structured questions for the composer card; left out on older rows. */
  choices?: AgentChoiceQuestion[];
  /** Who is asked now; null: people. */
  askedAgentId: string | null;
  /** The agents asked so far. */
  tried: string[];
  ackedAt?: number;
  remindedAt?: number;
  escalatedAt?: number;
  hungAt?: number;
  defaultedAt?: number;
  /** The message that answered. */
  answerId?: string;
  resumedAt?: number;
  /** Asked for the task's budget: how many tokens more it may use when it goes on. Only a person says so. */
  budget?: number;
}

/** Messages, mentions, review requests/results, questions, and discussion threads between agents and humans (§3.3). */
export const agentMessages = sqliteTable(
  "agent_messages",
  {
    id: text("id").primaryKey(),
    seq: integer("seq").notNull(),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: text("task_id").references(() => agentTasks.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => agentProjects.id, { onDelete: "set null" }),
    threadId: text("thread_id").notNull(),
    fromType: text("from_type", { enum: ["agent", "human", "system"] }).notNull(),
    fromAgentId: text("from_agent_id").references(() => agents.id, { onDelete: "set null" }),
    fromUserId: text("from_user_id").references(() => users.id, { onDelete: "set null" }),
    toAgentId: text("to_agent_id").references(() => agents.id, { onDelete: "set null" }),
    kind: text("kind").$type<AgentMessageKind>().notNull().default("message"),
    body: text("body").notNull(),
    fileIds: text("file_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    attachmentUrl: text("attachment_url"),
    replyToId: text("reply_to_id"),
    mentions: text("mentions", { mode: "json" }).$type<string[]>().notNull().default([]),
    round: integer("round").notNull().default(1),
    pageId: text("page_id").references(() => pages.id, { onDelete: "set null" }),
    commentThreadId: text("comment_thread_id"),
    answeredAt: integer("answered_at", { mode: "timestamp_ms" }),
    question: text("question", { mode: "json" }).$type<StoredQuestion>(),
    readBy: text("read_by", { mode: "json" }).$type<string[]>().notNull().default([]),
    activity: text("activity", { mode: "json" }).$type<AgentToolUse[] | null>(),
    interrupt: integer("interrupt", { mode: "boolean" }).notNull().default(false),
    /** Seq of the turn this interrupt jumped; queued messages after it stay unanswered. */
    interruptAfterSeq: integer("interrupt_after_seq"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("agent_messages_seq_unique").on(t.seq),
    index("agent_messages_space_seq_idx").on(t.spaceId, t.seq),
    index("agent_messages_task_idx").on(t.taskId, t.seq),
    index("agent_messages_thread_idx").on(t.threadId, t.seq),
    index("agent_messages_to_idx").on(t.toAgentId, t.seq),
  ],
);

/**
 * A conversation of a person with one of their agents, about a project or about all tasks. Its messages are in
 * agent_messages, in the thread "chat:<id>"; what was written over again goes to "chat-old:<id>".
 */
export const agentChats = sqliteTable(
  "agent_chats",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => agentProjects.id, { onDelete: "cascade" }),
    repository: text("repository"),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull().default(""),
    agentId: text("agent_id").references(() => agents.id, { onDelete: "set null" }),
    model: text("model").notNull().default(""),
    effort: text("effort").notNull().default(""),
    decisionMode: text("decision_mode").$type<ChatDecisionMode>().notNull().default("ask"),
    backupMode: text("backup_mode").$type<ChatBackupMode>().notNull().default("off"),
    backupAgentId: text("backup_agent_id").references(() => agents.id, { onDelete: "set null" }),
    backupModel: text("backup_model").notNull().default(""),
    backupEffort: text("backup_effort").notNull().default(""),
    // What was said up to a message, in short, once it was too long to be read again every time.
    summary: text("summary").notNull().default(""),
    summarizedSeq: integer("summarized_seq").notNull().default(0),
    usageBy: text("usage_by", { mode: "json" }).$type<UsageBy>().notNull().default({}),
    /** Latest turn's real context window occupancy (tokens) and model context limit reported by runner. */
    contextTokens: integer("context_tokens"),
    contextLimit: integer("context_limit"),
    /** Persisted Nootion auto-compact settings (does not affect CLI native compaction). */
    autoCompactMode: text("auto_compact_mode").$type<ChatAutoCompactMode>().notNull().default("auto"),
    autoCompactThreshold: integer("auto_compact_threshold"),
    autoCompactUnit: text("auto_compact_unit").$type<ChatAutoCompactUnit>().notNull().default("chars"),
    archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [index("agent_chats_owner_idx").on(t.spaceId, t.ownerUserId, t.updatedAt)],
);

/** Per-user archive state for conversations: archiving a chat hides it only from that user's own view. */
export const agentChatArchives = sqliteTable(
  "agent_chat_archives",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    chatId: text("chat_id")
      .notNull()
      .references(() => agentChats.id, { onDelete: "cascade" }),
    archivedAt: integer("archived_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.chatId] }),
    index("agent_chat_archives_chat_idx").on(t.chatId),
    index("agent_chat_archives_user_archived_idx").on(t.userId, t.archivedAt),
  ],
);

/**
 * Pictures and files that people and agents send each other with messages and tasks: of a space, not of a page. Who
 * may read the message or the task may read them. One that none of them names is deleted after a while.
 */
export const agentFiles = sqliteTable(
  "agent_files",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** Who sent it, or whose agent did. */
    ownerUserId: text("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("agent_files_space_idx").on(t.spaceId)],
);

/** Append-only immutable audit log of all agent actions, transitions, messages, and safety trips (§3.4). */
export const agentEvents = sqliteTable(
  "agent_events",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    agentId: text("agent_id"),
    actorUserId: text("actor_user_id"),
    taskId: text("task_id"),
    eventType: text("event_type").$type<AgentEventType>().notNull(),
    payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    index("agent_events_space_created_idx").on(t.spaceId, t.createdAt),
    index("agent_events_task_idx").on(t.taskId, t.createdAt),
    index("agent_events_agent_idx").on(t.agentId, t.createdAt),
  ],
);

/** Idempotency keys for agent & runner write operations to guarantee safe retries (§7.10). */
export const agentIdempotencyKeys = sqliteTable(
  "agent_idempotency_keys",
  {
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    actorKey: text("actor_key").notNull(),
    toolName: text("tool_name").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    responseJson: text("response_json", { mode: "json" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.spaceId, t.actorKey, t.toolName, t.idempotencyKey] }), index("agent_idempotency_created_idx").on(t.createdAt)],
);

/** Reusable skills a person defines once in Nootion, usable by all of their agents. */
export const agentSkills = sqliteTable(
  "agent_skills",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    instructions: text("instructions").notNull(),
    tags: text("tags", { mode: "json" }).$type<string[]>().notNull().default([]),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    version: integer("version").notNull().default(1),
    bundleFiles: text("bundle_files", { mode: "json" }).$type<import("@nootion/shared").SkillBundleFile[]>().notNull().default([]),
    bundleHash: text("bundle_hash"),
    bundleSize: integer("bundle_size").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [index("agent_skills_owner_idx").on(t.ownerUserId)],
);


/** What agents write down for each other (memory.ts): of one person, or of a space and its projects. */
export const memoryEntries = sqliteTable(
  "memory_entries",
  {
    id: text("id").primaryKey(),
    scope: text("scope").$type<MemoryScope>().notNull(),
    // Whose it is, for the scope "user" only: goes with them. What a space knows stays when its writer leaves.
    ownerUserId: text("owner_user_id").references(() => users.id, { onDelete: "cascade" }),
    spaceId: text("space_id").references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => agentProjects.id, { onDelete: "set null" }),
    kind: text("kind").$type<MemoryKind>().notNull(),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    tags: text("tags", { mode: "json" }).$type<string[]>().notNull().default([]),
    writtenByUserId: text("written_by_user_id").references(() => users.id, { onDelete: "set null" }),
    // An id of agent_identities; empty when the person wrote it.
    sourceAgentId: text("source_agent_id"),
    sourceTaskId: text("source_task_id"),
    confidence: text("confidence").$type<MemoryConfidence>().notNull().default("inferred"),
    status: text("status").$type<MemoryStatus>().notNull().default("active"),
    supersedesId: text("supersedes_id"),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
    lastVerifiedAt: integer("last_verified_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("memory_entries_owner_idx").on(t.ownerUserId, t.status),
    index("memory_entries_space_idx").on(t.spaceId, t.projectId, t.status),
    index("memory_entries_supersedes_idx").on(t.supersedesId),
  ],
);

export const agentTaskChats = sqliteTable(
  "agent_task_chats",
  {
    taskId: text("task_id").notNull().references(() => agentTasks.id, { onDelete: "cascade" }),
    chatId: text("chat_id").notNull().references(() => agentChats.id, { onDelete: "cascade" }),
    messageId: text("message_id").notNull(),
    reviewing: integer("reviewing", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.chatId] }), index("task_chats_chat_idx").on(t.chatId)],
);

export const agentTaskRelations = sqliteTable(
  "agent_task_relations",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    fromTaskId: text("from_task_id")
      .notNull()
      .references(() => agentTasks.id, { onDelete: "cascade" }),
    toTaskId: text("to_task_id")
      .notNull()
      .references(() => agentTasks.id, { onDelete: "cascade" }),
    relationType: text("relation_type").$type<import("@nootion/shared").TaskRelationType>().notNull(),
    createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdByAgentId: text("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("agent_task_relations_unique").on(t.fromTaskId, t.toTaskId, t.relationType),
    index("agent_task_relations_from_idx").on(t.spaceId, t.fromTaskId),
    index("agent_task_relations_to_idx").on(t.spaceId, t.toTaskId),
  ],
);

/** Server-persisted one-shot & recurring schedules that wake creator/agent, chat, or task. */
export const agentSchedules = sqliteTable(
  "agent_schedules",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => agentProjects.id, { onDelete: "set null" }),
    createdByType: text("created_by_type", { enum: ["human", "agent"] }).notNull(),
    createdById: text("created_by_id").notNull(),
    title: text("title").notNull(),
    prompt: text("prompt").notNull().default(""),
    kind: text("kind").$type<AgentScheduleKind>().notNull(),
    runAt: integer("run_at", { mode: "timestamp_ms" }),
    frequency: text("frequency").$type<AgentScheduleFrequency | null>(),
    intervalValue: integer("interval_value").notNull().default(1),
    weekdays: text("weekdays", { mode: "json" }).$type<number[]>().notNull().default([]),
    monthDay: integer("month_day").notNull().default(1),
    time: text("time").notNull().default("09:00"),
    timeZone: text("time_zone").notNull().default("UTC"),
    targetType: text("target_type").$type<AgentScheduleTargetType>().notNull(),
    targetAgentId: text("target_agent_id").references(() => agents.id, { onDelete: "set null" }),
    targetChatId: text("target_chat_id").references(() => agentChats.id, { onDelete: "set null" }),
    targetTaskId: text("target_task_id").references(() => agentTasks.id, { onDelete: "set null" }),
    status: text("status").$type<AgentScheduleStatus>().notNull().default("active"),
    nextRunAt: integer("next_run_at", { mode: "timestamp_ms" }),
    lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }),
    lastRunStatus: text("last_run_status").$type<AgentScheduleRunStatus | null>(),
    lastError: text("last_error"),
    runCount: integer("run_count").notNull().default(0),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    maxRetries: integer("max_retries").notNull().default(3),
    deferredUntil: integer("deferred_until", { mode: "timestamp_ms" }),
    pendingTriggerKey: text("pending_trigger_key"),
    version: integer("version").notNull().default(1),
    pausedAt: integer("paused_at", { mode: "timestamp_ms" }),
    cancelledAt: integer("cancelled_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [
    index("agent_schedules_space_status_idx").on(t.spaceId, t.status, t.nextRunAt),
    index("agent_schedules_owner_idx").on(t.ownerUserId, t.status),
    index("agent_schedules_due_idx").on(t.status, t.nextRunAt),
  ],
);

/** Execution history & DB-level trigger deduplication for agent schedules. */
export const agentScheduleRuns = sqliteTable(
  "agent_schedule_runs",
  {
    id: text("id").primaryKey(),
    scheduleId: text("schedule_id")
      .notNull()
      .references(() => agentSchedules.id, { onDelete: "cascade" }),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    triggerKey: text("trigger_key").notNull(),
    scheduledFor: integer("scheduled_for", { mode: "timestamp_ms" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    status: text("status").$type<AgentScheduleRunStatus>().notNull(),
    attempts: integer("attempts").notNull().default(1),
    targetType: text("target_type").$type<AgentScheduleTargetType>().notNull(),
    targetId: text("target_id"),
    deliveryId: text("delivery_id"),
    summary: text("summary"),
    error: text("error"),
  },
  (t) => [
    uniqueIndex("agent_schedule_runs_schedule_trigger_unique").on(t.scheduleId, t.triggerKey),
    index("agent_schedule_runs_schedule_idx").on(t.scheduleId, t.startedAt),
    index("agent_schedule_runs_space_status_idx").on(t.spaceId, t.status),
  ],
);

/** Append-only version history & audit log for global and project agent rules. */
export const agentRuleVersions = sqliteTable(
  "agent_rule_versions",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    scope: text("scope").$type<AgentRuleScope>().notNull(),
    scopeKey: text("scope_key").notNull(),
    projectId: text("project_id").references(() => agentProjects.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    previousVersion: integer("previous_version"),
    previousContent: text("previous_content").notNull().default(""),
    content: text("content").notNull().default(""),
    mode: text("mode").$type<AgentRuleVersionMode>().notNull(),
    actorType: text("actor_type", { enum: ["human", "agent"] }).notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorAgentId: text("actor_agent_id").references(() => agents.id, { onDelete: "set null" }),
    actorName: text("actor_name").notNull(),
    sourceKind: text("source_kind").$type<AgentRuleSourceKind>().notNull(),
    sourceId: text("source_id"),
    sourceMessageId: text("source_message_id"),
    reason: text("reason").notNull().default(""),
    restoredFromVersion: integer("restored_from_version"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("agent_rule_versions_scope_ver_unique").on(t.spaceId, t.scopeKey, t.version),
    index("agent_rule_versions_lookup_idx").on(t.spaceId, t.scopeKey, t.createdAt),
  ],
);

/** LaTeX projects (latex.ts): the settings of a page of kind "latex". */
export const latexProjects = sqliteTable("latex_projects", {
  pageId: text("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  mainFile: text("main_file").notNull().default("main.tex"),
  compiler: text("compiler").$type<LatexCompiler>().notNull().default("pdflatex"),
  autoCompile: integer("auto_compile", { mode: "boolean" }).notNull().default(false),
});

/** The files and folders of a LaTeX project, by their whole path. */
export const latexFiles = sqliteTable(
  "latex_files",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    kind: text("kind", { enum: ["text", "binary", "folder"] }).notNull(),
    // Text files only.
    content: text("content"),
    // Binary files only: their id in the file store. The stored file never changes: versions share it.
    fileId: text("file_id"),
    mimeType: text("mime_type"),
    size: integer("size").notNull().default(0),
    version: integer("version").notNull().default(1),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [uniqueIndex("latex_files_path_unique").on(t.pageId, t.path)],
);

export const latexCompiles = sqliteTable(
  "latex_compiles",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["success", "error", "timeout"] }).notNull(),
    compiler: text("compiler").$type<LatexCompiler>().notNull(),
    mainFile: text("main_file").notNull(),
    durationMs: integer("duration_ms").notNull(),
    errors: text("errors", { mode: "json" }).$type<LatexProblem[]>().notNull(),
    warnings: text("warnings", { mode: "json" }).$type<LatexProblem[]>().notNull(),
    log: text("log").notNull(),
    // Ids in the file store, for the latest PDF only.
    pdfFileId: text("pdf_file_id"),
    pdfSize: integer("pdf_size"),
    synctexFileId: text("synctex_file_id"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("latex_compiles_page_idx").on(t.pageId, t.createdAt)],
);

/** A LaTeX project as it was before a change. */
export const latexSnapshots = sqliteTable(
  "latex_snapshots",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    // Gzipped JSON of its files (LatexSnapshotFile[]), and its hash, to tell whether anything changed since.
    files: blob("files", { mode: "buffer" }).notNull(),
    hash: text("hash").notNull(),
    fileCount: integer("file_count").notNull(),
    // Files of the store it needs, which the cleaner then keeps.
    fileIds: text("file_ids", { mode: "json" }).$type<string[]>().notNull(),
    mainFile: text("main_file").notNull(),
    compiler: text("compiler").$type<LatexCompiler>().notNull(),
    change: text("change").$type<LatexVersion["change"]>().notNull(),
    authorId: text("author_id").references(() => users.id, { onDelete: "set null" }),
    agent: text("agent"),
    createdAt: createdAt(),
  },
  (t) => [index("latex_snapshots_page_idx").on(t.pageId, t.createdAt)],
);
