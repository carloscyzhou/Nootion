import type { Editor, Range } from "@tiptap/core";
import {
  CheckSquare,
  Code,
  FileSymlink,
  FileText,
  Image as ImageIcon,
  Link2,
  List,
  ListOrdered,
  Mic,
  Minus,
  Paperclip,
  Quote,
  Table,
  Lightbulb,
  Database,
  Columns2,
  Columns3,
  CalendarDays,
  CalendarClock,
  Clock,
  ListChecks,
  SlidersHorizontal,
  Star,
  Bell,
  MousePointerClick,
  ListTree,
  BarChart3,
  Clock3,
  CloudSun,
  Gauge,
  Grid3x3,
  Hourglass,
  Images,
  Timer,
  MessageSquareQuote,
  Brush,
  Film,
  Code2,
  FolderGit2,
  AudioLines,
  Workflow,
  Sigma,
  Radical,
  RefreshCw,
  Rows3,
  Users,
} from "lucide-react";
import { currentLocale, parseNaturalDate, pluginNodeName, type ClientPluginInfo, type GroupSummary, type PageSummary, type SearchResult, type UserDirectoryEntry } from "@nootion/shared";
import { formatMentionDate } from "../lib/reminders";
import { api } from "../lib/api";
import { pageTitle } from "../lib/tree";
import { item } from "./suggestion";
import { mentionRows } from "./pageLinks";
import { Avatar } from "../components/Avatar";
import { insertFiles, insertUploaded, pickFiles } from "./upload";
import { fileSources } from "../plugins/registry";
import { t, type MessageKey } from "@nootion/shared";
import { HeadingIcon, TextIcon, ToggleHeadingIcon, ToggleIcon } from "./blockIcons";
import { pageIcon } from "../lib/icons";

export interface CommandContext {
  pageId: string;
  workspaceId: string;
  /** Called after a subpage is created (its id for a page, which may then open), so the sidebar can refresh. */
  onPageCreated: (pageId?: string) => void | Promise<void>;
  /** Pages the user can link to, for "@". */
  linkablePages: () => PageSummary[];
  /** Database rows whose title has the words typed after "@" (rows are not in the page trees). */
  searchRows?: (query: string) => Promise<SearchResult[]>;
  /** Installed plugins: enabled ones add their blocks to the "/" menu. */
  plugins: ClientPluginInfo[];
  /** The user editing, who receives the reminders they set. */
  userId: string | null;
  /** People who can be mentioned with "@". */
  people: () => UserDirectoryEntry[];
  /** Groups who can be mentioned with "@" (everyone in them is told). */
  groups?: () => GroupSummary[];
  /** Whether server-side voice input is enabled. */
  voiceEnabled?: () => boolean;
  /** Starts live voice transcription at the current cursor. */
  onVoiceInput?: () => void;
}

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** The "/" menu's sections, in order, and what is typed for a block without the menu. */
const SECTIONS: [name: MessageKey, titles: string[]][] = [
  [
    "slash.section.basic",
    ["Text", "Heading 1", "Heading 2", "Heading 3", "Bullet list", "Numbered list", "To-do list", "Toggle", "Page", "Callout", "Quote", "Table", "Divider", "Link to page"],
  ],
  ["slash.section.media", ["Image", "Video", "Audio", "Voice input", "Code", "File"]],
  ["slash.section.data", ["Database", "Linked view", "Calendar", "Database rows", "Chart", "Value"]],
  [
    "slash.section.advanced",
    [
      "Table of contents",
      "Equation",
      "Inline equation",
      "Button",
      "Synced block",
      "Toggle heading 1",
      "Toggle heading 2",
      "Toggle heading 3",
      "2 columns",
      "3 columns",
      "Mermaid",
      "Drawing",
    ],
  ],
  ["slash.section.embed", ["HTML", "GitHub"]],
];
const SHORTCUTS: Record<string, string> = {
  "Heading 1": "#",
  "Heading 2": "##",
  "Heading 3": "###",
  "Bullet list": "-",
  "Numbered list": "1.",
  "To-do list": "[]",
  Quote: ">",
  Code: "```",
  Divider: "---",
  "Link to page": "@",
};
/** "Bullet list" → "slash.bulletList", its name in the user's language. */
const nameKey = (title: string) =>
  `slash.${title
    .replace(/[^A-Za-z0-9 ]/g, "")
    .split(" ")
    .map((w, i) => (i ? w[0]!.toUpperCase() + w.slice(1) : w.toLowerCase()))
    .join("")}` as MessageKey;

/** `omit`: titles of commands left out (inside a synced block). */
export function slashItems(ctx: CommandContext, omit: ReadonlySet<string> = new Set()) {
  const del = (e: Editor, r: Range) => e.chain().focus().deleteRange(r);
  const builtIn = [
    item("Text", t("command.text"), <TextIcon />, (e, r) => del(e, r).setParagraph().run(), "paragraph"),
    item("Heading 1", t("command.h1"), <HeadingIcon level={1} />, (e, r) => del(e, r).setHeading({ level: 1 }).run(), "h1 title"),
    item("Heading 2", t("command.h2"), <HeadingIcon level={2} />, (e, r) => del(e, r).setHeading({ level: 2 }).run(), "h2 title"),
    item("Heading 3", t("command.h3"), <HeadingIcon level={3} />, (e, r) => del(e, r).setHeading({ level: 3 }).run(), "h3 title"),
    item("Bullet list", t("command.bullets"), <List size={20} />, (e, r) => del(e, r).toggleBulletList().run(), "ul"),
    item("Numbered list", t("command.numbers"), <ListOrdered size={20} />, (e, r) => del(e, r).toggleOrderedList().run(), "ordered ol"),
    item("To-do list", t("command.todo"), <CheckSquare size={20} />, (e, r) => del(e, r).toggleTaskList().run(), "todo task checkbox"),
    item("Quote", t("command.quote"), <Quote size={20} />, (e, r) => del(e, r).toggleBlockquote().run(), "blockquote"),
    item("Callout", t("command.callout"), <Lightbulb size={20} />, (e, r) => del(e, r).setCallout().run(), "note info"),
    item("Toggle", t("command.toggle"), <ToggleIcon />, (e, r) => del(e, r).insertToggle().run(), "collapse details fold"),
    item("Toggle heading 1", t("command.toggleH1"), <ToggleHeadingIcon level={1} />, (e, r) => del(e, r).insertToggle(1).run(), "collapse h1"),
    item("Toggle heading 2", t("command.toggleH2"), <ToggleHeadingIcon level={2} />, (e, r) => del(e, r).insertToggle(2).run(), "collapse h2"),
    item("Toggle heading 3", t("command.toggleH3"), <ToggleHeadingIcon level={3} />, (e, r) => del(e, r).insertToggle(3).run(), "collapse h3"),
    item("Table of contents", t("command.toc"), <ListTree size={20} />, (e, r) => del(e, r).insertTableOfContents().run(), "toc outline summary headings"),
    item("2 columns", t("command.columns2"), <Columns2 size={20} />, (e, r) => del(e, r).insertColumns(2).run(), "columns side layout"),
    item("3 columns", t("command.columns3"), <Columns3 size={20} />, (e, r) => del(e, r).insertColumns(3).run(), "columns side layout"),
    item("Code", t("command.code"), <Code size={20} />, (e, r) => del(e, r).toggleCodeBlock().run(), "codeblock"),
    item(
      "Mermaid",
      t("command.mermaid"),
      <Workflow size={20} />,
      (e, r) => del(e, r).setCodeBlock({ language: "mermaid" }).insertContent({ type: "text", text: t("mermaid.sample") }).run(),
      "diagram flowchart chart sequence graph gantt schema",
    ),
    item("Equation", t("command.equation"), <Sigma size={20} />, (e, r) => del(e, r).insertMathBlock().run(), "math maths latex formula formule katex équation tex"),
    item(
      "Inline equation",
      t("command.inlineEquation"),
      <Radical size={20} />,
      (e, r) => del(e, r).insertMathInline().run(),
      "math maths latex formula formule katex équation tex inline ligne",
    ),
    item("Table", t("command.table"), <Table size={20} />, (e, r) => del(e, r).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(), "grid"),
    item("Divider", t("command.divider"), <Minus size={20} />, (e, r) => del(e, r).setHorizontalRule().run(), "hr separator"),
    item(
      "Image",
      t("command.image"),
      <ImageIcon size={20} />,
      async (e, r) => {
        del(e, r).run();
        await insertFiles(e, ctx.pageId, await pickFiles("image/*"));
      },
      "photo picture img",
    ),
    item(
      "File",
      t("command.file"),
      <Paperclip size={20} />,
      async (e, r) => {
        del(e, r).run();
        await insertFiles(e, ctx.pageId, await pickFiles("*/*"));
      },
      "pdf attachment upload",
    ),
    item(
      "Page",
      t("command.page"),
      <FileText size={20} />,
      async (e, r) => {
        del(e, r).run();
        const res = await api<{ page: PageSummary }>("/pages", {
          method: "POST",
          body: { workspaceId: ctx.workspaceId, parentId: ctx.pageId, title: "", linkInParent: false },
        });
        e.chain().focus().insertPageLink({ pageId: res.page.id, title: "" }).run();
        await ctx.onPageCreated(res.page.id);
      },
      "subpage",
    ),
    item(
      "Database",
      t("command.database"),
      <Database size={20} />,
      async (e, r) => {
        del(e, r).run();
        const res = await api<{ database: { id: string } }>("/databases", {
          method: "POST",
          body: { workspaceId: ctx.workspaceId, parentId: ctx.pageId, title: "" },
        });
        e.chain().focus().insertDatabase(res.database.id).run();
        ctx.onPageCreated();
      },
      "db table",
    ),
    item(
      "Linked view",
      t("command.linkedView"),
      <Link2 size={20} />,
      (e, r) => del(e, r).insertLinkedView().run(),
      "linked database view existing filtered vue liée base existante filtrée lien",
    ),
    item(
      "Synced block",
      t("command.synced"),
      <RefreshCw size={20} />,
      (e, r) => del(e, r).insertSyncedBlock().run(),
      "synced sync bloc synchronisé synchroniser copie partagé shared reuse réutiliser",
    ),
    item(
      "Button",
      t("command.button"),
      <MousePointerClick size={20} />,
      (e, r) => del(e, r).insertButton().run(),
      "action automation form webhook bouton formulaire",
    ),
    item(
      "Drawing",
      t("command.drawing"),
      <Brush size={20} />,
      (e, r) => del(e, r).insertDrawing().run(),
      "dessin draw sketch croquis whiteboard tableau blanc canvas miro pen stylo",
    ),
    item(
      "Video",
      t("command.video"),
      <Film size={20} />,
      (e, r) => del(e, r).insertVideo().run(),
      "vidéo youtube vimeo dailymotion loom peertube twitch embed intégrer film movie mp4",
    ),
    item(
      "HTML",
      t("command.html"),
      <Code2 size={20} />,
      (e, r) => del(e, r).insertHtmlEmbed().run(),
      "html embed iframe web page site intégrer einbetten incrustar incorporare 嵌入 网页",
    ),
    item(
      "GitHub",
      t("command.github"),
      <FolderGit2 size={20} />,
      (e, r) => del(e, r).insertGithubRepo().run(),
      "github git repository repo dépôt code source readme 仓库 代码 文档",
    ),
    item(
      "Audio",
      t("command.audio"),
      <AudioLines size={20} />,
      (e, r) => del(e, r).insertAudio().run(),
      "audio son sound musique music mp3 m4a wav ogg podcast enregistrement recording mémo vocal voice note interview",
    ),
    item("Calendar", t("command.calendar"), <CalendarDays size={20} />, (e, r) => del(e, r).insertCalendar().run(), "agenda events dates ical"),
    item("Recent pages", t("command.recentPages"), <Clock size={20} />, (e, r) => del(e, r).insertWidget("recentPages").run(), "widget visited history home"),
    item("Favorites", t("command.favoritesList"), <Star size={20} />, (e, r) => del(e, r).insertWidget("favoritesList").run(), "widget starred home"),
    item("Tasks", t("command.tasksList"), <ListChecks size={20} />, (e, r) => del(e, r).insertWidget("tasksList").run(), "widget to-do todo checklist tâches home"),
    item(
      "Upcoming events",
      t("command.upcomingEvents"),
      <CalendarClock size={20} />,
      (e, r) => del(e, r).insertWidget("upcomingEvents").run(),
      "widget agenda next home",
    ),
    item(
      "Database rows",
      t("command.databaseRows"),
      <Rows3 size={20} />,
      (e, r) => del(e, r).insertWidget("databaseRows").run(),
      "widget todo tasks list home",
    ),
    item(
      "Chart",
      t("command.chart"),
      <BarChart3 size={20} />,
      (e, r) => del(e, r).insertWidget("chart").run(),
      "widget graph graphique diagramme stats bar pie donut",
    ),
    item(
      "Value",
      t("command.metric"),
      <Gauge size={20} />,
      (e, r) => del(e, r).insertWidget("metric").run(),
      "widget kpi valeur value metric indicateur dashboard tableau de bord chiffre nombre total somme sum average moyenne stat tuile tile",
    ),
    item(
      "Progress bar",
      t("command.progressBar"),
      <SlidersHorizontal size={20} />,
      (e, r) => del(e, r).insertWidget("progressBar").run(),
      "widget progression goal objectif year année",
    ),
    item(
      "Countdown",
      t("command.countdown"),
      <Hourglass size={20} />,
      (e, r) => del(e, r).insertWidget("countdown").run(),
      "widget compte rebours deadline timer",
    ),
    item("Pomodoro", t("command.pomodoro"), <Timer size={20} />, (e, r) => del(e, r).insertWidget("pomodoro").run(), "widget minuteur focus timer"),
    item(
      "Habit tracker",
      t("command.habitTracker"),
      <Grid3x3 size={20} />,
      (e, r) => del(e, r).insertWidget("habitTracker").run(),
      "widget habitude streak suivi",
    ),
    item("Clock", t("command.clock"), <Clock3 size={20} />, (e, r) => del(e, r).insertWidget("clock").run(), "widget horloge heure time zone"),
    item("Weather", t("command.weather"), <CloudSun size={20} />, (e, r) => del(e, r).insertWidget("weather").run(), "widget météo meteo forecast"),
    item("Quote of the day", t("command.quoteOfDay"), <MessageSquareQuote size={20} />, (e, r) => del(e, r).insertWidget("quoteOfDay").run(), "widget citation jour daily"),
    item(
      "Carousel",
      t("command.carousel"),
      <Images size={20} />,
      (e, r) => del(e, r).insertWidget("imageCarousel").run(),
      "widget carrousel diaporama slideshow gallery images",
    ),
    item("Link to page", t("command.link"), <FileSymlink size={20} />, (e, r) => del(e, r).insertContent("@").run(), "mention"),
    item(
      "Voice input",
      t("command.voiceInput"),
      <Mic size={20} />,
      (e, r) => {
        del(e, r).run();
        ctx.onVoiceInput?.();
      },
      "voice speech dictate mic microphone asr 语音 输入 听写 麦克风",
    ),
  ].filter((i) => !omit.has(i.title));
  const fromPlugins = [
    // Other places to pick files from (cloud drives…), from plugins (before their blocks: "/nextcloud" picks files, "/nextcloud link" a link block).
    ...fileSources().map((source) =>
      item(
        source.label,
        t("command.fileFrom", { source: source.label }),
        <span className="w-4 text-center text-base leading-none">{source.icon ?? "📁"}</span>,
        async (e, r) => {
          del(e, r).run();
          for (const up of (await source.pick({ pageId: ctx.pageId, multiple: true })) ?? []) insertUploaded(e, up);
        },
        `${source.keywords ?? ""} file image fichier`,
      ),
    ),
    // Blocks of enabled plugins.
    ...ctx.plugins
      .filter((p) => p.enabled)
      .flatMap((p) =>
        p.blocks.map((b) =>
          item(
            b.title,
            b.description,
            <span className="w-4 text-center text-base leading-none">{b.icon}</span>,
            (e, r) =>
              del(e, r)
                .insertContent({ type: pluginNodeName(p.id, b.id), attrs: { data: JSON.stringify(b.defaultData) } })
                .run(),
            `${b.keywords} ${p.name}`,
          ),
        ),
      ),
  ].filter((i) => !omit.has(i.title));
  // In their sections' order; what no section names is a widget, or a plugin's.
  const order = new Map(SECTIONS.flatMap(([, titles]) => titles).map((title, i) => [title, i]));
  const sectionOf = new Map(SECTIONS.flatMap(([name, titles]) => titles.map((title) => [title, name] as const)));
  const all = builtIn
    .map((i) => ({ ...i, label: t(nameKey(i.title)), shortcut: SHORTCUTS[i.title], section: t(sectionOf.get(i.title) ?? "slash.section.widgets") }))
    .sort((a, b) => (order.get(a.title) ?? 1000) - (order.get(b.title) ?? 1000))
    .concat(fromPlugins.map((i) => ({ ...i, label: i.title, shortcut: undefined as unknown as string, section: t("slash.section.plugins") })));
  return ({ query }: { query: string }) => {
    const q = norm(query).trim();
    // Typing on past a non-matching command closes the menu.
    if (q.length > 25) return [];
    // Searched in English and in the user's language. "/heading1" and "/heading 1" both match "Heading 1".
    const compact = q.replace(/[\s-]/g, "");
    const available = ctx.voiceEnabled?.() ? all : all.filter((i) => i.title !== "Voice input");
    const found = available.filter(
      (i) => norm(`${i.title} ${i.label} ${i.hint} ${i.keywords}`).includes(q) || norm(`${i.title}|${i.label}|${i.hint}`).replace(/[\s-]/g, "").includes(compact),
    );
    // Names starting with what was typed come first: "/2 col" puts "2 columns" before "Toggle heading 2".
    const starts = (i: (typeof all)[number]) => norm(i.title).startsWith(q) || norm(i.label).startsWith(q) || norm(i.hint ?? "").startsWith(q);
    // Found by their name: no sections, the closest first.
    return q ? [...found.filter(starts), ...found.filter((i) => !starts(i))].map((i) => ({ ...i, section: undefined })) : found;
  };
}

/** "@": pages to link to, and dates written in words ("@tomorrow 9am", "@rappel vendredi"). */
export function mentionItems(ctx: CommandContext) {
  return async ({ query }: { query: string }) => {
    const q = norm(query);
    const linkable = ctx.linkablePages().filter((p) => p.id !== ctx.pageId && norm(pageTitle(p.title)).includes(q));
    const pages = linkable.slice(0, 12).map((p) =>
      item(pageTitle(p.title), "", pageIcon(p.icon) ?? <FileText size={20} />, (e, r) =>
        e.chain().focus().deleteRange(r).insertPageLink({ pageId: p.id, title: p.title }).run(),
      ),
    );
    // Database rows are found by the server (they can be many); their database is named beside them.
    const found = q.trim() && ctx.searchRows ? await ctx.searchRows(query).catch(() => []) : [];
    const rows = mentionRows(found, query, new Set([ctx.pageId, ...linkable.map((p) => p.id)])).map((r) =>
      item(pageTitle(r.title), r.path.at(-1) ?? t("editor.row"), pageIcon(r.icon) ?? <FileText size={20} />, (e, r2) =>
        e.chain().focus().deleteRange(r2).insertPageLink({ pageId: r.id, title: r.title }).run(),
      ),
    );
    const date = (text: string) => {
      const found = parseNaturalDate(text, new Date(), ["en", "zh"].includes(currentLocale()) ? "mdy" : "dmy");
      if (!found) return [];
      const remind = found.remind && !!ctx.userId;
      return [
        item(formatMentionDate(found.date), remind ? t("date.remindHint") : t("date.hint"), remind ? <Bell size={20} /> : <CalendarDays size={20} />, (e, r) =>
          e
            .chain()
            .focus()
            .deleteRange(r)
            .insertDate({ date: found.date, reminder: remind ? 0 : null, remindUser: remind ? ctx.userId : null })
            .run(),
        ),
      ];
    };
    const people = ctx
      .people()
      .filter((u) => norm(u.name).includes(q) || norm(u.email).startsWith(q))
      .slice(0, q ? 5 : 3)
      .map((u) =>
        item(u.name, t("editor.people"), <Avatar name={u.name} url={u.avatarUrl} size={18} />, (e, r) =>
          e.chain().focus().deleteRange(r).insertUserMention({ userId: u.id, name: u.name, by: ctx.userId }).run(),
        ),
      );
    const groups = (ctx.groups?.() ?? [])
      .filter((g) => norm(g.name).includes(q))
      .slice(0, q ? 3 : 2)
      .map((g) =>
        item(g.name, t("group.mention", { count: g.memberCount }), <Users size={20} />, (e, r) =>
          e.chain().focus().deleteRange(r).insertUserMention({ userId: null, groupId: g.id, name: g.name, by: ctx.userId }).run(),
        ),
      );
    // A date typed comes first; with nothing typed yet, today's date comes after the pages.
    return q.trim() ? [...date(query), ...people, ...groups, ...pages, ...rows] : [...people, ...groups, ...pages, ...date("today")];
  };
}
