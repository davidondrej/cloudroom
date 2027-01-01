import { useState, type ReactNode } from "react";
import type { SkillSummary } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { ResourceInfiniteScrollSentinel } from "@cloudroom/shared-ui/resource-pagination";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@cloudroom/shared-ui/avatar";
import { Icon, type BuiltinIconName } from "@cloudroom/shared-ui/icon";
import {
  ResourceBrowseCard,
  ResourceBrowseGrid,
  ResourceCardStat,
  ResourceCollectionViewport,
  ResourceInstallControl,
  ResourceInstalledControl,
  ResourceListState,
  ResourceOverflowMenu,
  ResourceSourceShelf,
  ResourceToolbar,
} from "@cloudroom/shared-ui/resource-list";
import {
  formatInstallCount,
  formatRegistrySource,
  inferRegistrySkillCategory,
  REGISTRY_PAGE_SIZE,
  REGISTRY_SKILL_CATEGORIES,
  sortRegistrySkills,
  type RegistryBrowseSort,
  type RegistrySkillCategory,
  type RegistrySkillTag,
} from "@/lib/display/skills";
import {
  type RegistrySkill,
  type RegistrySkillDetail,
} from "@cloudroom/server-contract";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useLocalOpenTargets } from "@/hooks/useLocalOpenTargets";
import { SkillDetailView } from "@/components/tools/SkillDetailView";
import { TOOLS_PAGE_BAND_CLASSES } from "@/components/tools/tools-navigation";

function RegistrySkillActions({
  skillName,
  added = false,
  adding = false,
  onAdd,
  featured = false,
}: {
  skillName: string;
  added?: boolean;
  adding?: boolean;
  onAdd: () => void;
  featured?: boolean;
}) {
  if (added) {
    return (
      <ResourceInstalledControl
        label="Added"
        accessibleLabel={`${skillName} is added`}
      />
    );
  }
  return (
    <ResourceInstallControl
      accessibleLabel={`Add ${skillName} to Cloudroom`}
      label="Add"
      icon="Plus"
      pendingLabel="Adding"
      pending={adding}
      presentation="label"
      className={cn(
        "min-w-0 px-2.5",
        featured &&
          "border-primary bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground",
      )}
      onAction={onAdd}
    />
  );
}

// David's most-used public skills, pinned above the skills.sh list (David, 2026-12-05).
export const FEATURED_SKILLS_REPOSITORY = "davidondrej/skills";
export const FEATURED_SKILLS: readonly {
  id: string;
  icon: BuiltinIconName;
  category: RegistrySkillTag;
}[] = [
  {
    id: "davidondrej/skills/self-archive",
    icon: "Archive",
    category: "Coding",
  },
  { id: "davidondrej/skills/rename", icon: "Edit", category: "Coding" },
  {
    id: "davidondrej/skills/gpt-review",
    icon: "SecurityCheck",
    category: "Review",
  },
  {
    id: "davidondrej/skills/gemini-review",
    icon: "Eye",
    category: "Review",
  },
  { id: "davidondrej/skills/state", icon: "Target", category: "Coding" },
  { id: "davidondrej/skills/designs", icon: "Palette", category: "Design" },
];

function RegistryOwnerAvatar({
  source,
  className,
}: {
  source: string;
  className?: string;
}) {
  const owner = formatRegistrySource(source).split("/")[0] ?? "";
  return (
    <Avatar
      className={cn(
        "size-8 rounded-md border border-border bg-muted",
        className,
      )}
    >
      <AvatarImage
        src={`https://github.com/${encodeURIComponent(owner)}.png?size=64`}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
      />
      <AvatarFallback
        aria-hidden
        className="rounded-[inherit] text-xs font-semibold text-subtle-foreground"
      >
        {owner.charAt(0).toLocaleUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}

const SKILLS_SH_LINK_CLASS =
  "rounded-sm underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function SlashCommandTitle({
  name,
  featured = false,
}: {
  name: string;
  featured?: boolean;
}) {
  return (
    <span
      className={cn(
        "font-mono text-[13px] tracking-tight",
        featured ? "font-semibold" : "font-medium",
      )}
    >
      <span
        aria-hidden
        className={featured ? "text-primary" : "text-primary/80"}
      >
        /
      </span>
      <span>{name}</span>
    </span>
  );
}

function FeaturedSkillCard({
  skill,
  icon,
  category,
  added,
  adding,
  onAdd,
  onSelect,
}: {
  skill: RegistrySkill;
  icon: BuiltinIconName;
  category: RegistrySkillTag;
  added: boolean;
  adding: boolean;
  onAdd: (skill: RegistrySkill) => void;
  onSelect: (skill: RegistrySkill) => void;
}) {
  return (
    <div className="group relative flex min-h-[132px] flex-col justify-between rounded-lg border border-border bg-[radial-gradient(90%_70%_at_0%_0%,color-mix(in_oklab,var(--primary)_11%,transparent),transparent_65%)] bg-card p-3 text-left transition-[border-color,box-shadow] duration-150 hover:border-primary/65 hover:shadow-sm">
      <button
        type="button"
        aria-label={`View details for ${skill.name}`}
        onClick={() => onSelect(skill)}
        className="absolute inset-0 cursor-pointer rounded-[inherit] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <div className="relative flex items-center justify-between gap-2">
        <span className="pointer-events-none flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-primary/10 text-primary">
          <Icon name={icon} className="size-3.5" aria-hidden />
        </span>
        <span data-row-action className="relative shrink-0">
          <RegistrySkillActions
            skillName={skill.name}
            added={added}
            adding={adding}
            onAdd={() => onAdd(skill)}
            featured
          />
        </span>
      </div>
      <div className="pointer-events-none relative mt-2 min-w-0">
        <div className="truncate text-foreground">
          <SlashCommandTitle name={skill.name} featured />
        </div>
        {skill.summary ? (
          <p className="mt-1 line-clamp-2 text-xs leading-snug text-muted-foreground">
            {skill.summary}
          </p>
        ) : null}
      </div>
      <div className="pointer-events-none relative mt-2 flex items-center">
        <span className="rounded-full border border-border bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary-text">
          {category}
        </span>
      </div>
    </div>
  );
}

const TRENDING_GRID_CLASS =
  "grid-cols-[repeat(auto-fill,minmax(min(100%,17rem),1fr))]";
const FEATURED_GRID_CLASS =
  "grid-cols-[repeat(auto-fill,minmax(min(100%,17rem),1fr))]";

const EMPTY_IDS: ReadonlySet<string> = new Set();

function renderRegistrySkillCard({
  skill,
  pending,
  installsKnown,
  added,
  adding,
  onAdd,
  onSelect,
}: {
  skill: RegistrySkill;
  pending: boolean;
  installsKnown: boolean;
  added: boolean;
  adding: boolean;
  onAdd: (skill: RegistrySkill) => void;
  onSelect: (skill: RegistrySkill) => void;
}) {
  if (pending) {
    return (
      <div
        key={skill.id}
        role="status"
        aria-label={`Loading ${skill.name}`}
        className="grid min-h-28 w-full grid-cols-[minmax(0,1fr)_auto] grid-rows-[auto_1fr_auto] gap-2 rounded-lg border border-border bg-card p-3"
      >
        <span className="sr-only">Loading {skill.name}</span>
        <span className="flex min-w-0 items-center gap-3 self-center">
          <Skeleton className="size-8 shrink-0 rounded-md" />
          <Skeleton className="h-3.5 w-32 max-w-full" />
        </span>
        <Skeleton className="h-7 w-16 rounded-md" />
        <span className="col-span-2 row-start-2 space-y-1.5 self-center">
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-4/5" />
        </span>
        <Skeleton className="h-3 w-28 max-w-full self-end" />
        <Skeleton className="h-3 w-20 self-end justify-self-end" />
      </div>
    );
  }
  const stars = skill.stars !== null ? formatInstallCount(skill.stars) : null;
  const installs = installsKnown ? formatInstallCount(skill.installs) : null;
  return (
    <ResourceBrowseCard
      key={skill.id}
      leading={<RegistryOwnerAvatar source={skill.source} />}
      leadingClassName="size-8"
      title={<SlashCommandTitle name={skill.name} />}
      byline={
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
            {inferRegistrySkillCategory(skill)}
          </span>
          <span className="min-w-0 truncate">
            {formatRegistrySource(skill.source)}
          </span>
        </span>
      }
      description={skill.summary ?? undefined}
      openLabel={`View details for ${skill.name}`}
      onOpen={() => onSelect(skill)}
      headerAction={
        <RegistrySkillActions
          skillName={skill.name}
          added={added}
          adding={adding}
          onAdd={() => onAdd(skill)}
        />
      }
      footerMeta={
        <span className="inline-flex flex-nowrap items-center gap-1.5 text-[11px] leading-none">
          {stars !== null ? (
            <ResourceCardStat
              icon="Star"
              iconClassName="fill-attention/20 text-attention"
              accessibleLabel={`${stars} stars`}
            >
              {stars}
            </ResourceCardStat>
          ) : null}
          {installs !== null ? (
            <ResourceCardStat
              icon="Download"
              iconClassName="text-success"
              accessibleLabel={`${installs} installs`}
            >
              {installs}
            </ResourceCardStat>
          ) : null}
        </span>
      }
    />
  );
}

export function RegistrySkillsBrowsePage({
  skills,
  literalCount = skills.length,
  featuredSkills = [],
  featuredStars = null,
  pendingSkillIds,
  unknownInstallSkillIds,
  addedSkillIds = EMPTY_IDS,
  addingSkillIds = EMPTY_IDS,
  isLoading,
  loadingMore,
  hasMore,
  hasError,
  query,
  leading,
  action,
  teamShelf,
  onRetry,
  onQueryChange,
  onLoadMore,
  onAdd,
  onAddMany,
  onSelect,
}: {
  skills: readonly RegistrySkill[];
  literalCount?: number;
  featuredSkills?: readonly {
    skill: RegistrySkill;
    icon: BuiltinIconName;
    category: RegistrySkillTag;
  }[];
  featuredStars?: number | null;
  pendingSkillIds: ReadonlySet<string>;
  unknownInstallSkillIds: ReadonlySet<string>;
  addedSkillIds?: ReadonlySet<string>;
  addingSkillIds?: ReadonlySet<string>;
  isLoading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  hasError: boolean;
  query: string;
  leading?: ReactNode;
  action?: ReactNode;
  /** Above the Starter pack: what teammates shared and this person hasn't added. */
  teamShelf?: ReactNode;
  onRetry?: () => void;
  onQueryChange: (query: string) => void;
  onLoadMore: () => void;
  onAdd: (skill: RegistrySkill) => void;
  onAddMany?: (skills: readonly RegistrySkill[]) => void;
  onSelect: (skill: RegistrySkill) => void;
}) {
  const [activeCategory, setActiveCategory] =
    useState<RegistrySkillCategory>("All");
  const [sort, setSort] = useState<RegistryBrowseSort>("trending");
  const isSearching = query.trim().length > 0;
  // Top stars must keep literal results ahead of additional command matches.
  const sortedSkills =
    sort === "trending"
      ? skills
      : [
          ...sortRegistrySkills(skills.slice(0, literalCount), sort),
          ...sortRegistrySkills(skills.slice(literalCount), sort),
        ];
  const visibleSkills =
    activeCategory === "All"
      ? sortedSkills
      : sortedSkills.filter(
          (skill) =>
            !pendingSkillIds.has(skill.id) &&
            inferRegistrySkillCategory(skill) === activeCategory,
        );
  const remainingFeatured = featuredSkills
    .map((entry) => entry.skill)
    .filter((skill) => !addedSkillIds.has(skill.id));
  const addingStarterPack = remainingFeatured.some((skill) =>
    addingSkillIds.has(skill.id),
  );
  return (
    <ResourceCollectionViewport
      scrollId="skills-browse-results"
      bandClassName={TOOLS_PAGE_BAND_CLASSES}
      toolbar={
        <ResourceToolbar
          searchValue={query}
          searchPlaceholder="Search skills"
          onSearchChange={onQueryChange}
          leading={leading}
          action={action}
        />
      }
    >
      <div className={cn("space-y-5", TOOLS_PAGE_BAND_CLASSES)}>
        {!isSearching ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="Skill categories"
              className="flex flex-wrap items-center gap-1.5"
            >
              {REGISTRY_SKILL_CATEGORIES.map((category) => {
                const active = activeCategory === category;
                return (
                  <button
                    key={category}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setActiveCategory(category)}
                    className={cn(
                      "h-7 cursor-pointer rounded-full border px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      active
                        ? "border-primary/40 bg-primary/15 text-primary-text"
                        : "border-border bg-card text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {category}
                  </button>
                );
              })}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={
                sort === "stars" ? "Sorted by Top stars" : "Sorted by Trending"
              }
              onClick={() =>
                setSort((current) =>
                  current === "trending" ? "stars" : "trending",
                )
              }
              className="h-7 shrink-0 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
            >
              <Icon name="ArrowUpDown" className="size-3.5" aria-hidden />
              <span>{sort === "stars" ? "Top stars" : "Trending"}</span>
            </Button>
          </div>
        ) : null}
        {!isSearching && activeCategory === "All" ? teamShelf : null}
        {!isSearching &&
        activeCategory === "All" &&
        featuredSkills.length > 0 ? (
          <ResourceSourceShelf
            label={
              <span className="inline-flex items-center gap-1.5">
                <span className="font-medium text-primary-text">
                  Starter pack
                </span>
                <span aria-hidden className="text-subtle-foreground">
                  ·
                </span>
                <span className="text-foreground">David Ondrej</span>
                {featuredStars !== null ? (
                  <>
                    <span aria-hidden className="text-subtle-foreground">
                      ·
                    </span>
                    <Icon
                      name="Star"
                      className="size-3 fill-attention/20 text-attention"
                      aria-hidden
                    />
                    <span>{formatInstallCount(featuredStars)}</span>
                  </>
                ) : null}
              </span>
            }
            leading={
              <RegistryOwnerAvatar
                source={FEATURED_SKILLS_REPOSITORY}
                className="size-4 rounded-full"
              />
            }
            browseAction={
              <div className="flex items-center gap-2">
                <a
                  href={`https://github.com/${FEATURED_SKILLS_REPOSITORY}`}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-md px-[var(--resource-source-shelf-action-inline)] py-[var(--resource-source-shelf-action-block)] text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  See all
                </a>
                {onAddMany ? (
                  remainingFeatured.length === 0 ? (
                    <span className="inline-flex h-6 items-center gap-1 rounded-md border border-success/30 bg-success/10 px-2 text-[11px] font-medium text-[color:color-mix(in_oklab,var(--success)_72%,var(--ink))]">
                      <Icon name="Check" className="size-3" aria-hidden />
                      All added
                    </span>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={addingStarterPack}
                      aria-busy={addingStarterPack}
                      onClick={() => onAddMany(remainingFeatured)}
                      className="h-6 gap-1 rounded-md border border-primary/40 bg-primary/15 px-2 text-[11px] font-medium text-primary-text hover:bg-primary/25 hover:text-primary-text"
                    >
                      <Icon
                        name={addingStarterPack ? "Loading" : "Plus"}
                        className={cn(
                          "size-3",
                          addingStarterPack && "animate-spin",
                        )}
                        aria-hidden
                      />
                      {addingStarterPack
                        ? "Adding"
                        : `Add all ${remainingFeatured.length}`}
                    </Button>
                  )
                ) : null}
              </div>
            }
          >
            <ResourceBrowseGrid className={FEATURED_GRID_CLASS}>
              {featuredSkills.map(({ skill, icon, category }) => (
                <FeaturedSkillCard
                  key={skill.id}
                  skill={skill}
                  icon={icon}
                  category={category}
                  added={addedSkillIds.has(skill.id)}
                  adding={addingSkillIds.has(skill.id)}
                  onAdd={onAdd}
                  onSelect={onSelect}
                />
              ))}
            </ResourceBrowseGrid>
          </ResourceSourceShelf>
        ) : null}
        {hasError && skills.length === 0 ? (
          <ResourceListState
            state="error"
            message="Couldn't load skills.sh."
            onRetry={onRetry}
          />
        ) : isLoading ? (
          <ResourceListState
            state="loading"
            message="Loading skills.sh skills"
            loadingRows={REGISTRY_PAGE_SIZE}
          />
        ) : visibleSkills.length === 0 ? (
          <ResourceListState
            state="empty"
            message={
              isSearching
                ? `No skills.sh resources match "${query}"`
                : activeCategory !== "All"
                  ? `No ${activeCategory} skills loaded yet.`
                  : "No skills.sh resources available."
            }
          />
        ) : (
          <ResourceSourceShelf
            label={
              <>
                {isSearching
                  ? "Results from "
                  : activeCategory !== "All"
                    ? `${activeCategory} on `
                    : "Trending on "}
                <a
                  href="https://skills.sh"
                  target="_blank"
                  rel="noreferrer"
                  className={SKILLS_SH_LINK_CLASS}
                >
                  skills.sh
                </a>
              </>
            }
          >
            <ResourceBrowseGrid className={TRENDING_GRID_CLASS}>
              {visibleSkills.map((skill) =>
                renderRegistrySkillCard({
                  skill,
                  pending: pendingSkillIds.has(skill.id),
                  installsKnown: !unknownInstallSkillIds.has(skill.id),
                  added: addedSkillIds.has(skill.id),
                  adding: addingSkillIds.has(skill.id),
                  onAdd,
                  onSelect,
                }),
              )}
            </ResourceBrowseGrid>
            {hasError ? (
              <ResourceListState
                state="error"
                message="Couldn't load more from skills.sh."
                onRetry={onRetry}
              />
            ) : null}
          </ResourceSourceShelf>
        )}
        {hasError || isLoading ? null : (
          <ResourceInfiniteScrollSentinel
            hasMore={hasMore}
            loading={loadingMore}
            onLoadMore={onLoadMore}
          />
        )}
      </div>
    </ResourceCollectionViewport>
  );
}

interface RegistrySkillDetailViewProps {
  skill: RegistrySkill;
  detail: RegistrySkillDetail;
  localSkill: SkillSummary | null;
  localPath: string | null;
  added?: boolean;
  adding?: boolean;
  onRetry: () => void;
  onAdd: (skill: RegistrySkill) => void;
  onEditLocalSkill: (skill: SkillSummary) => void;
}

export function RegistrySkillDetailView(props: RegistrySkillDetailViewProps) {
  return <RegistrySkillDetailContent key={props.skill.id} {...props} />;
}

function RegistrySkillDetailContent({
  skill,
  detail,
  localSkill,
  localPath,
  added = false,
  adding = false,
  onRetry,
  onAdd,
  onEditLocalSkill,
}: RegistrySkillDetailViewProps) {
  const [selectedPath, setSelectedPath] = useState("SKILL.md");
  const { canOpenPreferredFileTarget, openPathInPreferredFileTarget } =
    useLocalOpenTargets({ enabled: localPath !== null });
  const files = detail?.files ?? [];
  const selectedFile =
    files.find((file) => file.path === selectedPath) ?? files[0] ?? null;
  const path = localPath ?? `skills.sh/${skill.source}/${skill.skillId}`;
  return (
    <SkillDetailView
      title={skill.name}
      path={path}
      pathHref={localPath === null ? skill.url : undefined}
      headerActions={
        <RegistrySkillActions
          skillName={skill.name}
          added={added || localSkill !== null}
          adding={adding}
          onAdd={() => onAdd(skill)}
        />
      }
      overflowMenu={
        localSkill !== null && localPath !== null ? (
          <ResourceOverflowMenu
            label={`${skill.name} actions`}
            items={[
              {
                label: "Edit",
                icon: "Edit",
                onSelect: () => onEditLocalSkill(localSkill),
              },
              {
                label: "Open source",
                icon: "ExternalLink",
                disabled: !canOpenPreferredFileTarget,
                disabledReason: canOpenPreferredFileTarget
                  ? undefined
                  : "No editor configured",
                onSelect: () => {
                  void openPathInPreferredFileTarget({
                    path: localPath,
                    lineNumber: null,
                  });
                },
              },
            ]}
          />
        ) : undefined
      }
      files={files.map((file) => file.path)}
      selectedPath={selectedFile?.path ?? selectedPath}
      onSelectFile={setSelectedPath}
      contentState={
        selectedFile
          ? { kind: "ready", content: selectedFile.contents }
          : {
              kind: "error",
              message: "The source does not include SKILL.md content.",
              onRetry,
            }
      }
    />
  );
}
