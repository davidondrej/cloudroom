import { COMPUTER } from "@cloudroom/domain/computer-name";
import { memo, useEffect, useMemo, useState } from "react";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Button } from "@cloudroom/shared-ui/button";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import { Input } from "@cloudroom/shared-ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { templateAgents } from "./lib/template-agents.js";
import type { AutomationResponse, AutomationsOverviewResponse, PermissionMode } from "./src/rpc-types.js";
import type { TemplateUsage } from "./src/usage.js";
import type { CloudAutomation } from "./cloud-view.js";
import { cronCadence, formatModelName, PERSONAL_PROJECT_ID } from "./lib/format-schedule.js";
import {
  BUNDLED_LOOP_TEMPLATES_CATALOG,
  TEMPLATE_PRIORITIES,
  templateNames,
  type LoopTemplate,
  type LoopTemplatesCatalog,
  type TemplateCategory,
  type TemplateCategoryItem,
} from "./templates.js";

export interface TemplateProject {
  id: string;
  name: string;
  path: string | null;
  github: string | null;
  /** Hidden from the sidebar. Its loops keep running, so they still get a chip, but no picker offers it. */
  hidden?: boolean;
}

export type LoopTarget = "cloud" | "local";

// failing: on, but its last run failed (a "Skipped: ..." Cloud run only waits, like the Overview's grey badge).
export type TemplateRepo = { name: string; enabled: boolean; failing: boolean; cron: string | null; hidden?: boolean };
// A repo with several copies shows its best one: on and working, then on but failing, then off.
export const repoRank = (repo: TemplateRepo | undefined) => !repo ? -1 : !repo.enabled ? 0 : repo.failing ? 1 : 2;
type Choice = { label: string; agent: Awaited<ReturnType<typeof templateAgents>>; permissionMode: PermissionMode };
type Choices = (template: LoopTemplate, projectId: string) => Choice;
export interface LoopTemplatesState {
  repair?: (loop: AutomationResponse | CloudAutomation) => { label: string; switchAgent: () => Promise<void> } | undefined;
  preview?: (batch: readonly LoopTemplate[], ids: string[], target: LoopTarget) => Promise<Choices>;
  loginVersion?: number;
  /** Visible projects, the ones a template can be added to. Null while they load. */
  projects: readonly TemplateProject[] | null;
  /** Hidden projects: only used to name the loops that still run in them. */
  hiddenProjects?: readonly TemplateProject[];
  /** Live catalog fetched from www.cloudroom.dev/loops/templates.json (falls back to bundled snapshot). */
  catalog?: LoopTemplatesCatalog;
  /** Creates one loop per project, Cloud or Local, with the schedule and priority of the template's other copies, else the template's (newCopySettings). Resolves once every create has settled. */
  onAdd: (
    template: LoopTemplate,
    projectIds: string[],
    target: LoopTarget,
    shown?: Choices,
  ) => Promise<void | false>;
  /** Creates several templates on one project in a single batch with one summary toast and refresh. */
  onAddMany?: (
    templates: readonly LoopTemplate[],
    projectId: string,
    target: LoopTarget,
    shown?: Choices,
  ) => Promise<void | false>;
  /** True on the Free plan: defaults templates to Local so scheduled runs don't burn the 10/month Cloud cap. */
  freePlan?: boolean;
  /** Each template's rough share of the weekly Claude or Codex limit, by template ID. Templates it can't price are missing. */
  usage?: TemplateUsage;
  /** Opens the app's Add project flow, the sidebar's New project. */
  onAddProject: () => void;
}

/** "~6%" or "<1%": a rough share of a weekly limit. */
export function shareLabel(percent: number | undefined): string | null {
  if (percent === undefined) return null;
  return percent < 1 ? "<1%" : `~${Math.round(percent)}%`;
}

type OverviewEntry = AutomationsOverviewResponse["automations"][number];

export const LOOP_PRIORITY_STYLE = {
  1: { ring: "border-[#ff7066] bg-[#ff7066]/15", text: "text-[#ff7066]" },
  2: { ring: "border-[#ff9a14] bg-[#ff9a14]/15", text: "text-[#ff9a14]" },
  3: { ring: "border-[#5297ff] bg-[#5297ff]/15", text: "text-[#5297ff]" },
  4: { ring: "border-muted-foreground", text: "text-muted-foreground" },
} as const;

export function LoopGroupDivider({
  label,
  title,
  count,
  hint,
  className,
}: {
  label: string;
  title?: string;
  count: number;
  hint?: string;
  className?: string;
}) {
  return (
    <div className="mb-2 mt-6 flex items-center gap-2.5 text-xs font-semibold">
      <span className={className}>{label}</span>
      {title ? <span className="text-foreground">{title}</span> : null}
      <span className="font-medium text-subtle-foreground">{count}</span>
      <span aria-hidden className="h-px flex-1 bg-border" />
      {hint ? (
        <span className="font-normal text-subtle-foreground">{hint}</span>
      ) : null}
    </div>
  );
}

// Where a repo lives: on GitHub, or only on this computer.
function RepoIcon({ github }: { github: string | null }) {
  return (
    <Icon
      name={github ? "GithubLogo" : "Laptop"}
      className="size-3.5 shrink-0 text-subtle-foreground"
      aria-hidden
    />
  );
}

// The GitHub owner, or the folder for a repo that's only on this computer.
function repoHome(project: TemplateProject): string {
  return (
    project.github?.split("/")[0] ??
    project.path?.replace(/^\/(?:Users|home)\/[^/]+/u, "~") ??
    ""
  );
}

/** Never let a slow preview for the previous repo or destination enable the current one. */
export function useTemplatePreview(
  { preview, loginVersion }: LoopTemplatesState, batch: readonly LoopTemplate[], ids: string[], target: LoopTarget,
): { choices?: Choices; error?: string } {
  const key = useMemo(() => ({ preview, loginVersion, batch, ids, target }), [preview, loginVersion, batch, ids, target]);
  const [result, setResult] = useState<{ key: typeof key; choices?: Choices; error?: string }>();
  useEffect(() => {
    if (!key.preview || !key.ids.length) return;
    let stale = false;
    key.preview(key.batch, key.ids, key.target).then(
      choices => { if (!stale) setResult({ key, choices }); },
      error => { if (!stale) setResult({ key, error: error instanceof Error ? error.message : String(error) }); },
    );
    return () => { stale = true; };
  }, [key]);
  if (!preview || !ids.length) return {};
  return result?.key === key ? result : { error: "Checking agents…" };
}

function TemplateRepoPicker({
  template,
  templates,
  addedRepos,
}: {
  template: LoopTemplate;
  templates: LoopTemplatesState;
  addedRepos: ReadonlyMap<string, TemplateRepo>;
}) {
  const { projects, freePlan, onAdd, onAddProject } = templates;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [pickedTarget, setPickedTarget] = useState<LoopTarget | null>(null);
  const target: LoopTarget = template.localOnly
    ? "local"
    : (pickedTarget ?? (freePlan ? "local" : "cloud"));
  const [pending, setPending] = useState(false);
  const batch = useMemo(() => [template], [template]);
  const ids = useMemo(() => open ? [...selected] : [], [open, selected]);
  const { choices, error } = useTemplatePreview(templates, batch, ids, target);
  const on = [...addedRepos.values()].some(repo => repo.enabled);
  const choosable = (projects ?? []).filter((p) => !addedRepos.has(p.id));
  const needle = query.trim().toLowerCase();
  const visible = (projects ?? []).filter(
    (p) => needle === "" || p.name.toLowerCase().includes(needle),
  );
  const toggle = (id: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  const submit = () => {
    setPending(true);
    const request = choices ? onAdd(template, ids, target, choices) : onAdd(template, ids, target);
    void request.then(saved => {
      if (saved === false) return;
      setSelected(new Set());
      setOpen(false);
    }).finally(() => setPending(false));
  };

  const trigger = (
    <PopoverTrigger asChild>
      <button
        type="button"
        aria-label={`Add ${template.name} to repos`}
        className={cn(
          "flex h-7.5 min-w-16 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg border px-1.5 text-xs font-medium transition-colors @[18rem]:min-w-19 pointer-coarse:min-h-10",
          on
            ? "border-primary bg-primary font-semibold text-primary-foreground hover:bg-primary/90"
            : "border-border bg-foreground/8 text-foreground hover:bg-foreground/14",
        )}
      >
        <Icon name={on ? "Check" : addedRepos.size ? "Pause" : "Plus"} className="size-3.5" aria-hidden />
        {on ? "On" : addedRepos.size ? "Off" : "Add"}
        <Icon name="ChevronDown" className="size-3 opacity-75" aria-hidden />
      </button>
    </PopoverTrigger>
  );

  // Personal is never a target, so with no other project offer Add project, not an empty search.
  if (projects?.length === 0)
    return (
      <Popover open={open} onOpenChange={setOpen}>
        {trigger}
        <PopoverContent align="end" className="w-72 border-foreground/10 p-3">
          <p className="text-sm leading-snug text-muted-foreground">
            Templates run on a project&apos;s repo. Add a project first, then
            add this template.
          </p>
          <Button
            type="button"
            size="sm"
            className="mt-3 h-7 gap-1 px-3 text-xs"
            onClick={() => {
              setOpen(false);
              onAddProject();
            }}
          >
            <Icon name="Plus" className="size-3.5" aria-hidden />
            Add project
          </Button>
        </PopoverContent>
      </Popover>
    );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      {trigger}
      <PopoverContent align="end" className="w-80 border-foreground/10 p-0">
        <div className="relative border-b border-foreground/10">
          <Icon
            name="Search"
            className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={`Search ${projects?.length ?? 0} repos`}
            aria-label="Search repos"
            className="h-9 rounded-none border-0 bg-transparent pl-8 text-sm focus-visible:ring-0"
          />
        </div>
        <div className="flex items-center px-2.5 pb-1 pt-2 text-2xs font-medium text-subtle-foreground">
          {projects === null ? "Loading repos…" : `${projects.length} repos`}
          {choosable.length > 0 ? (
            <button
              type="button"
              className="ml-auto cursor-pointer text-muted-foreground hover:text-foreground"
              onClick={() => setSelected(new Set(choosable.map((p) => p.id)))}
            >
              Select all
            </button>
          ) : null}
        </div>
        <div className="max-h-[min(28rem,calc(var(--radix-popover-content-available-height)-6rem))] overflow-y-auto px-1 pb-1.5">
          {visible.map((project) => {
            const active = addedRepos.has(project.id);
            const checked = active || selected.has(project.id);
            const choice = !active && checked && choices?.(template, project.id);
            return (
              <label
                key={project.id}
                className={cn(
                  "flex h-7 cursor-pointer items-center gap-2 rounded-md px-2",
                  active ? "cursor-default" : "hover:bg-state-hover",
                  checked && !active && "bg-foreground/6",
                )}
              >
                <Checkbox
                  className="size-3.5 rounded-[4px] border-foreground/25 data-[state=checked]:border-foreground data-[state=checked]:bg-foreground data-[state=checked]:text-background [&_[data-icon-root]]:size-2.75"
                  checked={checked}
                  disabled={active || pending}
                  onCheckedChange={(value) =>
                    toggle(project.id, value === true)
                  }
                />
                <RepoIcon github={project.github} />
                <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                  {project.name}
                </span>
                {active ? (
                  <span className={cn("shrink-0 pl-2 text-2xs", ["text-muted-foreground", "text-destructive-text", "text-success"][repoRank(addedRepos.get(project.id))])}>
                    {["Off · See Overview", "Failing · See Overview", "On"][repoRank(addedRepos.get(project.id))]}
                  </span>
                ) : (
                  <span className="max-w-[45%] shrink-0 truncate pl-2 text-left font-mono text-2xs text-subtle-foreground [direction:rtl]">
                    <bdi>{choice ? choice.label : repoHome(project)}</bdi>
                  </span>
                )}
              </label>
            );
          })}
          {projects !== null && visible.length === 0 ? (
            <p className="px-2 py-3 text-xs text-muted-foreground">
              No repos match.
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-2 border-t border-foreground/10 p-2">
          <div
            role="group"
            aria-label="Runs on"
            className="flex rounded-md bg-foreground/5 p-0.5"
          >
            {(["cloud", "local"] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={target === option}
                disabled={pending || (option === "cloud" && template.localOnly)}
                title={
                  option === "cloud"
                    ? template.localOnly
                      ? `Runs only on this ${COMPUTER}: Cloud threads can't see the project's threads`
                      : `Runs on Cloudroom's servers, even while this ${COMPUTER} is off`
                    : `Runs on this ${COMPUTER}, only while it is awake`
                }
                onClick={() => setPickedTarget(option)}
                className={cn(
                  "flex h-6 cursor-pointer items-center gap-1 rounded-[5px] px-2 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40",
                  target === option && "bg-foreground/10 text-foreground",
                )}
              >
                <Icon
                  name={option === "cloud" ? "Cloud" : "Laptop"}
                  className="size-3.5"
                  aria-hidden
                />
                {option === "cloud" ? "Cloud" : "Local"}
              </button>
            ))}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="ml-auto h-7 border-foreground/15 px-3 text-xs"
            disabled={!selected.size || pending || !!error}
            onClick={submit}
          >
            {pending
              ? target === "cloud"
                ? "Starting…"
                : "Adding…"
              : `Add to ${selected.size} repo${selected.size === 1 ? "" : "s"}`}
          </Button>
        </div>
        {choices && selected.size === 1 && <p className="px-3 pb-2 text-xs text-muted-foreground">
          First run starts now · {formatModelName(choices(template, ids[0]!).agent.model)}
        </p>}
        {error && <p role="status" className="px-3 pb-2 text-xs text-muted-foreground">{error}</p>}
        {freePlan && target === "cloud" && !template.localOnly ? (
          <p className="border-t border-foreground/10 px-3 py-2 text-2xs text-subtle-foreground">
            Cloud runs count toward your 10 free Cloud threads.
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

// Card badge: explicit website badge first, falling back to prompt detection for older entries.
export function templateAction(template: LoopTemplate): string | null {
  if (template.badge?.trim()) return template.badge.trim();
  if (template.prompt.includes("gh pr create")) return "Opens PR";
  if (template.prompt.includes("gh pr review")) return "Reviews PRs";
  return null;
}

const ART_COLORS = ["#5297ff", "#b38cff", "#2fd4a3", "#ff9a14", "#ff7066"];

const TemplateArt = memo(function TemplateArt({ name }: { name: string }) {
  const angle = ((name.charCodeAt(1) || 0) * 23 + name.length * 11) % 360;
  const phase = (angle * Math.PI) / 180;
  return (
    <svg
      aria-hidden
      viewBox="0 0 360 96"
      preserveAspectRatio="xMidYMid slice"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.05"
      className="size-full overflow-visible"
    >
      {Array.from({ length: 44 }, (_, i) => {
        const x = 210 + Math.sin(i / 16 + phase) * 60 + i * 1.35;
        return (
          <ellipse
            key={i}
            cx={x}
            cy={48 + Math.cos(i / 18 + phase) * 24}
            rx={58 + i * 1.8}
            ry={23 + i * 0.9}
            transform={`rotate(${angle + i * 1.75} ${x} 48)`}
          />
        );
      })}
    </svg>
  );
});

function TemplateCard({
  template,
  color,
  wide,
  category,
  repos,
  addedRepos,
  templates,
}: {
  template: LoopTemplate;
  color: string;
  wide: boolean;
  category: TemplateCategoryItem | undefined;
  repos: readonly { id: string; name: string; hidden: boolean; github: string | null }[];
  addedRepos: ReadonlyMap<string, TemplateRepo>;
  templates: LoopTemplatesState;
}) {
  const on = repos.length > 0;
  // Show a shared schedule for the running repos, or for paused copies when all are off.
  const [first, ...others] = [...addedRepos.values()].filter(repo => repo.enabled === on);
  const cron = first ? first.cron : template.cron;
  const mixed = others.some(repo => repo.cron !== cron);
  // The weekly estimate is calculated for the catalog schedule only.
  const usage = !mixed && cron === template.cron ? templates.usage?.[template.id] : undefined;
  const action = templateAction(template);
  const dot = (
    <span aria-hidden className="text-muted-foreground/40">
      ·
    </span>
  );
  return (
    <div
      className={cn(
        "@container flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-surface-raised",
        wide ? "@[44rem]:col-span-3" : "@[44rem]:col-span-2",
      )}
    >
      <div
        className="relative flex min-h-22.5 flex-col items-start justify-center gap-1 overflow-hidden border-b border-white/10 px-4.5 py-3 @[18rem]:min-h-31 @[18rem]:gap-2"
        style={{
          color,
          background:
            "linear-gradient(112deg, color-mix(in srgb, currentColor 28%, #101010), color-mix(in srgb, currentColor 7%, #101010))",
        }}
      >
        <div className="absolute inset-0 overflow-hidden [content-visibility:auto] [mask-image:linear-gradient(to_right,transparent_6%,black_66%)]">
          <TemplateArt name={template.name} />
        </div>
        <Icon
          name={template.icon}
          fallback="Repeat"
          aria-hidden
          className="relative size-10 text-white drop-shadow-md @[18rem]:size-12"
        />
        {category ? (
          <span className="relative text-xs font-medium text-white drop-shadow-md">
            {category.label}
          </span>
        ) : null}
      </div>
      <div className="min-h-37 flex-1 p-3.5 wrap-anywhere @[18rem]:min-h-23">
        <h3 className="text-lg leading-tight font-semibold tracking-tight text-foreground dark:text-white @[18rem]:text-xl">
          {template.name}
        </h3>
        <p className="mt-1 text-[0.875rem] leading-snug text-pretty text-muted-foreground">
          {template.description.split(/(?<=\.)\s/u)[0]}
        </p>
      </div>
      <div className="flex items-center justify-between gap-1.5 px-3.5 pb-3.5">
        <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground @[18rem]:text-[13px]">
          <span className="flex flex-wrap items-center gap-1">
            <Icon
              name="Repeat"
              className={cn(
                "size-3.5 shrink-0",
                on && "text-foreground dark:text-primary-text",
              )}
              aria-hidden
            />
            <span className="font-medium text-foreground">
              {mixed ? "Varies by repo" : cron ? cronCadence(cron) : "Custom schedule"}
            </span>
            {usage ? (
              <>
                {dot}
                <span
                  title={`A rough share of your weekly ${usage.limit} limit, from what this loop's runs usually use`}
                >
                  {shareLabel(usage.percent)}/wk
                </span>
              </>
            ) : null}
            {action ? (
              <>
                {dot}
                <span className="font-medium text-foreground dark:text-primary-text">
                  {action}
                </span>
              </>
            ) : null}
          </span>
          {on ? (
            <span className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-foreground dark:text-primary-text">
              {repos.slice(0, 3).map((repo) => (
                <span
                  key={repo.id}
                  className="inline-flex max-w-full items-center gap-1"
                >
                  <Icon
                    name={repo.github ? "GithubLogo" : "Laptop"}
                    className="size-3 shrink-0"
                    aria-hidden
                  />
                  <span className="truncate" title={repo.name}>
                    {repo.name}
                  </span>
                  {repo.hidden ? (
                    <span className="shrink-0 text-subtle-foreground">hidden</span>
                  ) : null}
                </span>
              ))}
              {repos.length > 3 ? (
                <span className="whitespace-nowrap">
                  +{repos.length - 3} more
                </span>
              ) : null}
            </span>
          ) : null}
        </div>
        <TemplateRepoPicker
          template={template}
          templates={templates}
          addedRepos={addedRepos}
        />
      </div>
    </div>
  );
}

export interface LoopMenuItem<T extends string> {
  id: T;
  label: string;
  icon: string;
  count: number;
  title?: string;
  separated?: boolean;
}

export function LoopSideMenu<T extends string>({
  label,
  heading,
  items,
  value,
  onChange,
}: {
  label: string;
  heading: string;
  items: readonly LoopMenuItem<T>[];
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <nav
      aria-label={label}
      className="sticky top-0 flex flex-col gap-0.5 @max-[32rem]/templates:static @max-[32rem]/templates:flex-row @max-[32rem]/templates:overflow-x-auto"
    >
      <div className="px-2.5 pb-1.5 text-2xs font-medium text-subtle-foreground @max-[32rem]/templates:hidden">
        {heading}
      </div>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          title={item.title}
          aria-pressed={value === item.id}
          onClick={() => onChange(item.id)}
          className={cn(
            "flex h-8 cursor-pointer items-center gap-2 rounded-md px-2.5 @max-[32rem]/templates:shrink-0 text-left text-sm text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground",
            value === item.id && "bg-state-hover text-foreground",
            item.separated && "mt-3",
          )}
        >
          <Icon
            name={item.icon}
            fallback="GridView"
            className={cn(
              "size-3.5 shrink-0",
              value === item.id && "text-primary",
            )}
            aria-hidden
          />
          <span className="min-w-0 truncate">{item.label}</span>
          <span className="ml-auto text-2xs text-subtle-foreground">
            {item.count}
          </span>
        </button>
      ))}
    </nav>
  );
}

/** Where each template runs: per loop name (a template's name or a prior one), each repo's best copy.
 * `projects` is every project this Mac knows, hidden ones too; null while they load. */
export function templateCopies(
  entries: readonly OverviewEntry[] | null,
  cloudRows: readonly Pick<CloudAutomation, "name" | "project_id" | "enabled" | "last_error" | "cron">[],
  projects: readonly TemplateProject[] | null,
  catalog: readonly Pick<LoopTemplate, "name" | "previousNames" | "localOnly">[],
): Map<string, Map<string, TemplateRepo>> {
  const byName = new Map<string, Map<string, TemplateRepo>>();
  const add = (name: string, projectId: string, repo: TemplateRepo) => {
    const repos = byName.get(name) ?? new Map<string, TemplateRepo>();
    if (repoRank(repo) > repoRank(repos.get(projectId))) repos.set(projectId, repo);
    byName.set(name, repos);
  };
  for (const { automation, project } of entries ?? []) {
    const enabled = "enabled" in automation && automation.enabled;
    const failing = "lastRunStatus" in automation && automation.lastRunStatus === "failed";
    const hidden = projects?.find((p) => p.id === project.id)?.hidden === true;
    const cron = "trigger" in automation && automation.trigger.triggerType === "schedule" ? automation.trigger.cron : null;
    add(automation.name, project.id, { name: project.name, enabled, failing, cron, ...(hidden ? { hidden: true } : {}) });
  }
  // Local-only templates' Cloud copies were retired on purpose (Thread cleanup), so they neither count nor block
  // the repo's Local copy.
  const localOnly = new Set(catalog.filter(t => t.localOnly).flatMap(templateNames));
  for (const automation of cloudRows) {
    if (localOnly.has(automation.name)) continue;
    if (projects === null) continue;
    const projectId = automation.project_id ?? "";
    const project = projects.find((p) => p.id === projectId);
    const failing = automation.last_error !== null && !automation.last_error.startsWith("Skipped: ");
    // A project this Mac doesn't have (deleted, or another Mac's) reads as in the Overview's Repos menu.
    const name = project?.name ?? (projectId === PERSONAL_PROJECT_ID ? "Personal" : "Other");
    add(automation.name, projectId, { name, enabled: automation.enabled, failing, cron: automation.cron, ...(project?.hidden ? { hidden: true } : {}) });
  }
  return byName;
}

export function LoopTemplatesView({
  entries,
  cloudRows,
  templates,
}: {
  entries: readonly OverviewEntry[] | null;
  cloudRows: readonly CloudAutomation[];
  templates: LoopTemplatesState;
}) {
  const catalog = templates.catalog ?? BUNDLED_LOOP_TEMPLATES_CATALOG;
  const [category, setCategory] = useState<TemplateCategory | "all">("all");
  const activeCategory =
    category === "all" ||
    catalog.categories.some((item) => item.id === category)
      ? category
      : "all";
  // Every project a loop can live in: the visible ones and the hidden ones, whose loops keep running.
  const known = useMemo(
    () =>
      templates.projects === null
        ? null
        : [...templates.projects, ...(templates.hiddenProjects ?? []).map((p) => ({ ...p, hidden: true }))],
    [templates.projects, templates.hiddenProjects],
  );
  // Where each template runs: Local and Cloud loops that kept its name (or a prior name), per project.
  const running = useMemo(
    () => templateCopies(entries, cloudRows, known, catalog.templates),
    [entries, cloudRows, known, catalog.templates],
  );
  const categoriesById = useMemo(
    () => new Map(catalog.categories.map((item) => [item.id, item])),
    [catalog.categories],
  );

  return (
    <div className="@container/templates">
      <div className="grid items-start gap-5 @[32rem]:grid-cols-[10rem_minmax(0,1fr)] @[32rem]:gap-7">
        <LoopSideMenu
          label="Template categories"
          heading="Categories"
          value={activeCategory}
          onChange={setCategory}
          items={[
            {
              id: "all" as const,
              label: "All",
              icon: "GridView",
              count: catalog.templates.length,
            },
            ...catalog.categories.map((item) => ({
              ...item,
              count: catalog.templates.filter((t) => t.category === item.id)
                .length,
            })),
          ]}
        />
        <div className="@container -mt-6 min-w-0">
          {TEMPLATE_PRIORITIES.map((priority) => {
            // Assign colors before filtering so a template keeps its artwork.
            const group = catalog.templates
              .filter((t) => t.priority === priority.level)
              .map((template, i) => ({
                template,
                color: ART_COLORS[i % ART_COLORS.length],
              }))
              .filter(
                ({ template }) =>
                  activeCategory === "all" ||
                  template.category === activeCategory,
              );
            // Start with pairs so a three-column grid never ends in a lone card.
            const wideCount = group.length % 3 === 1 ? 4 : group.length % 3;
            if (group.length === 0) return null;
            return (
              <section key={priority.level} aria-label={priority.label}>
                <LoopGroupDivider
                  label={`P${priority.level}`}
                  title={priority.label}
                  count={group.length}
                  hint={priority.hint}
                  className={LOOP_PRIORITY_STYLE[priority.level].text}
                />
                <div className="grid grid-cols-1 gap-3 @[29rem]:grid-cols-2 @[44rem]:grid-cols-6">
                  {group.map(({ template, color }, index) => {
                    const active = new Map<string, TemplateRepo>();
                    for (const name of templateNames(template)) {
                      for (const [id, project] of running.get(name) ?? []) {
                        if (repoRank(project) > repoRank(active.get(id))) active.set(id, project);
                      }
                    }
                    return (
                      <TemplateCard
                        key={template.id}
                        wide={index < wideCount}
                        color={color}
                        template={template}
                        category={categoriesById.get(template.category)}
                        repos={[...active].filter(([, p]) => p.enabled).map(([id, { name, hidden }]) => ({
                          id,
                          name,
                          hidden: hidden === true,
                          github: known?.find((p) => p.id === id)?.github ?? null,
                        }))}
                        addedRepos={active}
                        templates={templates}
                      />
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
