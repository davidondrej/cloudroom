import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type {
  SkillProvider,
  SkillSummary,
  TeamSkill,
} from "@cloudroom/server-contract";
import {
  ResourceInfiniteScrollSentinel,
  useResourceInfiniteItems,
  useResourceViewportPageSize,
} from "@cloudroom/shared-ui/resource-pagination";
import {
  ResourceCollectionPage,
  ResourceCollectionViewport,
  ResourceListPanel,
  ResourceFilterMenu,
  ResourceListState,
  ResourceOverflowMenu,
  ResourceRow,
  ResourceRowDetailChevron,
  ResourceSortMenu,
  ResourceToolbar,
  ResourceDetailIncludesSection,
  type ResourceOverflowMenuItem,
} from "@cloudroom/shared-ui/resource-list";
import { RoomLogo } from "@/components/ui/cloudroom-logo";
import { Print, PrintDialog } from "@/components/plugin/PluginPrint";
import { CreateWithTemplatesButton } from "@/components/create-via-prompt-examples";
import { ProvenancePill } from "@/components/tools/ProvenancePill";
import { SkillDetailView } from "@/components/tools/SkillDetailView";
import { teamSkillBadge } from "@/components/tools/TeamSkills";
import { TOOLS_PAGE_BAND_CLASSES } from "@/components/tools/tools-navigation";
import {
  groupSkillCopies,
  skillScopeLabel,
  type SkillGroup,
} from "@/components/tools/skill-taxonomy";
import type { ProviderInfo } from "@cloudroom/domain";
import { ProviderIconMark } from "@/components/settings/ProviderIconMark";
import { getProviderIconInfo } from "@/lib/display/provider-icons";
import type { MarkdownLinkRouting } from "@/components/ui/markdown-link-routing";

type ResourceProviderFilter = "room" | SkillProvider;
export type ProviderRoster = ReadonlyMap<string, ProviderInfo>;
type ResourceSkillSourceFilter = "included" | "room-official" | "user";
type ResourceSortDirection = "asc" | "desc";

const RESOURCE_SKILL_SOURCE_FILTERS: readonly ResourceSkillSourceFilter[] = [
  "included",
  "room-official",
  "user",
];

const SOURCE_FILTER_OPTIONS = RESOURCE_SKILL_SOURCE_FILTERS.map((source) => ({
  id: source,
  label: skillSourceFilterLabel(source),
}));

function providerLabel(
  provider: SkillProvider | null,
  providerRoster: ProviderRoster,
): string {
  if (provider === null) return "Cloudroom";
  return providerRoster.get(provider)?.displayName ?? provider;
}

function skillProviderFilterId(skill: SkillSummary): ResourceProviderFilter {
  return skill.provider ?? "room";
}

function providerFilterLabel(
  provider: ResourceProviderFilter,
  providerRoster: ProviderRoster,
): string {
  return provider === "room"
    ? "Cloudroom"
    : providerLabel(provider, providerRoster);
}

function skillSourceFilterId(skill: SkillSummary): ResourceSkillSourceFilter {
  if (skill.scope === "room-builtin") return "room-official";
  if (skill.scope === "plugin") return "included";
  return "user";
}

function skillSourceFilterLabel(source: ResourceSkillSourceFilter): string {
  switch (source) {
    case "room-official":
      return "Cloudroom Official";
    case "included":
      return "Included in plugin";
    case "user":
      return "User";
  }
}

function isResourceSkillSourceFilter(
  value: string,
): value is ResourceSkillSourceFilter {
  return value === "included" || value === "room-official" || value === "user";
}

function isResourceProviderFilter(
  value: string,
): value is ResourceProviderFilter {
  return value !== "";
}

export function ProviderLogo({
  providerId,
  provider,
  className,
}: {
  providerId: SkillProvider;
  provider?: ProviderInfo | undefined;
  className?: string;
}) {
  const info = getProviderIconInfo("agent", providerId, provider ?? null);
  if (!info) {
    return null;
  }
  if (provider === undefined) {
    const LogoIcon = info.icon;
    return <LogoIcon className={className} />;
  }
  return (
    <ProviderIconMark
      provider={provider}
      icon={info.icon}
      className={className}
    />
  );
}

export function SkillProvenanceTooltip({
  prefix,
  providerId,
  provider,
  name,
}: {
  prefix: string;
  providerId: SkillProvider | null;
  provider?: ProviderInfo | undefined;
  name: string;
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span>{prefix}</span>
      <span
        data-provider-icon={providerId ?? "room"}
        aria-hidden="true"
        className="flex size-3.5 shrink-0 items-center justify-center"
      >
        {providerId === null ? (
          <RoomLogo className="size-3.5" />
        ) : (
          <ProviderLogo
            providerId={providerId}
            provider={provider}
            className="size-3.5"
          />
        )}
      </span>
      <span>{name}</span>
    </span>
  );
}

function SkillLeading({
  skill,
  providerRoster,
  className = "size-6",
}: {
  skill: SkillSummary;
  providerRoster: ProviderRoster;
  className?: string;
}) {
  if (skill.provider !== null) {
    return (
      <ProviderLogo
        providerId={skill.provider}
        provider={providerRoster.get(skill.provider)}
        className={className}
      />
    );
  }
  return <RoomLogo className={className} />;
}

function groupProviderFilterIds(group: SkillGroup): ResourceProviderFilter[] {
  return [...new Set(group.copies.map(skillProviderFilterId))];
}

/** One logo per agent that has a copy: up to 4 in a 2x2 grid, else 3 and "+N". */
function SkillGroupLeading({
  group,
  providerRoster,
}: {
  group: SkillGroup;
  providerRoster: ProviderRoster;
}) {
  const agentCopies = group.copies.filter(
    (copy, index) =>
      group.copies.findIndex((other) => other.provider === copy.provider) ===
      index,
  );
  if (agentCopies.length === 1) {
    return (
      <SkillLeading skill={agentCopies[0]} providerRoster={providerRoster} />
    );
  }
  const hidden = agentCopies.length > 4 ? agentCopies.length - 3 : 0;
  return (
    <span
      data-skill-agents={agentCopies.map(skillProviderFilterId).join(",")}
      title={agentCopies
        .map((copy) => providerLabel(copy.provider, providerRoster))
        .join(", ")}
      className="grid size-6 grid-cols-2 place-items-center gap-px"
    >
      {agentCopies.slice(0, hidden > 0 ? 3 : 4).map((copy) => (
        <SkillLeading
          key={skillProviderFilterId(copy)}
          skill={copy}
          providerRoster={providerRoster}
          className="size-2.5"
        />
      ))}
      {hidden > 0 ? (
        <span className="text-[8px] leading-none text-muted-foreground">
          +{hidden}
        </span>
      ) : null}
    </span>
  );
}

function skillDescription(
  skill: SkillSummary,
  providerRoster: ProviderRoster,
): string {
  return (
    skill.description ??
    skillScopeLabel(skill, providerLabelForScope(skill, providerRoster))
  );
}

function providerLabelForScope(
  skill: SkillSummary,
  providerRoster: ProviderRoster,
): string | undefined {
  return skill.provider === null
    ? undefined
    : providerRoster.get(skill.provider)?.displayName;
}

function providerPluginNameForSkill(skill: SkillSummary): string {
  if (skill.pluginId !== null) return skill.pluginId;
  const separatorIndex = skill.name.indexOf(":");
  return separatorIndex > 0 ? skill.name.slice(0, separatorIndex) : skill.name;
}

function providerPluginDisplayName(skill: SkillSummary): string {
  const name = providerPluginNameForSkill(skill).replace(/[-_]+/gu, " ");
  return name.length === 0 ? name : name[0].toUpperCase() + name.slice(1);
}

function includedPluginDescription(
  skill: SkillSummary,
  providerRoster: ProviderRoster,
): string {
  return `${providerPluginDisplayName(skill)} (${providerLabel(skill.provider, providerRoster)} plugin)`;
}

function skillMutationDisabledReason(
  skill: SkillSummary,
  providerRoster: ProviderRoster,
): string {
  if (skill.scope === "room-builtin") return "Built-in skill";
  if (skill.scope === "plugin") return "Bundled with plugin";
  return `Bundled with ${providerLabel(skill.provider, providerRoster)}`;
}

const PREFETCH_HOVER_INTENT_MS = 150;

function SkillRow({
  group,
  skill,
  teamSkills,
  providerRoster,
  onSelect,
  onPrefetch,
}: {
  group: SkillGroup;
  /** The copy this row opens. */
  skill: SkillSummary;
  teamSkills: readonly TeamSkill[];
  providerRoster: ProviderRoster;
  onSelect: () => void;
  onPrefetch?: (skill: SkillSummary) => void;
}) {
  const description = skillDescription(skill, providerRoster);
  const teamBadge = teamSkillBadge(teamSkills, skill.name);
  const prefetchTimer = useRef<number | null>(null);
  const cancelScheduledPrefetch = () => {
    if (prefetchTimer.current === null) return;
    window.clearTimeout(prefetchTimer.current);
    prefetchTimer.current = null;
  };
  const schedulePrefetch = () => {
    if (prefetchTimer.current !== null) return;
    prefetchTimer.current = window.setTimeout(() => {
      prefetchTimer.current = null;
      onPrefetch?.(skill);
    }, PREFETCH_HOVER_INTENT_MS);
  };
  useEffect(() => cancelScheduledPrefetch, []);
  return (
    <div
      onPointerEnter={schedulePrefetch}
      onPointerLeave={cancelScheduledPrefetch}
      onFocus={schedulePrefetch}
      onBlur={cancelScheduledPrefetch}
    >
      <ResourceRow
        leading={
          <SkillGroupLeading group={group} providerRoster={providerRoster} />
        }
        title={skill.name}
        titleMeta={
          skill.scope === "room-builtin" ? (
            <ProvenancePill label="Cloudroom Official" />
          ) : skill.scope === "plugin" ? (
            <ProvenancePill
              label="Included"
              tooltip={
                <SkillProvenanceTooltip
                  prefix="Included with"
                  providerId={skill.provider}
                  provider={
                    skill.provider === null
                      ? undefined
                      : providerRoster.get(skill.provider)
                  }
                  name={`${providerPluginDisplayName(skill)} plugin.`}
                />
              }
              accessibleLabel={`${skill.name} is included with ${includedPluginDescription(skill, providerRoster)}`}
            />
          ) : teamBadge ? (
            <ProvenancePill {...teamBadge} />
          ) : undefined
        }
        description={description}
        onOpen={onSelect}
        trailingVisual={<ResourceRowDetailChevron />}
      />
    </div>
  );
}

const NO_TEAM_SKILLS: readonly TeamSkill[] = [];

interface SkillsOverviewProps {
  skills: readonly SkillSummary[];
  teamSkills?: readonly TeamSkill[];
  providerRoster: ProviderRoster;
  isLoading: boolean;
  hasError: boolean;
  query?: string;
  activeMode?: SkillsCollectionMode;
  browseContent?: ReactNode;
  toolbarLeading?: ReactNode;
  onCreateSkill: (prompt?: string) => void;
  onSelectSkill: (skill: SkillSummary) => void;
  onPrefetchSkill?: (skill: SkillSummary) => void;
  onQueryChange?: (query: string) => void;
  onRetry?: () => void;
}

type SkillsCollectionMode = "library" | "browse";

export function SkillsOverview({
  skills,
  teamSkills = NO_TEAM_SKILLS,
  providerRoster,
  isLoading,
  hasError,
  query = "",
  activeMode = "library",
  browseContent,
  toolbarLeading,
  onCreateSkill,
  onSelectSkill,
  onPrefetchSkill,
  onQueryChange = () => {},
  onRetry,
}: SkillsOverviewProps) {
  const [providerFilters, setProviderFilters] = useState<
    ResourceProviderFilter[]
  >([]);
  const [sourceFilters, setSourceFilters] = useState<
    ResourceSkillSourceFilter[]
  >([]);
  const [sortDirection, setSortDirection] =
    useState<ResourceSortDirection>("asc");
  const [libraryViewport, setLibraryViewport] = useState<HTMLDivElement | null>(
    null,
  );
  const normalizedQuery = query.trim().toLowerCase();
  const libraryResetKey = [
    normalizedQuery,
    providerFilters.join(","),
    sourceFilters.join(","),
    sortDirection,
  ].join("\u0000");
  const libraryPageSize = useResourceViewportPageSize(libraryViewport, {
    resetKey: libraryResetKey,
  });
  const groups = useMemo(() => groupSkillCopies(skills), [skills]);
  const providerCounts = useMemo(() => {
    const counts = new Map<ResourceProviderFilter, number>();
    for (const group of groups) {
      for (const provider of groupProviderFilterIds(group)) {
        counts.set(provider, (counts.get(provider) ?? 0) + 1);
      }
    }
    return counts;
  }, [groups]);
  const providerOptions = useMemo(() => {
    const present = new Set<ResourceProviderFilter>([
      "room",
      ...providerCounts.keys(),
      ...providerFilters,
    ]);
    const ordered = [...present].sort((left, right) =>
      left === "room" || right === "room"
        ? Number(left !== "room") - Number(right !== "room")
        : providerFilterLabel(left, providerRoster).localeCompare(
            providerFilterLabel(right, providerRoster),
          ),
    );
    return ordered.map((provider) => ({
      id: provider,
      label: providerFilterLabel(provider, providerRoster),
      leading:
        provider === "room" ? (
          <RoomLogo className="size-4" />
        ) : (
          <ProviderLogo
            providerId={provider}
            provider={providerRoster.get(provider)}
            className="size-4"
          />
        ),
      disabled:
        !providerCounts.has(provider) && !providerFilters.includes(provider),
    }));
  }, [providerCounts, providerRoster, providerFilters]);
  // Each visible row and the copy it opens: the first copy that matches the
  // agent filter and the search, so edit and delete act on that copy.
  const visibleGroups = useMemo(() => {
    const copyMatches = (skill: SkillSummary) =>
      (providerFilters.length === 0 ||
        providerFilters.includes(skillProviderFilterId(skill))) &&
      (normalizedQuery === "" ||
        [
          skill.name,
          skill.description ?? "",
          providerLabel(skill.provider, providerRoster),
          skillScopeLabel(skill, providerLabelForScope(skill, providerRoster)),
        ]
          .join(" ")
          .toLowerCase()
          .includes(normalizedQuery));
    const rows: { group: SkillGroup; skill: SkillSummary }[] = [];
    for (const group of groups) {
      const source = skillSourceFilterId(group.copies[0]);
      if (sourceFilters.length > 0 && !sourceFilters.includes(source)) {
        continue;
      }
      const skill = group.copies.find(copyMatches);
      if (skill !== undefined) rows.push({ group, skill });
    }
    return rows.sort((left, right) => {
      if (providerFilters.length === 1 && providerFilters[0] === "room") {
        const officialResult =
          Number(left.skill.scope !== "room-builtin") -
          Number(right.skill.scope !== "room-builtin");
        if (officialResult !== 0) return officialResult;
      }
      const base = left.group.name.localeCompare(right.group.name);
      if (base !== 0) return sortDirection === "asc" ? base : -base;
      return left.skill.filePath.localeCompare(right.skill.filePath);
    });
  }, [
    groups,
    normalizedQuery,
    providerRoster,
    providerFilters,
    sortDirection,
    sourceFilters,
  ]);
  const libraryList = useResourceInfiniteItems(visibleGroups, {
    pageSize: libraryPageSize,
    resetKey: libraryResetKey,
  });
  const handleSortChange = useCallback(() => {
    setSortDirection((current) => (current === "asc" ? "desc" : "asc"));
  }, []);
  const libraryBody = hasError ? (
    <ResourceListState
      state="error"
      message="Couldn't load skills."
      onRetry={onRetry}
    />
  ) : isLoading ? (
    <ResourceListState state="loading" message="Loading skills" />
  ) : visibleGroups.length === 0 ? (
    <ResourceListState
      state="empty"
      message={
        normalizedQuery === ""
          ? skills.length === 0
            ? "No skills in your library."
            : "No skills match these filters."
          : sourceFilters.length > 0 || providerFilters.length > 0
            ? `No skills match "${query}" with these filters.`
            : `No skills match "${query}"`
      }
    />
  ) : (
    <>
      <ResourceListPanel>
        {libraryList.items.map(({ group, skill }) => (
          <SkillRow
            key={group.id}
            group={group}
            skill={skill}
            teamSkills={teamSkills}
            providerRoster={providerRoster}
            onSelect={() => onSelectSkill(skill)}
            onPrefetch={onPrefetchSkill}
          />
        ))}
      </ResourceListPanel>
      <ResourceInfiniteScrollSentinel
        hasMore={libraryList.hasMore}
        onLoadMore={libraryList.loadMore}
      />
    </>
  );

  return (
    <ResourceCollectionPage
      id="skills-collection"
      bandClassName={TOOLS_PAGE_BAND_CLASSES}
    >
      {activeMode === "browse" ? (
        browseContent
      ) : (
        <ResourceCollectionViewport
          scrollId="skills-library-results"
          viewportRef={setLibraryViewport}
          bandClassName={TOOLS_PAGE_BAND_CLASSES}
          toolbar={
            <ResourceToolbar
              searchValue={query}
              searchPlaceholder="Search skills"
              onSearchChange={onQueryChange}
              leading={toolbarLeading}
              action={
                <CreateWithTemplatesButton
                  label="New skill"
                  onCreate={onCreateSkill}
                />
              }
              controls={
                <>
                  <ResourceFilterMenu
                    compact
                    groups={[
                      {
                        id: "type",
                        label: "Type",
                        options: SOURCE_FILTER_OPTIONS,
                        selectedValues: sourceFilters,
                        onChange: (values) =>
                          setSourceFilters(
                            values.filter(isResourceSkillSourceFilter),
                          ),
                      },
                      {
                        id: "provider",
                        label: "Provider",
                        options: providerOptions,
                        selectedValues: providerFilters,
                        onChange: (values) =>
                          setProviderFilters(
                            values.filter(isResourceProviderFilter),
                          ),
                      },
                    ]}
                  />
                  <ResourceSortMenu
                    value="alpha"
                    direction={sortDirection}
                    compact
                    options={[{ id: "alpha", label: "Skill name" }]}
                    onChange={handleSortChange}
                  />
                </>
              }
            />
          }
        >
          <div className={TOOLS_PAGE_BAND_CLASSES}>{libraryBody}</div>
        </ResourceCollectionViewport>
      )}
    </ResourceCollectionPage>
  );
}

function SkillCopyPicker({
  skill,
  copies,
  providerRoster,
  onSelectCopy,
}: {
  skill: SkillSummary;
  copies: readonly SkillSummary[];
  providerRoster: ProviderRoster;
  onSelectCopy: (copy: SkillSummary) => void;
}) {
  const copiesDiffer =
    new Set(copies.map((copy) => copy.description ?? "")).size > 1;
  return (
    <ResourceDetailIncludesSection label="Installed for">
      <div className="flex flex-wrap items-center gap-1.5">
        {copies.map((copy) => (
          <button
            key={copy.id}
            type="button"
            aria-pressed={copy.id === skill.id}
            title={copy.filePath}
            onClick={() => onSelectCopy(copy)}
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground aria-pressed:bg-surface-recessed aria-pressed:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <SkillLeading
              skill={copy}
              providerRoster={providerRoster}
              className="size-3.5"
            />
            {skillScopeLabel(copy, providerLabelForScope(copy, providerRoster))}
          </button>
        ))}
        {copiesDiffer ? (
          <span className="text-xs text-muted-foreground">Copies differ</span>
        ) : null}
      </div>
    </ResourceDetailIncludesSection>
  );
}

interface SkillDetailDialogViewProps {
  skill: SkillSummary | null;
  /** Every agent's copy of this skill, `skill` included. */
  copies?: readonly SkillSummary[];
  onSelectCopy?: (copy: SkillSummary) => void;
  /** Shared with or from the user's team. */
  teamBadge?: { label: string; tooltip: string };
  /** "Share with team" or "Stop sharing". */
  teamItem?: ResourceOverflowMenuItem | null;
  providerRoster: ProviderRoster;
  files: readonly string[];
  selectedPath: string;
  onSelectPath: (path: string) => void;
  content: string;
  isLoadingContent: boolean;
  isContentError: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canOpenInEditor: boolean;
  isDeleting: boolean;
  markdownLinkRouting?: MarkdownLinkRouting;
  onEdit: () => void;
  onRetry: () => void;
  onDelete: () => void;
  onOpenInEditor: () => void;
}

export function SkillDetailDialogView({
  skill,
  copies = [],
  onSelectCopy = () => {},
  teamBadge,
  teamItem = null,
  providerRoster,
  files,
  selectedPath,
  onSelectPath,
  content,
  isLoadingContent,
  isContentError,
  canEdit,
  canDelete,
  canOpenInEditor,
  isDeleting,
  markdownLinkRouting,
  onEdit,
  onRetry,
  onDelete,
  onOpenInEditor,
}: SkillDetailDialogViewProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  useEffect(() => {
    setConfirmingDelete(false);
  }, [skill?.id]);

  if (skill === null) return null;
  const bundledPluginName =
    skill.scope === "plugin" ? providerPluginNameForSkill(skill) : null;
  const disabledReason = skillMutationDisabledReason(skill, providerRoster);
  const canEditSelectedPath = canEdit && selectedPath === "SKILL.md";
  const canManage = canEdit || canDelete || canOpenInEditor;
  const headerActions =
    skill.scope !== "plugin" && canManage && !confirmingDelete ? (
      <ResourceOverflowMenu
        label={`${skill.name} actions`}
        items={[
          {
            label: "Edit",
            icon: "Edit" as const,
            disabled: !canEditSelectedPath,
            disabledReason: !canEdit
              ? disabledReason
              : selectedPath !== "SKILL.md"
                ? "Only SKILL.md can be edited"
                : undefined,
            onSelect: onEdit,
          },
          ...(canOpenInEditor
            ? [
                {
                  label: "Open source",
                  icon: "ExternalLink" as const,
                  onSelect: onOpenInEditor,
                },
              ]
            : []),
          ...(teamItem ? [teamItem] : []),
          { kind: "separator" as const },
          {
            label: "Delete",
            icon: "Trash2" as const,
            tone: "destructive" as const,
            disabled: !canDelete,
            disabledReason: !canDelete ? disabledReason : undefined,
            onSelect: () => setConfirmingDelete(true),
          },
        ]}
      />
    ) : teamItem && !confirmingDelete ? (
      <ResourceOverflowMenu
        label={`${skill.name} actions`}
        items={[teamItem]}
      />
    ) : null;
  return (
    <SkillDetailView
      leading={<SkillLeading skill={skill} providerRoster={providerRoster} />}
      title={skill.name}
      path={skill.filePath}
      titleBadge={
        teamBadge ??
        (skill.scope === "room-builtin"
          ? {
              label: "Cloudroom Official",
              tooltip: "Ships with Cloudroom",
              accessibleLabel: `${skill.name} is Cloudroom Official`,
            }
          : bundledPluginName !== null
            ? {
                label: "Included",
                tooltip: (
                  <SkillProvenanceTooltip
                    prefix="Included with"
                    providerId={skill.provider}
                    provider={
                      skill.provider === null
                        ? undefined
                        : providerRoster.get(skill.provider)
                    }
                    name={`${providerPluginDisplayName(skill)} plugin.`}
                  />
                ),
                accessibleLabel: `${skill.name} is included with ${includedPluginDescription(skill, providerRoster)}`,
              }
            : skill.provider !== null
              ? {
                  label: "Imported",
                  tooltip: (
                    <SkillProvenanceTooltip
                      prefix="Discovered from"
                      providerId={skill.provider}
                      provider={providerRoster.get(skill.provider)}
                      name={providerLabel(skill.provider, providerRoster)}
                    />
                  ),
                  accessibleLabel: `${skill.name} is imported from ${providerLabel(skill.provider, providerRoster)}`,
                }
              : undefined)
      }
      copies={
        copies.length > 1 ? (
          <SkillCopyPicker
            skill={skill}
            copies={copies}
            providerRoster={providerRoster}
            onSelectCopy={onSelectCopy}
          />
        ) : undefined
      }
      files={files.length > 0 ? files : ["SKILL.md"]}
      markdownLinkRouting={markdownLinkRouting}
      selectedPath={selectedPath}
      onSelectFile={onSelectPath}
      contentState={
        isContentError
          ? {
              kind: "error",
              message: `Failed to load ${selectedPath}.`,
              onRetry,
            }
          : isLoadingContent
            ? { kind: "loading" }
            : { kind: "ready", content }
      }
      overflowMenu={headerActions}
      footer={
        <PrintDialog
          open={confirmingDelete}
          onOpenChange={(open) => {
            if (!isDeleting) setConfirmingDelete(open);
          }}
          testId="delete-skill-print"
        >
          {confirmingDelete ? (
            <Print
              source="this can't be undone"
              action={isDeleting ? "Deleting skill" : "Delete skill"}
              name={skill.name}
              what="Deletes its folder. Agents lose this copy."
              icon="Zap"
              removes
              pending={isDeleting ? "Deleting…" : null}
              approve={{ label: "Delete", onClick: onDelete }}
              decline={{
                label: "Cancel",
                onClick: () => setConfirmingDelete(false),
              }}
            />
          ) : null}
        </PrintDialog>
      }
    />
  );
}
