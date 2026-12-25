import { COMPUTER } from "@cloudroom/domain/computer-name";
import { useMemo, useState, type ReactNode } from "react";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { AutomationAgentSummary } from "./src/rpc-types.js";
import type { TemplateUsage } from "./src/usage.js";
import { cronCadence } from "./lib/format-schedule.js";
import {
  BUNDLED_LOOP_TEMPLATES_CATALOG,
  type LoopTemplate,
  type LoopTemplatesCatalog,
} from "./templates.js";
import {
  LOOP_PRIORITY_STYLE,
  LoopGroupDivider,
  shareLabel,
  templateAction,
  useTemplatePreview,
  type LoopTarget,
  type LoopTemplatesState,
  type TemplateProject,
} from "./templates-view.js";

const DORMANT_DOTS = 8;

function pickTemplates(
  catalog: LoopTemplatesCatalog,
  ids: readonly string[],
): LoopTemplate[] {
  return ids.flatMap((id) => {
    const match = catalog.templates.find((template) => template.id === id);
    return match ? [match] : [];
  });
}

function StarterCard({
  template,
  target,
  usage,
  highlight = false,
  badge,
  pending,
  disabled,
  renderAgent,
  onTurnOn,
}: {
  template: LoopTemplate;
  target: LoopTarget;
  usage: TemplateUsage[string] | undefined;
  highlight?: boolean;
  badge?: { label: string; tone: "lime" | "blue" } | null;
  pending: boolean;
  disabled: boolean;
  renderAgent: (agent: AutomationAgentSummary) => ReactNode;
  onTurnOn: () => void;
}) {
  const cardTarget: LoopTarget = template.localOnly ? "local" : target;
  const share = shareLabel(usage?.percent);
  return (
    <div
      data-empty-loop-card={template.id}
      className={cn(
        "relative flex min-w-0 flex-col rounded-xl border bg-surface-raised px-4 pt-3.5 pb-3 transition-colors",
        highlight
          ? "border-foreground/25 hover:border-foreground/40"
          : "border-foreground/10 hover:border-foreground/20",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[14.5px] font-semibold leading-snug tracking-[-0.005em] text-foreground">
            {template.name}
          </h3>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className="inline-flex min-w-0 items-center rounded-full border border-foreground/10 bg-foreground/[0.06] py-0.5 pr-2.5 pl-2 text-[11.5px] font-medium text-foreground/85">
              {renderAgent({
                providerId: template.providerId,
                model: template.model,
                reasoningLevel: template.reasoningLevel,
              })}
            </span>
            {badge ? (
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium",
                  badge.tone === "lime"
                    ? "border-foreground/15 bg-primary/10 text-primary-text"
                    : "border-[#5297ff]/35 bg-[#5297ff]/12 text-[#5297ff]",
                )}
              >
                {badge.label}
              </span>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          aria-label={`Turn on ${template.name}`}
          disabled={disabled}
          onClick={onTurnOn}
          className={cn(
            "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-50",
            highlight
              ? "border-transparent bg-primary font-semibold text-primary-foreground hover:bg-primary/90"
              : "border-foreground/14 bg-foreground/[0.05] font-medium text-foreground hover:border-foreground/25 hover:bg-foreground/10",
          )}
        >
          <Icon name="Play" className="size-3" aria-hidden />
          {pending ? "Starting…" : "Turn on"}
        </button>
      </div>
      <p className="mt-2.5 line-clamp-2 text-[12.5px] leading-relaxed text-muted-foreground">
        {template.description}
      </p>
      <div className="flex-1" />
      <div className="mt-3 flex items-center gap-2 border-t border-foreground/[0.06] pt-2.5 text-[11.5px] text-subtle-foreground">
        <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
          <Icon
            name={cardTarget === "cloud" ? "Cloud" : "Laptop"}
            className="size-3.5"
            aria-hidden
          />
          {cardTarget === "cloud" ? "Cloud" : "Local"}
        </span>
        <span className="truncate">{cronCadence(template.cron)}</span>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <span aria-hidden className="flex items-center gap-1">
            {Array.from({ length: DORMANT_DOTS }, (_, index) => (
              <span
                key={index}
                className="size-1.5 rounded-full bg-foreground/12"
              />
            ))}
          </span>
          {share && usage ? (
            <span
              className="font-mono tabular-nums text-muted-foreground"
              title={`A rough share of your weekly ${usage.limit} limit, from what this loop's runs usually use`}
            >
              {share}/wk
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function RepoTargetBar({
  projects,
  selected,
  target,
  disabled,
  onSelectProject,
  onSelectTarget,
}: {
  projects: readonly TemplateProject[];
  selected: TemplateProject;
  target: LoopTarget;
  disabled: boolean;
  onSelectProject: (id: string) => void;
  onSelectTarget: (target: LoopTarget) => void;
}) {
  return (
    <div className="flex h-9 items-center overflow-hidden rounded-lg border border-foreground/12 bg-surface-raised">
      {projects.length > 1 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              aria-label={`Project: ${selected.name}`}
              className="flex h-full cursor-pointer items-center gap-1.5 border-r border-foreground/10 px-3 text-[12.5px] font-medium text-foreground transition-colors hover:bg-foreground/[0.04] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Icon
                name={selected.github ? "GithubLogo" : "Laptop"}
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <span className="max-w-40 truncate">{selected.name}</span>
              <Icon
                name="ChevronDown"
                className="size-3 shrink-0 text-muted-foreground"
                aria-hidden
              />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56">
            {projects.map((project) => (
              <DropdownMenuItem
                key={project.id}
                className="gap-2"
                onSelect={() => onSelectProject(project.id)}
              >
                <Icon
                  name={project.github ? "GithubLogo" : "Laptop"}
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                {project.id === selected.id ? (
                  <Icon
                    name="Check"
                    className="ml-auto size-3.5 shrink-0"
                    aria-hidden
                  />
                ) : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <span className="flex h-full items-center gap-1.5 border-r border-foreground/10 px-3 text-[12.5px] font-medium text-foreground">
          <Icon
            name={selected.github ? "GithubLogo" : "Laptop"}
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <span className="max-w-40 truncate">{selected.name}</span>
        </span>
      )}
      <div
        role="group"
        aria-label="Runs on"
        className="flex items-center p-0.5"
      >
        {(["cloud", "local"] as const).map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={target === option}
            disabled={disabled}
            title={
              option === "cloud"
                ? `Runs on Cloudroom's servers, even while this ${COMPUTER} is off`
                : `Runs on this ${COMPUTER}, only while it is awake`
            }
            onClick={() => onSelectTarget(option)}
            className={cn(
              "flex h-7 cursor-pointer items-center gap-1.5 rounded-[6px] px-2.5 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
              target === option
                ? "bg-foreground/10 text-foreground"
                : "text-muted-foreground hover:text-foreground",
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
    </div>
  );
}

export function EmptyLoopsOverview({
  orbit,
  templates,
  renderAgent,
  onOpenTemplates,
  onOpenScans,
}: {
  orbit: ReactNode;
  templates: LoopTemplatesState;
  renderAgent: (agent: AutomationAgentSummary) => ReactNode;
  onOpenTemplates: () => void;
  onOpenScans: () => void;
}) {
  const projects = templates.projects;
  const [pickedProjectId, setPickedProjectId] = useState<string | null>(null);
  const [pickedTarget, setPickedTarget] = useState<LoopTarget | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const defaultProject =
    projects?.find((project) => project.github !== null) ??
    projects?.[0] ??
    null;
  const selectedProject =
    (pickedProjectId
      ? projects?.find((project) => project.id === pickedProjectId)
      : null) ?? defaultProject;
  const target: LoopTarget =
    pickedTarget ?? (templates.freePlan ? "local" : "cloud");

  const catalog = templates.catalog ?? BUNDLED_LOOP_TEMPLATES_CATALOG;
  const { featured, starter, essential, visible } = useMemo(() => {
    const featured = pickTemplates(catalog, catalog.collections.featured);
    const starter = pickTemplates(catalog, catalog.collections.starter);
    const essential = pickTemplates(catalog, catalog.collections.essential);
    return { featured, starter, essential, visible: [...new Set([...featured, ...starter, ...essential])] };
  }, [catalog]);
  const projectId = selectedProject?.id;
  const ids = useMemo(() => projectId ? [projectId] : [], [projectId]);
  const { choices, error } = useTemplatePreview(templates, visible, ids, target);
  const card = (template: LoopTemplate) => {
    const agent = choices && projectId ? choices(template, projectId).agent : template;
    const usage = agent.providerId === template.providerId ? templates.usage?.[template.id] : undefined;
    return { template: { ...template, ...agent }, usage, target, disabled: busyKey !== null || !!error || projects === null };
  };
  const busy = busyKey !== null;

  const enableOne = (template: LoopTemplate) => {
    if (busy) return;
    if (!selectedProject) {
      templates.onAddProject();
      return;
    }
    setBusyKey(template.id);
    const effectiveTarget: LoopTarget = template.localOnly ? "local" : target;
    void templates
      .onAdd(template, [selectedProject.id], effectiveTarget, choices)
      .finally(() => setBusyKey(null));
  };

  const enableStarter = () => {
    if (busy) return;
    if (!selectedProject) {
      templates.onAddProject();
      return;
    }
    setBusyKey("starter");
    const run = templates.onAddMany
      ? templates.onAddMany(starter, selectedProject.id, target, choices)
      : Promise.all(
          starter.map((template) =>
            templates.onAdd(
              template,
              [selectedProject.id],
              template.localOnly ? "local" : target,
            ),
          ),
        );
    void run.finally(() => setBusyKey(null));
  };

  return (
    <div data-loops-empty-overview="" className="@container pb-6">
      <section
        aria-label="Get started with loops"
        className="relative flex items-center gap-7 overflow-hidden rounded-[14px] border border-foreground/10 bg-linear-to-b from-foreground/[0.035] to-foreground/[0.012] px-6 py-5 @max-lg:flex-col @max-lg:items-stretch"
      >
        {orbit}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[11px] font-semibold tracking-[0.08em] text-primary-text">
            <span className="size-1.5 rounded-full bg-primary shadow-[0_0_10px_var(--primary)]" />
            READY TO LAUNCH
          </div>
          <h2 className="mt-2 text-[24px] font-semibold leading-tight tracking-[-0.03em] text-foreground">
            Put agents to work while you sleep
          </h2>
          <p className="mt-1.5 text-[13px] leading-snug text-muted-foreground">
            Turn on any loop card below in one click. Every ring lights up as
            your agents run on schedule.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            {projects === null ? (
              <button
                type="button"
                disabled
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-[13px] font-semibold text-primary-foreground opacity-60"
              >
                Loading repos…
              </button>
            ) : selectedProject && starter.length > 0 ? (
              <button
                type="button"
                disabled={busy || !!error}
                onClick={enableStarter}
                className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3.5 text-[13px] font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busyKey === "starter"
                  ? `Starting ${starter.length} loops…`
                  : `Enable ${starter.length} starter loops`}
                <Icon name="ArrowRight" className="size-3.5" aria-hidden />
              </button>
            ) : !selectedProject ? (
              <button
                type="button"
                onClick={templates.onAddProject}
                className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3.5 text-[13px] font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
              >
                Add a project
                <Icon name="ArrowRight" className="size-3.5" aria-hidden />
              </button>
            ) : null}
            {projects && selectedProject ? (
              <RepoTargetBar
                projects={projects}
                selected={selectedProject}
                target={target}
                disabled={busy}
                onSelectProject={setPickedProjectId}
                onSelectTarget={setPickedTarget}
              />
            ) : null}
            <button
              type="button"
              onClick={onOpenScans}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-[12.5px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <Icon name="FileText" className="size-3.5" aria-hidden />
              Scan my chats
            </button>
          </div>
          {error && <p role="status" className="mt-2 text-xs text-muted-foreground">{error}</p>}
          {templates.freePlan && target === "cloud" && selectedProject ? (
            <p className="mt-2.5 text-[11.5px] text-subtle-foreground">
              Cloud runs count toward your 10 free Cloud threads.
            </p>
          ) : null}
        </div>
      </section>

      {featured.length > 0 ? (
        <section aria-label="Featured loops">
          <LoopGroupDivider
            label="FEATURED"
            title="Best loops to start with"
            count={featured.length}
            hint="ready in 1 click"
            className="text-primary-text"
          />
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
            {featured.map((template, index) => (
              <StarterCard
                key={template.id}
                {...card(template)}
                highlight={index === 0}
                badge={
                  index === 0
                    ? { label: "Popular", tone: "lime" }
                    : template.localOnly
                      ? { label: "Local only", tone: "blue" }
                      : null
                }
                pending={busyKey === template.id}
                renderAgent={renderAgent}
                onTurnOn={() => enableOne(template)}
              />
            ))}
          </div>
        </section>
      ) : null}

      {essential.length > 0 ? (
        <section aria-label="Essential loops">
          <LoopGroupDivider
            label="ESSENTIAL"
            title={
              selectedProject
                ? `For ${selectedProject.name}`
                : "For any repo"
            }
            count={essential.length}
            hint="1-click · quiet when clean"
            className={LOOP_PRIORITY_STYLE[1].text}
          />
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
            {essential.map((template) => {
              const action = templateAction(template);
              return (
                <StarterCard
                  key={template.id}
                  {...card(template)}
                  badge={action ? { label: action, tone: "lime" } : null}
                  pending={busyKey === template.id}
                  renderAgent={renderAgent}
                  onTurnOn={() => enableOne(template)}
                />
              );
            })}
          </div>
        </section>
      ) : null}

      <div className="mt-5 flex flex-wrap items-center justify-between gap-2 text-[12px] text-subtle-foreground">
        <button
          type="button"
          onClick={onOpenTemplates}
          className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          Browse all {catalog.templates.length} templates
          <Icon name="ArrowRight" className="size-3.5" aria-hidden />
        </button>
        <span>
          Cards turn into live loops right here as soon as you enable them.
        </span>
      </div>
    </div>
  );
}
