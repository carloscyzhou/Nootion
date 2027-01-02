import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, Package, Plus, Search, Sparkles, Trash2, Upload } from "lucide-react";
import {
  MAX_SKILL_INSTRUCTIONS_CHARS,
  skillMatchesQuery,
  t,
  type CreateSkillInput,
  type SkillInfo,
  type SkillResponse,
  type SkillsResponse,
  type UpdateSkillInput,
} from "@nootion/shared";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { ask } from "../lib/confirm";
import { areaClass, Button, inputClass, Switch, titleClass } from "./parts";
import { Pane, PaneBody, PaneFoot, Section, Side } from "./Split";

const KEY = ["skills"];
const ADD = "add";

/** Installed skills of the signed-in person, for the skills dialog and `@` picker. */
export function useInstalledSkills() {
  return useQuery({
    queryKey: KEY,
    queryFn: () => api<SkillsResponse>("/skills"),
  });
}

const TEMPLATES: { name: string; description: string; tags: string[]; instructions: string }[] = [
  {
    name: "Code Review",
    description: "Review pull requests and diffs for bugs, edge cases, security, and maintainability.",
    tags: ["review", "quality"],
    instructions: [
      "## Review Checklist",
      "1. Verify correctness, edge cases, and error handling.",
      "2. Check for security issues (auth, injection, secrets, permissions).",
      "3. Check for performance regressions or unnecessary re-renders/queries.",
      "4. Ensure tests cover the new behavior and pass.",
      "5. Summarize findings concisely, grouped by Blocker / Suggestion / Nit.",
    ].join("\n"),
  },
  {
    name: "Bug Triage",
    description: "Reproduce, isolate root cause, fix cleanly, and add a regression test.",
    tags: ["debug", "fix"],
    instructions: [
      "## Bug Triage Workflow",
      "1. Reproduce the failure with a minimal command or test case.",
      "2. Trace the root cause instead of patching symptoms.",
      "3. Implement the smallest clean fix.",
      "4. Add a regression test that fails without the fix and passes with it.",
    ].join("\n"),
  },
  {
    name: "PR Summary",
    description: "Write clear, scannable pull request descriptions and test plans.",
    tags: ["git", "pr"],
    instructions: [
      "## PR Summary Format",
      "- **What changed**: 2–4 concise bullets focused on user/system impact.",
      "- **Why**: Root cause or product motivation.",
      "- **Verification**: Exact commands run and visual/manual checks performed.",
    ].join("\n"),
  },
  {
    name: "Release Check",
    description: "Pre-release verification for builds, migrations, i18n, and tests.",
    tags: ["release", "ci"],
    instructions: [
      "## Release Checklist",
      "1. Run typecheck, lint, i18n check, and full test suite.",
      "2. Verify database migrations are sequential and reversible/safe.",
      "3. Confirm production build succeeds cleanly.",
      "4. Update CHANGELOG.md with user-facing highlights.",
    ].join("\n"),
  },
];

const parseTags = (text: string) =>
  [
    ...new Set(
      text
        .split(/[,，、]/)
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ].slice(0, 12);

const formatBytes = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** Parse optional YAML frontmatter (`name`, `description`) from an imported SKILL.md file. */
function parseMarkdownSkill(filename: string, raw: string): { name: string; description: string; instructions: string } {
  const fallbackName = filename.replace(/\.md$/i, "").replace(/[-_]+/g, " ").trim() || "Skill";
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!fm) return { name: fallbackName, description: "", instructions: raw.trim() };
  const header = fm[1]!;
  const body = fm[2]!.trim();
  const name = header.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || fallbackName;
  const description = header.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || "";
  return { name, description, instructions: body || raw.trim() };
}

/** Reusable platform skills that all of a user's agents can discover and invoke via MCP. */
export function SkillsDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const list = useInstalledSkills();
  const skills = list.data?.skills ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const shown = skills.filter((s) => skillMatchesQuery(s, query));
  const chosen = picked === ADD ? undefined : (shown.find((s) => s.id === picked) ?? shown[0] ?? (query ? undefined : skills[0]));
  const put = ({ skill }: SkillResponse) =>
    qc.setQueryData<SkillsResponse>(KEY, (old) => {
      const rest = old?.skills ?? [];
      return { skills: rest.some((s) => s.id === skill.id) ? rest.map((s) => (s.id === skill.id ? skill : s)) : [...rest, skill] };
    });

  return (
    <Modal title={t("skills.title")} onClose={onClose} flush>
      <div className="flex min-h-0 flex-1 flex-col max-md:overflow-y-auto md:flex-row" data-skills>
        <Side title={t("skills.title")}>
          <label className="relative block">
            <Search size={16} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-dim" aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("skills.search")}
              aria-label={t("skills.search")}
              className={`${inputClass} h-10 py-0 pl-9`}
              data-skills-search
            />
          </label>
          <div className="space-y-0.5 md:min-h-0 md:overflow-y-auto">
            {shown.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setPicked(s.id)}
                aria-current={s.id === chosen?.id || undefined}
                data-skill={s.name}
                className={`flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-[15px] leading-snug outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${
                  s.id === chosen?.id ? "bg-card font-medium shadow-[0_1px_2px_rgb(0_0_0/0.04)]" : "hover:bg-fill"
                }`}
              >
                <span className={`size-2 shrink-0 rounded-full ${s.enabled ? "bg-[#34c759]" : "bg-dim/40"}`} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{s.name}</span>
                  <span className="block truncate text-[13px] text-dim">{!s.enabled ? t("skills.off") : s.description || s.tags.join(", ") || "Markdown"}</span>
                </span>
              </button>
            ))}
            {skills.length > 0 && !query && (
              <button
                type="button"
                onClick={() => setPicked(ADD)}
                aria-current={!chosen || undefined}
                data-skill={ADD}
                className={`flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-left text-[15px] leading-snug outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${
                  !chosen ? "bg-card font-medium" : "hover:bg-fill"
                }`}
              >
                <Plus size={16} className="shrink-0 text-link" />
                <span className="text-link">{t("skills.add")}</span>
              </button>
            )}
          </div>
          {!skills.length && <p className="text-[14px] leading-relaxed text-dim">{t("skills.what")}</p>}
          {!!skills.length && !shown.length && <p className="text-sm leading-relaxed text-dim">{t("skills.searchEmpty")}</p>}
        </Side>
        <Pane onClose={onClose}>
          <ErrorText error={list.error} />
          {chosen ? (
            <SkillEditor key={chosen.id} skill={chosen} onChange={put} onRemoved={() => setPicked(null)} />
          ) : (
            list.data &&
            !query && (
              <CreateSkill
                onCreated={(made) => {
                  put(made);
                  setPicked(made.skill.id);
                }}
              />
            )
          )}
        </Pane>
      </div>
    </Modal>
  );
}

function CreateSkill({ onCreated }: { onCreated: (made: SkillResponse) => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [instructions, setInstructions] = useState("");
  const [tooLong, setTooLong] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const add = useMutation({
    mutationFn: (body: CreateSkillInput) => api<SkillResponse>("/skills", { method: "POST", body }),
    onSuccess: onCreated,
  });

  const onImport = async (file: File | undefined) => {
    if (!file) return;
    const raw = await file.text();
    const parsed = parseMarkdownSkill(file.name, raw);
    setName(parsed.name.slice(0, 80));
    if (parsed.description) setDescription(parsed.description.slice(0, 300));
    // Too long is said, never cut: half of a skill tells the wrong thing.
    const { length } = parsed.instructions;
    setTooLong(length > MAX_SKILL_INSTRUCTIONS_CHARS ? t("skills.error.long", { length, max: MAX_SKILL_INSTRUCTIONS_CHARS }) : "");
    setInstructions(length > MAX_SKILL_INSTRUCTIONS_CHARS ? "" : parsed.instructions);
  };

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim() || !instructions.trim()) return;
        add.mutate({
          name: name.trim(),
          description: description.trim(),
          tags: parseTags(tagsText),
          instructions: instructions.trim(),
          enabled: true,
        });
      }}
      data-skill-create
    >
      <PaneBody>
        <Section
          title={t("skills.templates")}
          aside={
            <>
              <input
                ref={fileRef}
                type="file"
                accept=".md,.markdown,.txt,text/markdown,text/plain"
                className="hidden"
                onChange={(e) => {
                  void onImport(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[13px] font-medium text-link hover:bg-link/10"
              >
                <Upload size={14} /> {t("skills.importMd")}
              </button>
            </>
          }
        >
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 pr-6">
            {TEMPLATES.map((tpl) => (
              <button
                key={tpl.name}
                type="button"
                onClick={() => {
                  setName(tpl.name);
                  setDescription(tpl.description);
                  setTagsText(tpl.tags.join(", "));
                  setInstructions(tpl.instructions);
                }}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-line bg-fill/60 px-3 text-[13px] font-medium whitespace-nowrap text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Sparkles size={13} className="text-link" />
                {tpl.name}
              </button>
            ))}
          </div>
        </Section>
        <div className="grid gap-4 sm:grid-cols-2">
          <Section title={t("skills.name")}>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("skills.namePlaceholder")}
              aria-label={t("skills.name")}
              maxLength={80}
              className={inputClass}
              data-skill-name
            />
          </Section>
          <Section title={t("skills.tags")}>
            <input
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              placeholder={t("skills.tagsPlaceholder")}
              aria-label={t("skills.tags")}
              maxLength={200}
              className={inputClass}
            />
          </Section>
        </div>
        <Section title={t("skills.description")}>
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t("skills.descriptionPlaceholder")}
            aria-label={t("skills.description")}
            maxLength={300}
            className={inputClass}
          />
        </Section>
        <Section title={t("skills.instructions")}>
          <textarea
            rows={10}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder={t("skills.instructionsPlaceholder")}
            aria-label={t("skills.instructions")}
            maxLength={MAX_SKILL_INSTRUCTIONS_CHARS}
            className={`${areaClass} min-h-40 font-mono text-[14px] md:min-h-60`}
            data-skill-instructions
          />
        </Section>
        <ErrorText error={tooLong ? new Error(tooLong) : add.error} />
      </PaneBody>
      <PaneFoot>
        <span className="flex-1" />
        <Button type="submit" disabled={!name.trim() || !instructions.trim() || add.isPending} data-skill-save>
          {add.isPending && <LoaderCircle size={16} className="animate-spin" />}
          {t("common.save")}
        </Button>
      </PaneFoot>
    </form>
  );
}

function SkillEditor({
  skill: s,
  onChange,
  onRemoved,
}: {
  skill: SkillInfo;
  onChange: (res: SkillResponse) => void;
  onRemoved: () => void;
}) {
  const qc = useQueryClient();
  const path = `/skills/${s.id}`;
  const [name, setName] = useState(s.name);
  const [description, setDescription] = useState(s.description);
  const [tagsText, setTagsText] = useState(s.tags.join(", "));
  const [instructions, setInstructions] = useState(s.instructions);
  const [savedNotice, setSavedNotice] = useState(false);

  const update = useMutation({
    mutationFn: (body: UpdateSkillInput) => api<SkillResponse>(path, { method: "PATCH", body }),
    onSuccess: (res) => {
      onChange(res);
      setSavedNotice(true);
      window.setTimeout(() => setSavedNotice(false), 1800);
    },
  });
  const remove = useMutation({
    mutationFn: () => api(path, { method: "DELETE" }),
    onSuccess: () => {
      onRemoved();
      void qc.invalidateQueries({ queryKey: KEY });
    },
  });

  const dirty =
    name.trim() !== s.name ||
    description.trim() !== s.description ||
    tagsText.trim() !== s.tags.join(", ") ||
    instructions.trim() !== s.instructions;

  const save = () => {
    if (!dirty || !name.trim() || !instructions.trim()) return;
    update.mutate({
      name: name.trim(),
      description: description.trim(),
      tags: parseTags(tagsText),
      instructions: instructions.trim(),
    });
  };

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      data-skill-editor
    >
      <PaneBody>
        <div>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
            aria-label={t("skills.name")}
            className={titleClass}
          />
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t("skills.descriptionPlaceholder")}
              aria-label={t("skills.description")}
              maxLength={300}
              className={inputClass}
            />
            <input
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              placeholder={t("skills.tagsPlaceholder")}
              aria-label={t("skills.tags")}
              maxLength={200}
              className={inputClass}
            />
          </div>
        </div>
        <Section
          title={t("skills.instructions")}
          aside={
            s.bundleFiles?.length ? (
              <span
                className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-line bg-fill px-2.5 text-xs font-medium whitespace-nowrap text-dim tabular-nums"
                title={s.bundleFiles.map((f) => f.path).join("\n")}
                data-skill-bundle
              >
                <Package size={14} className="shrink-0 text-dim" />
                {t("skills.bundleMeta", { count: s.bundleFiles.length, size: formatBytes(s.bundleSize) })}
              </span>
            ) : undefined
          }
        >
          <textarea
            rows={12}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && save()}
            placeholder={t("skills.instructionsPlaceholder")}
            aria-label={t("skills.instructions")}
            maxLength={MAX_SKILL_INSTRUCTIONS_CHARS}
            className={`${areaClass} min-h-48 font-mono text-[14px] md:min-h-72`}
            data-skill-instructions
          />
        </Section>
        <ErrorText error={update.error ?? remove.error} />
      </PaneBody>
      <PaneFoot>
        <Button
          variant="danger"
          className="md:-ml-3"
          disabled={remove.isPending}
          onClick={async () => (await ask(t("skills.confirmRemove", { name: s.name }))) && remove.mutate()}
        >
          <Trash2 size={16} /> {t("skills.remove")}
        </Button>
        <span className="flex-1" />
        {savedNotice && !dirty && <span className="text-[14px] text-good">{t("skills.saved")}</span>}
        <span className="shrink-0" data-skill-enabled>
          <Switch label={t("skills.enabled")} checked={s.enabled} disabled={update.isPending} onChange={(enabled) => update.mutate({ enabled })} />
        </span>
        {dirty && (
          <Button type="submit" disabled={!name.trim() || !instructions.trim() || update.isPending}>
            {update.isPending && <LoaderCircle size={15} className="animate-spin" />}
            {t("common.save")}
          </Button>
        )}
      </PaneFoot>
    </form>
  );
}
