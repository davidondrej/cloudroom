import { COMPUTER } from "@cloudroom/domain/computer-name";
import { useId, useMemo, useState } from "react";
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
import type { AutomationsOverviewResponse } from "./src/rpc-types.js";
import type { TemplateUsage } from "./src/usage.js";
import type { CloudAutomation } from "./cloud-view.js";
import { cronCadence } from "./lib/format-schedule.js";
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
}

export type LoopTarget = "cloud" | "local";

export interface LoopTemplatesState {
  projects: readonly TemplateProject[] | null;
  /** Live catalog fetched from www.cloudroom.dev/loops/templates.json (falls back to bundled snapshot). */
  catalog?: LoopTemplatesCatalog;
  /** Creates one loop per project, Cloud or Local, at the template's priority. Resolves once every create has settled. */
  onAdd: (
    template: LoopTemplate,
    projectIds: string[],
    target: LoopTarget,
  ) => Promise<void>;
  /** Creates several templates on one project in a single batch with one summary toast and refresh. */
  onAddMany?: (
    templates: readonly LoopTemplate[],
    projectId: string,
    target: LoopTarget,
  ) => Promise<void>;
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

function TemplateRepoPicker({
  template,
  projects,
  activeIds,
  freePlan,
  onAdd,
  onAddProject,
}: {
  template: LoopTemplate;
  projects: readonly TemplateProject[] | null;
  activeIds: ReadonlySet<string>;
  freePlan?: boolean;
  onAdd: LoopTemplatesState["onAdd"];
  onAddProject: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [pickedTarget, setPickedTarget] = useState<LoopTarget | null>(null);
  const target: LoopTarget = template.localOnly
    ? "local"
    : (pickedTarget ?? (freePlan ? "local" : "cloud"));
  const [pending, setPending] = useState(false);
  const on = activeIds.size > 0;
  const choosable = (projects ?? []).filter((p) => !activeIds.has(p.id));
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
    void onAdd(template, [...selected], target).finally(() => {
      setPending(false);
      setSelected(new Set());
      setOpen(false);
    });
  };

  const trigger = (
    <PopoverTrigger asChild>
      <button
        type="button"
        aria-label={`Add ${template.name} to repos`}
        className={cn(
          "flex h-9 min-w-21 cursor-pointer items-center justify-center gap-1.5 border-t border-l px-3 text-sm font-medium transition-colors",
          on
            ? "border-primary bg-primary font-semibold text-primary-foreground hover:bg-primary/90"
            : "border-border bg-foreground/8 text-foreground hover:bg-foreground/14",
        )}
      >
        <Icon name={on ? "Check" : "Plus"} className="size-3.5" aria-hidden />
        {on ? "On" : "Add"}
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
            const active = activeIds.has(project.id);
            const checked = active || selected.has(project.id);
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
                  <span className="shrink-0 pl-2 text-2xs text-success">
                    running
                  </span>
                ) : (
                  <span className="max-w-[45%] shrink-0 truncate pl-2 text-left font-mono text-2xs text-subtle-foreground [direction:rtl]">
                    <bdi>{repoHome(project)}</bdi>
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
            disabled={selected.size === 0 || pending}
            onClick={submit}
          >
            {pending
              ? target === "cloud"
                ? "Starting…"
                : "Adding…"
              : `Add to ${selected.size} repo${selected.size === 1 ? "" : "s"}`}
          </Button>
        </div>
        {freePlan && target === "cloud" && !template.localOnly ? (
          <p className="border-t border-foreground/10 px-3 py-2 text-2xs text-subtle-foreground">
            Cloud runs count toward your 10 free Cloud threads/month.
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

// The infinity on every template card: two round loops joined by two straight strands that cross at (0, 0).
const LOOP_MARK = (() => {
  const radius = 27;
  const reach = 39; // from the crossing to each loop's centre
  const strand = Math.sqrt(reach ** 2 - radius ** 2);
  const x = strand ** 2 / reach; // where a strand meets a loop
  const y = (strand * radius) / reach;
  const loop = `A${radius} ${radius} 0 1`;
  return {
    // Drawn a hair long, so no seam shows where it meets the other strand's loops.
    under: `M${-x * 1.012} ${y * 1.012} L${x * 1.012} ${-y * 1.012}`,
    over: `M${x} ${-y} ${loop} 1 ${x} ${y} L${-x} ${-y} ${loop} 0 ${-x} ${y}`,
    crossing: `M${x * 0.72} ${y * 0.72} L${-x * 0.72} ${-y * 0.72}`,
  };
})();
const mix = (percent: number, other: string) =>
  `color-mix(in oklab, var(--primary) ${percent}%, ${other})`;
// Reflections down the tube, top to bottom: black chrome, and the accent color for a template that is on.
const CHROME = {
  off: {
    rim: "#8a8f96",
    stops: [
      [0, "#f4f6f8"],
      [0.1, "#6c7178"],
      [0.24, "#1a1b1e"],
      [0.5, "#000"],
      [0.56, "#3c4046"],
      [0.74, "#0e0f11"],
      [0.9, "#8d939a"],
      [1, "#fff"],
    ],
  },
  on: {
    rim: mix(80, "white"),
    stops: [
      [0, mix(35, "white")],
      [0.3, "var(--primary)"],
      [0.5, mix(22, "black")],
      [0.56, mix(72, "black")],
      [0.8, mix(70, "white")],
      [1, "#fff"],
    ],
  },
} as const;

/** A chrome infinity, tilted 30°, in the card's top right corner. Decoration: the card's text says the rest. */
function LoopMark({ on }: { on: boolean }) {
  const id = useId();
  const { rim, stops } = on ? CHROME.on : CHROME.off;
  // Two bands of the same reflections, the inner one flipped, read as a round tube.
  const reflections = (key: string, from: number, to: number) => (
    <linearGradient
      id={`${id}${key}`}
      gradientUnits="userSpaceOnUse"
      gradientTransform="rotate(30)"
      x1="0"
      y1={from}
      x2="0"
      y2={to}
      spreadMethod="reflect"
    >
      {stops.map(([offset, color]) => (
        <stop key={offset} offset={offset} style={{ stopColor: color }} />
      ))}
    </linearGradient>
  );
  const tube = (d: string) => (
    <>
      <path d={d} style={{ stroke: rim }} strokeWidth="18.4" />
      <path d={d} stroke={`url(#${id}a)`} strokeWidth="17" />
      <path d={d} stroke={`url(#${id}b)`} strokeWidth="9.5" />
    </>
  );
  return (
    <svg
      aria-hidden
      viewBox="0 0 150 122"
      fill="none"
      className="pointer-events-none absolute top-0 right-0 hidden h-[8.47rem] w-[10.42rem] overflow-visible @[19rem]:block"
    >
      <defs>
        {reflections("a", -21.5, 26.8)}
        {reflections("b", 26.8, -12.5)}
        <filter id={`${id}s`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="2.9" />
        </filter>
        <filter id={`${id}d`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="4.5" />
        </filter>
      </defs>
      <g transform="translate(71.2 64.7) rotate(-30)">
        <path
          d={`${LOOP_MARK.under} ${LOOP_MARK.over}`}
          stroke="#000"
          strokeWidth="17"
          opacity="0.6"
          filter={`url(#${id}d)`}
          transform="rotate(30) translate(2.7 4.5) rotate(-30)"
        />
        {tube(LOOP_MARK.under)}
        <path
          d={LOOP_MARK.crossing}
          stroke="#000"
          strokeWidth="21"
          opacity="0.75"
          filter={`url(#${id}s)`}
        />
        {tube(LOOP_MARK.over)}
      </g>
    </svg>
  );
}

function TemplateCard({
  template,
  category,
  repos,
  activeIds,
  projects,
  usage,
  freePlan,
  onAdd,
  onAddProject,
}: {
  template: LoopTemplate;
  category: TemplateCategoryItem | undefined;
  repos: readonly { name: string; github: string | null }[];
  activeIds: ReadonlySet<string>;
  projects: readonly TemplateProject[] | null;
  usage: TemplateUsage[string] | undefined;
  freePlan?: boolean;
  onAdd: LoopTemplatesState["onAdd"];
  onAddProject: () => void;
}) {
  const on = repos.length > 0;
  const action = templateAction(template);
  const dot = (
    <span aria-hidden className="text-muted-foreground/40">
      ·
    </span>
  );
  return (
    // The text keeps clear of the infinity, so nothing ever covers it.
    <div
      className={cn(
        "@container relative flex min-h-[10.3rem] min-w-0 flex-col overflow-hidden border bg-surface-raised",
        on
          ? "border-primary bg-linear-[105deg] from-transparent from-35% to-primary/25"
          : "border-border",
      )}
    >
      <LoopMark on={on} />
      <div className="relative pt-4 pl-4.5 @[19rem]:pr-[10.5rem]">
        {category ? (
          <span
            className="mb-2 inline-flex h-5 items-center px-1.5 text-xs font-medium"
            style={{
              color: category.color,
              background: `color-mix(in oklab, ${category.color} 14%, transparent)`,
            }}
          >
            {category.label}
          </span>
        ) : null}
        <h3 className="text-xl leading-snug font-semibold text-foreground dark:text-white">
          {template.name}
        </h3>
        {/* One sentence only: the card stays short and easy to scan. */}
        <p className="mt-1 text-[0.95rem] leading-snug text-muted-foreground">
          {template.description.split(/(?<=\.)\s/u)[0]}
        </p>
      </div>
      <div className="relative mt-auto flex flex-col gap-1.5 pt-2.5 pr-24 pb-3.5 pl-4.5 text-sm text-muted-foreground @[19rem]:pr-[10.5rem]">
        {/* The schedule and what it costs share a line: the schedule drives the usage. */}
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <Icon
            name="Repeat"
            className={cn("size-3.5 shrink-0", on && "text-primary-text")}
            aria-hidden
          />
          <span
            className={cn(
              "font-medium",
              on ? "text-primary-text" : "text-foreground dark:text-white",
            )}
          >
            {cronCadence(template.cron)}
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
              <span className="font-medium text-primary-text">{action}</span>
            </>
          ) : null}
        </span>
        {on ? (
          <span className="flex flex-wrap gap-1">
            {repos.slice(0, 3).map((repo) => (
              <span
                key={repo.name}
                className="inline-flex h-5 items-center gap-1 border border-primary/50 bg-primary/10 px-1.5 text-xs text-primary-text"
              >
                <Icon
                  name={repo.github ? "GithubLogo" : "Laptop"}
                  className="size-3 shrink-0"
                  aria-hidden
                />
                {repo.name}
              </span>
            ))}
            {repos.length > 3 ? (
              <span className="inline-flex h-5 items-center bg-foreground/7 px-1.5 text-xs text-subtle-foreground">
                +{repos.length - 3} more
              </span>
            ) : null}
          </span>
        ) : null}
      </div>
      <div className="absolute right-0 bottom-0">
        <TemplateRepoPicker
          template={template}
          projects={projects}
          activeIds={activeIds}
          freePlan={freePlan}
          onAdd={onAdd}
          onAddProject={onAddProject}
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
    <nav aria-label={label} className="sticky top-0 flex flex-col gap-0.5">
      <div className="px-2.5 pb-1.5 text-2xs font-medium text-subtle-foreground">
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
            "flex h-8 cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-sm text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground",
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
    category === "all" || catalog.categories.some((item) => item.id === category)
      ? category
      : "all";
  // Where each template runs: Local and Cloud loops that kept its name (or a prior name), per project.
  const running = useMemo(() => {
    const byName = new Map<string, Map<string, string>>();
    const add = (name: string, projectId: string, projectName: string) => {
      const projects = byName.get(name) ?? new Map<string, string>();
      projects.set(projectId, projectName);
      byName.set(name, projects);
    };
    for (const { automation, project } of entries ?? [])
      add(automation.name, project.id, project.name);
    for (const automation of cloudRows) {
      const project = templates.projects?.find(
        (p) => p.id === automation.project_id,
      );
      if (project) add(automation.name, project.id, project.name);
    }
    return byName;
  }, [entries, cloudRows, templates.projects]);
  const categoriesById = useMemo(
    () => new Map(catalog.categories.map((item) => [item.id, item])),
    [catalog.categories],
  );
  const shown = catalog.templates.filter(
    (t) => activeCategory === "all" || t.category === activeCategory,
  );

  return (
    <div className="grid grid-cols-[10rem_minmax(0,1fr)] items-start gap-7">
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
            count: catalog.templates.filter((t) => t.category === item.id).length,
          })),
        ]}
      />
      <div className="@container -mt-6 min-w-0">
        {TEMPLATE_PRIORITIES.map((priority) => {
          const group = shown.filter((t) => t.priority === priority.level);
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
              <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
                {group.map((template) => {
                  const active = new Map<string, string>();
                  for (const name of templateNames(template)) {
                    for (const [id, projectName] of running.get(name) ?? []) {
                      active.set(id, projectName);
                    }
                  }
                  return (
                    <TemplateCard
                      key={template.id}
                      template={template}
                      category={categoriesById.get(template.category)}
                      repos={[...active].map(([id, name]) => ({
                        name,
                        github:
                          templates.projects?.find((p) => p.id === id)
                            ?.github ?? null,
                      }))}
                      activeIds={new Set(active.keys())}
                      projects={templates.projects}
                      usage={templates.usage?.[template.id]}
                      freePlan={templates.freePlan}
                      onAdd={templates.onAdd}
                      onAddProject={templates.onAddProject}
                    />
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
