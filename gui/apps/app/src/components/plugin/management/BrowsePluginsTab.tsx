import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useSearchParams } from "react-router";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  ResourceCollectionViewport,
  ResourceInstallControl,
  ResourceListState,
  ResourceToolbar,
} from "@cloudroom/shared-ui/resource-list";
import {
  ResourceInfiniteScrollSentinel,
  useResourceInfiniteItems,
} from "@cloudroom/shared-ui/resource-pagination";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Switch } from "@cloudroom/shared-ui/switch";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@cloudroom/shared-ui/toggle-group";
import {
  PluginSafeModeBanner,
  PluginSafeModeButton,
} from "@/components/plugin/management/PluginSafeMode";
import { usePluginCatalogSearch } from "@/hooks/queries/plugin-catalog-queries";
import {
  usePluginList,
  type PluginListItem,
} from "@/hooks/queries/plugin-settings-queries";
import {
  addPluginInitialFromEntry,
  type AddPluginInitial,
} from "./AddPluginDialog";
import { usePluginEnabledToggle } from "./InstalledPluginsTab";
import { PluginRowSignalView } from "./PluginRowSignal";
import { UpdatePluginDialog } from "./UpdatePluginDialog";
import {
  filterPluginRows,
  groupPluginRows,
  isAlwaysEnabledRow,
  isCloudroomRow,
  pluginListFilter,
  pluginListRows,
  pluginRowHasUpdate,
  popularPluginRows,
  searchPluginRows,
  slicePluginGroups,
  type PluginListFilter,
  type PluginListGroup,
  type PluginListRow,
  type PluginSearchSections,
} from "./plugin-browse-discovery";
import { pluginRowSignal } from "./plugin-status";
import {
  CatalogEntryIconChip,
  PluginLogoChip,
  pluginInstallCountPresentation,
} from "./plugin-ui";

/** Plugins Cloudroom makes itself (docs/scopes/cloudroom-agent.md): its logo in color, and a "By Cloudroom" badge. */
const BY_CLOUDROOM = new Set(["provider-cloudroom-agent"]);
/** Our own plugins with a solid lime icon chip, like the agent's logo (Snippets: scissors, David 2026-11-26). */
const LIME_CHIP = new Set(["snippets"]);
import { FEATURED_PLUGIN_IDS, PluginsFeatured } from "./PluginsFeatured";
import { PluginIcon } from "@/components/plugin/PluginIcon";

// As wide as the Skills page: the Featured cards need the room.
export const PLUGINS_LIST_BAND_CLASSES =
  "mx-auto w-full max-w-5xl px-4 md:px-5";
export const PLUGINS_LIST_SCROLL_CONTENT_CLASS = "[&>div]:block!";

/** Opens a plugin; the marketplace picks the listing when two marketplaces share an ID. */
export type OpenPlugin = (
  pluginId: string,
  trigger: HTMLButtonElement,
  marketplace?: string,
  /** The list's search as typed, which may not be in the URL yet. */
  query?: string,
) => void;

const EMPTY_MESSAGES: Record<PluginListFilter, string> = {
  all: "No plugins match this search.",
  installed: "No installed plugins match this search.",
  updates: "All plugins are up to date.",
};

/** `?section=third-party` keeps the third-party list open, so going back to the page finds it as it was left. */
const THIRD_PARTY_SECTION = "third-party";

export function BrowsePluginsTab({
  actions,
  onInstall,
  onOpenPlugin,
}: {
  actions: ReactNode;
  onInstall: (initial: AddPluginInitial) => void;
  onOpenPlugin: OpenPlugin;
}) {
  const {
    searchParams,
    setParam,
    inputQuery,
    deferredQuery,
    onQueryChange,
    flushQuery,
  } = usePluginSearchQuery();
  const filter = pluginListFilter(searchParams.get("view"));
  const category = searchParams.get("category");
  const searching = deferredQuery.trim() !== "";
  // The front page: Cloudroom's own plugins on top, everyone else's folded shut below.
  const front = filter === "all" && !searching;
  const catalogQuery = usePluginCatalogSearch("", { enabled: true });
  const listQuery = usePluginList({ enabled: true });
  const rows = useMemo(
    () =>
      pluginListRows(
        catalogQuery.data?.entries ?? [],
        listQuery.data?.plugins ?? [],
      ),
    [catalogQuery.data?.entries, listQuery.data?.plugins],
  );
  const { browsableRows, alwaysEnabledRows } = useMemo(() => {
    const browsable: PluginListRow[] = [];
    const alwaysOn: PluginListRow[] = [];
    for (const row of rows) {
      if (isAlwaysEnabledRow(row)) alwaysOn.push(row);
      else browsable.push(row);
    }
    alwaysOn.sort((left, right) => left.title.localeCompare(right.title));
    return { browsableRows: browsable, alwaysEnabledRows: alwaysOn };
  }, [rows]);
  const updateCount = useMemo(
    () => rows.filter(pluginRowHasUpdate).length,
    [rows],
  );
  const searchResults = useMemo(
    () => (searching ? searchPluginRows(rows, filter, deferredQuery) : null),
    [rows, filter, deferredQuery, searching],
  );
  const groups = useMemo(
    () =>
      searching
        ? []
        : groupPluginRows(filterPluginRows(browsableRows, filter, "")),
    [browsableRows, filter, searching],
  );
  const builtInRows = useMemo(
    () => (searching ? [] : filterPluginRows(alwaysEnabledRows, filter, "")),
    [alwaysEnabledRows, filter, searching],
  );
  const { cloudroomRows, thirdPartyGroups } = useMemo(() => {
    const cloudroom: PluginListRow[] = [];
    const thirdParty: PluginListRow[] = [];
    for (const row of browsableRows) {
      (isCloudroomRow(row) ? cloudroom : thirdParty).push(row);
    }
    return {
      cloudroomRows: cloudroom,
      thirdPartyGroups: groupPluginRows(thirdParty),
    };
  }, [browsableRows]);

  const handleOpenPlugin: OpenPlugin = (pluginId, trigger, marketplace) => {
    onOpenPlugin(pluginId, trigger, marketplace, flushQuery());
  };

  let content: ReactNode;
  if (catalogQuery.isPending && rows.length === 0) {
    content = <ResourceListState state="loading" message="Loading plugins" />;
  } else if (catalogQuery.isError && rows.length === 0) {
    content = (
      <ResourceListState
        state="error"
        message="The plugin catalog is not available."
        onRetry={() => void catalogQuery.refetch()}
      />
    );
  } else if (searchResults !== null) {
    content =
      searchResults.cloudroom.length === 0 &&
      searchResults.thirdParty.length === 0 ? (
        <ResourceListState state="empty" message={EMPTY_MESSAGES[filter]} />
      ) : (
        <PluginSearchResults
          results={searchResults}
          resetKey={`${filter}:${deferredQuery}`}
          onInstall={onInstall}
          onOpenPlugin={handleOpenPlugin}
        />
      );
  } else if (groups.length === 0 && builtInRows.length === 0) {
    content = (
      <ResourceListState state="empty" message={EMPTY_MESSAGES[filter]} />
    );
  } else if (groups.length === 0) {
    content = null;
  } else if (front) {
    content = (
      <>
        <CloudroomPlugins
          rows={cloudroomRows}
          onInstall={onInstall}
          onOpenPlugin={handleOpenPlugin}
        />
        {thirdPartyGroups.length > 0 ? (
          <ThirdPartyPlugins
            groups={thirdPartyGroups}
            open={searchParams.get("section") === THIRD_PARTY_SECTION}
            onOpenChange={(open) =>
              setParam("section", open ? THIRD_PARTY_SECTION : null)
            }
            category={category}
            onCategoryChange={(next) => setParam("category", next)}
            onInstall={onInstall}
            onOpenPlugin={handleOpenPlugin}
          />
        ) : null}
      </>
    );
  } else {
    content = (
      <PluginRowGroups
        groups={groups}
        resetKey={filter}
        onInstall={onInstall}
        onOpenPlugin={handleOpenPlugin}
      />
    );
  }

  return (
    <ResourceCollectionViewport
      scrollId="plugins-browse-results"
      contentClassName={PLUGINS_LIST_SCROLL_CONTENT_CLASS}
      bandClassName={PLUGINS_LIST_BAND_CLASSES}
      toolbar={
        <ResourceToolbar
          searchValue={inputQuery}
          searchPlaceholder="Search plugins"
          onSearchChange={onQueryChange}
          onSearchBlur={flushQuery}
          controls={
            <>
              <PluginFilterToggle
                value={filter}
                updateCount={updateCount}
                onChange={(next) =>
                  setParam("view", next === "all" ? null : next)
                }
              />
              <PluginSafeModeButton />
            </>
          }
          action={actions}
        />
      }
    >
      <div
        className={cn(
          "pb-8",
          front ? "space-y-6" : "space-y-3",
          PLUGINS_LIST_BAND_CLASSES,
        )}
      >
        <PluginSafeModeBanner />
        {catalogQuery.isError && rows.length > 0 ? (
          <p className="px-3 text-xs text-warning-text" role="status">
            The plugin catalog is not available. Showing installed plugins.
          </p>
        ) : null}
        {content}
        {builtInRows.length > 0 ? (
          <BuiltInPluginsSection
            rows={builtInRows}
            onInstall={onInstall}
            onOpenPlugin={handleOpenPlugin}
          />
        ) : null}
      </div>
    </ResourceCollectionViewport>
  );
}

const QUERY_URL_SYNC_DELAY_MS = 250;
const PLUGIN_LIST_PAGE_SIZE = 40;

/** Local input state + deferred filtering + debounced URL sync so typing never re-renders the whole router tree. */
export function usePluginSearchQuery() {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlQuery = searchParams.get("query") ?? "";
  const [inputQuery, setInputQuery] = useState(urlQuery);
  const deferredQuery = useDeferredValue(inputQuery);
  const latestInputRef = useRef(inputQuery);
  const syncedUrlQueryRef = useRef(urlQuery);
  const syncTimerRef = useRef<number | null>(null);

  // One URL write per change: react-router hands every setSearchParams call in
  // the same render the same params, so a second write would drop the first.
  const writeParams = useCallback(
    (param?: { key: string; value: string | null }) => {
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      const value = latestInputRef.current;
      if (param === undefined && value === syncedUrlQueryRef.current) return;
      syncedUrlQueryRef.current = value;
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (value === "") next.delete("query");
          else next.set("query", value);
          if (param !== undefined) {
            if (param.value === null || param.value === "") {
              next.delete(param.key);
            } else next.set(param.key, param.value);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  useEffect(() => {
    if (urlQuery === syncedUrlQueryRef.current) return;
    syncedUrlQueryRef.current = urlQuery;
    latestInputRef.current = urlQuery;
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    setInputQuery(urlQuery);
  }, [urlQuery]);

  useEffect(
    () => () => {
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
    },
    [],
  );

  const onQueryChange = useCallback(
    (value: string) => {
      latestInputRef.current = value;
      setInputQuery(value);
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
      syncTimerRef.current = window.setTimeout(() => {
        syncTimerRef.current = null;
        writeParams();
      }, QUERY_URL_SYNC_DELAY_MS);
    },
    [writeParams],
  );

  /** Writes the typed search to the URL now and returns it. */
  const flushQuery = useCallback(() => {
    writeParams();
    return latestInputRef.current;
  }, [writeParams]);
  const setParam = useCallback(
    (key: string, value: string | null) => writeParams({ key, value }),
    [writeParams],
  );

  return {
    searchParams,
    setParam,
    inputQuery,
    deferredQuery,
    onQueryChange,
    flushQuery,
  };
}

function PluginFilterToggle({
  value,
  updateCount,
  onChange,
}: {
  value: PluginListFilter;
  updateCount: number;
  onChange: (value: PluginListFilter) => void;
}) {
  const options: { value: PluginListFilter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "installed", label: "Installed" },
    {
      value: "updates",
      label: updateCount > 0 ? `Updates ${updateCount}` : "Updates",
    },
  ];
  return (
    <ToggleGroup
      type="single"
      aria-label="Filter plugins"
      value={value}
      onValueChange={(next) => {
        if (next !== "") onChange(pluginListFilter(next));
      }}
      className="h-8 gap-0.5 rounded-md border border-input bg-background p-0.5"
    >
      {options.map((option) => (
        <ToggleGroupItem
          key={option.value}
          value={option.value}
          className="h-6 rounded-sm px-2.5 text-xs font-medium text-muted-foreground shadow-none hover:bg-state-hover hover:text-foreground data-[state=on]:bg-state-active data-[state=on]:text-foreground data-[state=on]:hover:bg-state-active"
        >
          {option.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

function PluginSearchResults({
  results,
  resetKey,
  onInstall,
  onOpenPlugin,
}: {
  results: PluginSearchSections;
  resetKey: string;
  onInstall: (initial: AddPluginInitial) => void;
  onOpenPlugin: OpenPlugin;
}) {
  const [thirdPartyToggle, setThirdPartyToggle] = useState<{
    key: string;
    open: boolean;
  } | null>(null);
  const thirdPartyOpen =
    thirdPartyToggle?.key === resetKey
      ? thirdPartyToggle.open
      : !results.hasStrongCloudroomMatch;
  const visibleThirdParty = useResourceInfiniteItems(results.thirdParty, {
    pageSize: PLUGIN_LIST_PAGE_SIZE,
    resetKey,
  });
  const allRows = useMemo(
    () => [...results.cloudroom, ...results.thirdParty],
    [results.cloudroom, results.thirdParty],
  );
  const [setUpdateTargetId, updateDialog] = useUpdateDialog(allRows);
  return (
    <>
      <div className="space-y-5" data-testid="plugin-list">
        {results.cloudroom.length > 0 ? (
          <section aria-label="Cloudroom" className="space-y-1">
            <h2 className="px-3 pb-1 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              Cloudroom{" "}
              <span className="font-normal text-subtle-foreground">
                {results.cloudroom.length}
              </span>
            </h2>
            <div className="space-y-0.5">
              {results.cloudroom.map((row) => (
                <PluginRow
                  key={row.key}
                  row={row}
                  onInstall={onInstall}
                  onOpenPlugin={onOpenPlugin}
                  onUpdate={setUpdateTargetId}
                />
              ))}
            </div>
          </section>
        ) : null}
        {results.thirdParty.length > 0 ? (
          <section
            aria-label="Third-party compatible"
            className={cn(
              results.cloudroom.length > 0 && "border-t border-border/60 pt-4",
            )}
          >
            <FoldButton
              label="Third-party compatible"
              count={results.thirdParty.length}
              note="Not tested with Cloudroom"
              open={thirdPartyOpen}
              onToggle={() =>
                setThirdPartyToggle({ key: resetKey, open: !thirdPartyOpen })
              }
            />
            {thirdPartyOpen ? (
              <div className="mt-2 space-y-0.5">
                {visibleThirdParty.items.map((row) => (
                  <PluginRow
                    key={row.key}
                    row={row}
                    onInstall={onInstall}
                    onOpenPlugin={onOpenPlugin}
                    onUpdate={setUpdateTargetId}
                  />
                ))}
                <ResourceInfiniteScrollSentinel
                  hasMore={visibleThirdParty.hasMore}
                  onLoadMore={visibleThirdParty.loadMore}
                />
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
      {updateDialog}
    </>
  );
}

export function PluginRowGroups({
  groups,
  resetKey = "",
  onInstall,
  onOpenPlugin,
}: {
  groups: readonly PluginListGroup[];
  resetKey?: string;
  onInstall: (initial: AddPluginInitial) => void;
  onOpenPlugin: OpenPlugin;
}) {
  const allRows = useMemo(
    () => groups.flatMap((group) => group.rows),
    [groups],
  );
  const visible = useResourceInfiniteItems(allRows, {
    pageSize: PLUGIN_LIST_PAGE_SIZE,
    resetKey,
  });
  const visibleGroups = useMemo(
    () => slicePluginGroups(groups, visible.items.length),
    [groups, visible.items.length],
  );
  const [setUpdateTargetId, updateDialog] = useUpdateDialog(allRows);
  return (
    <>
      <div className="space-y-5" data-testid="plugin-list">
        {visibleGroups.map((group) => (
          <section
            key={group.key}
            aria-label={group.label}
            className="scroll-mt-3"
          >
            <h2 className="px-3 pb-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              {group.label}
            </h2>
            <div className="space-y-0.5">
              {group.rows.map((row) => (
                <PluginRow
                  key={row.key}
                  row={row}
                  onInstall={onInstall}
                  onOpenPlugin={onOpenPlugin}
                  onUpdate={setUpdateTargetId}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
      <ResourceInfiniteScrollSentinel
        hasMore={visible.hasMore}
        onLoadMore={visible.loadMore}
      />
      {updateDialog}
    </>
  );
}

/** The Update dialog of a list: call the setter with a plugin id, and render the node. */
function useUpdateDialog(rows: readonly PluginListRow[]) {
  const [targetId, setTargetId] = useState<string | null>(null);
  const target =
    targetId === null
      ? null
      : (rows.find((row) => row.plugin?.id === targetId)?.plugin ?? null);
  const dialog =
    target !== null ? (
      <UpdatePluginDialog
        plugin={target}
        open
        onOpenChange={(open) => {
          if (!open) setTargetId(null);
        }}
      />
    ) : null;
  return [setTargetId, dialog] as const;
}

/** Hover: the pill springs up and a glint sweeps across it once (David's pick, 2026-12-04). */
const CATEGORY_PILL_CLASSES =
  "group relative shrink-0 overflow-hidden rounded-full border px-3 py-1 text-xs transition-[scale,border-color,color] duration-300 ease-[cubic-bezier(0.34,1.56,0.64,1)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring motion-safe:hover:scale-[1.06] after:pointer-events-none after:absolute after:inset-y-0 after:-left-12 after:w-10 after:skew-x-[-20deg] after:bg-gradient-to-r after:from-transparent after:via-white/25 after:to-transparent motion-safe:hover:after:left-full motion-safe:hover:after:transition-[left] motion-safe:hover:after:duration-700 motion-safe:hover:after:ease-out";

function CategoryPill({
  label,
  count,
  selected,
  onSelect,
}: {
  label: string;
  count?: number;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      aria-label={
        count === undefined
          ? label
          : `${label}, ${count} ${count === 1 ? "plugin" : "plugins"}`
      }
      onClick={onSelect}
      className={cn(
        CATEGORY_PILL_CLASSES,
        selected
          ? "border-transparent bg-state-active font-medium text-foreground"
          : "border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground",
      )}
    >
      {label}
      {count === undefined ? null : (
        <span className="ml-1 text-subtle-foreground transition-colors duration-300 group-hover:text-muted-foreground">
          {count}
        </span>
      )}
    </button>
  );
}

/** The header of a section that stays folded until clicked: its name, how many plugins it holds, and a short note. */
function FoldButton({
  label,
  count,
  note,
  open,
  onToggle,
}: {
  label: string;
  count: number;
  note: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <span className="flex items-center gap-1.5 font-medium">
        <Icon
          name="ChevronRight"
          className={cn("size-3.5 transition-transform", open && "rotate-90")}
          aria-hidden
        />
        {label}
        <span className="font-normal text-subtle-foreground">{count}</span>
      </span>
      <span className="text-subtle-foreground">{note}</span>
    </button>
  );
}

/** The top of the front page: every plugin Cloudroom builds. The featured ones are cards, the rest a list. */
function CloudroomPlugins({
  rows,
  onInstall,
  onOpenPlugin,
}: {
  rows: readonly PluginListRow[];
  onInstall: (initial: AddPluginInitial) => void;
  onOpenPlugin: OpenPlugin;
}) {
  const [setUpdateTargetId, updateDialog] = useUpdateDialog(rows);
  if (rows.length === 0) return null;
  return (
    <section aria-label="Cloudroom plugins" className="@container space-y-2">
      <div className="px-1">
        <h2 className="text-sm font-medium text-foreground">
          Cloudroom plugins{" "}
          <span className="font-normal text-subtle-foreground">
            {rows.length}
          </span>
        </h2>
        <p className="text-xs text-muted-foreground">Built for Cloudroom.</p>
      </div>
      <PluginsFeatured
        rows={rows}
        onInstall={onInstall}
        onOpenPlugin={onOpenPlugin}
      />
      <div className="grid grid-cols-1 gap-x-4 gap-y-0.5 @3xl:grid-cols-2">
        {rows
          .filter((row) => !FEATURED_PLUGIN_IDS.has(row.pluginId))
          .map((row) => (
            <PluginRow
              key={row.key}
              row={row}
              onInstall={onInstall}
              onOpenPlugin={onOpenPlugin}
              onUpdate={setUpdateTargetId}
            />
          ))}
      </div>
      {updateDialog}
    </section>
  );
}

/** Everyone else's plugins, folded shut under Cloudroom's: fewer of them are sure to work here. Open, they are
 *  ranked most installed first, and a category pill narrows the list to that category. */
function ThirdPartyPlugins({
  groups,
  open,
  onOpenChange,
  category,
  onCategoryChange,
  onInstall,
  onOpenPlugin,
}: {
  groups: readonly PluginListGroup[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  category: string | null;
  onCategoryChange: (category: string | null) => void;
  onInstall: (initial: AddPluginInitial) => void;
  onOpenPlugin: OpenPlugin;
}) {
  const selectedGroup = groups.find((group) => group.key === category);
  const rows = useMemo(
    () =>
      popularPluginRows(
        selectedGroup?.rows ?? groups.flatMap((group) => group.rows),
      ),
    [groups, selectedGroup],
  );
  const visible = useResourceInfiniteItems(rows, {
    pageSize: PLUGIN_LIST_PAGE_SIZE,
    resetKey: category ?? "",
  });
  const [setUpdateTargetId, updateDialog] = useUpdateDialog(rows);
  return (
    <section
      aria-label="Third-party compatible"
      className="@container border-t border-border/60 pt-4"
    >
      <FoldButton
        label="Third-party compatible"
        count={groups.reduce((sum, group) => sum + group.rows.length, 0)}
        note="Not tested with Cloudroom"
        open={open}
        onToggle={() => onOpenChange(!open)}
      />
      {open ? (
        <>
          <div className="relative mt-3 pb-3">
            <div
              role="group"
              aria-label="Plugin categories"
              className="-my-1 -ml-1 flex gap-1.5 overflow-x-auto py-1 pr-16 pl-1 [scrollbar-width:none]"
            >
              <CategoryPill
                label="All"
                selected={selectedGroup === undefined}
                onSelect={() => onCategoryChange(null)}
              />
              {groups.map((group) => (
                <CategoryPill
                  key={group.key}
                  label={group.label}
                  count={group.rows.length}
                  selected={group === selectedGroup}
                  onSelect={() => onCategoryChange(group.key)}
                />
              ))}
            </div>
            <div className="pointer-events-none absolute inset-y-0 right-0 w-16 bg-gradient-to-l from-background to-transparent" />
          </div>
          <div
            className="grid grid-cols-1 gap-x-4 gap-y-0.5 @3xl:grid-cols-2"
            data-testid="plugin-list"
          >
            {visible.items.map((row, index) => (
              <PluginRow
                key={row.key}
                row={row}
                rank={index + 1}
                onInstall={onInstall}
                onOpenPlugin={onOpenPlugin}
                onUpdate={setUpdateTargetId}
              />
            ))}
          </div>
          <ResourceInfiniteScrollSentinel
            hasMore={visible.hasMore}
            onLoadMore={visible.loadMore}
          />
        </>
      ) : null}
      {updateDialog}
    </section>
  );
}

function PluginRow({
  row,
  rank,
  onInstall,
  onOpenPlugin,
  onUpdate,
}: {
  row: PluginListRow;
  /** Its place in the popularity list, which also shows the install count. */
  rank?: number;
  onInstall: (initial: AddPluginInitial) => void;
  onOpenPlugin: OpenPlugin;
  onUpdate: (pluginId: string) => void;
}) {
  const installs =
    rank === undefined
      ? undefined
      : pluginInstallCountPresentation(row.entry?.installs ?? null);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const open = () => {
    if (openButtonRef.current !== null) {
      onOpenPlugin(row.pluginId, openButtonRef.current, row.entry?.marketplace);
    }
  };
  return (
    <div
      data-testid={`plugin-row-${row.pluginId}`}
      className="group flex min-w-0 cursor-pointer items-center gap-3 rounded-lg px-3 py-2 transition-colors hover:bg-state-hover"
      onClick={(event) => {
        if ((event.target as Element).closest("button, a, [data-row-action]")) {
          return;
        }
        open();
      }}
    >
      {rank === undefined ? null : (
        <span
          aria-hidden="true"
          className="w-5 shrink-0 text-right text-xs tabular-nums text-subtle-foreground"
        >
          {rank}
        </span>
      )}
      <PluginRowIcon row={row} onStatusClick={open} />
      <div className="min-w-0 flex-1">
        <button
          ref={openButtonRef}
          type="button"
          aria-label={`Open ${row.title} details`}
          onClick={open}
          className="block max-w-full truncate rounded-sm text-left text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {row.title}
          {BY_CLOUDROOM.has(row.pluginId) ? (
            <span className="ml-2 rounded-full bg-primary/15 px-1.5 py-0.5 align-middle text-2xs font-medium text-primary">
              By Cloudroom
            </span>
          ) : null}
        </button>
        {row.description === "" ? null : (
          <p className="truncate text-xs text-muted-foreground">
            {row.description}
          </p>
        )}
      </div>
      {installs === undefined ? null : (
        <span
          aria-label={installs.accessibleLabel}
          className="flex shrink-0 items-center gap-1 text-xs tabular-nums text-subtle-foreground"
        >
          <Icon name="Download" className="size-3" aria-hidden />
          {installs.display}
        </span>
      )}
      <div
        data-row-action
        className="flex shrink-0 cursor-default items-center gap-1.5"
      >
        {row.plugin !== null ? (
          <InstalledPluginControls
            plugin={row.plugin}
            title={row.title}
            onUpdate={() => onUpdate(row.plugin?.id ?? row.pluginId)}
          />
        ) : row.entry !== null && !row.installed ? (
          <ResourceInstallControl
            accessibleLabel={`Install ${row.title}`}
            className="h-7 px-2.5 text-xs"
            onAction={() =>
              row.entry && onInstall(addPluginInitialFromEntry(row.entry))
            }
          />
        ) : null}
      </div>
    </div>
  );
}

function PluginRowIcon({
  row,
  onStatusClick,
}: {
  row: PluginListRow;
  onStatusClick: () => void;
}) {
  const signal = row.plugin === null ? null : pluginRowSignal(row.plugin);
  return (
    <span className="relative shrink-0">
      {BY_CLOUDROOM.has(row.pluginId) ? (
        <img
          src="/icon-192.png?v=room"
          alt=""
          aria-hidden="true"
          className="size-8 rounded-[22%] object-cover"
        />
      ) : LIME_CHIP.has(row.pluginId) ? (
        <span
          aria-hidden="true"
          className="grid size-8 place-items-center rounded-[22%] bg-primary text-primary-foreground"
        >
          <PluginIcon
            pluginId={row.pluginId}
            icon={row.plugin?.icon ?? null}
            compactIconUrl={row.entry?.iconUrl ?? undefined}
            className="size-4.5"
          />
        </span>
      ) : row.entry !== null ? (
        <CatalogEntryIconChip
          entry={row.entry}
          className="size-8"
          iconClassName="size-4"
        />
      ) : row.plugin !== null ? (
        <PluginLogoChip
          plugin={row.plugin}
          className="size-8"
          iconClassName="size-4"
        />
      ) : null}
      {signal?.kind === "status" ? (
        <span className="absolute -bottom-1 -right-1">
          <PluginRowSignalView
            signal={signal}
            statusPresentation="badge"
            onUpdateClick={() => {}}
            onStatusClick={onStatusClick}
          />
        </span>
      ) : null}
    </span>
  );
}

/** Always-on built-in plugins: collapsed at the bottom with no toggles so users can inspect status without disabling them. */
function BuiltInPluginsSection({
  rows,
  onInstall,
  onOpenPlugin,
}: {
  rows: readonly PluginListRow[];
  onInstall: (initial: AddPluginInitial) => void;
  onOpenPlugin: OpenPlugin;
}) {
  const [open, setOpen] = useState(false);
  const [setUpdateTargetId, updateDialog] = useUpdateDialog(rows);
  return (
    <section
      aria-label="Built into Cloudroom"
      className="@container border-t border-border/60 pt-4"
    >
      <FoldButton
        label="Built into Cloudroom"
        count={rows.length}
        note="Always on"
        open={open}
        onToggle={() => setOpen((current) => !current)}
      />
      {open ? (
        <div
          className="mt-2 grid grid-cols-1 gap-x-4 gap-y-0.5 @3xl:grid-cols-2"
          data-testid="builtin-plugin-list"
        >
          {rows.map((row) => (
            <PluginRow
              key={row.key}
              row={row}
              onInstall={onInstall}
              onOpenPlugin={onOpenPlugin}
              onUpdate={setUpdateTargetId}
            />
          ))}
        </div>
      ) : null}
      {updateDialog}
    </section>
  );
}

function InstalledPluginControls({
  plugin,
  title,
  onUpdate,
}: {
  plugin: PluginListItem;
  title: string;
  onUpdate: () => void;
}) {
  const { toggle, enabled } = usePluginEnabledToggle(plugin);
  const signal = pluginRowSignal(plugin);
  return (
    <>
      {signal?.kind === "update" ? (
        <PluginRowSignalView
          signal={signal}
          onUpdateClick={onUpdate}
          onStatusClick={() => {}}
        />
      ) : null}
      {plugin.alwaysEnabled ? (
        <span className="text-xs text-subtle-foreground">Built in</span>
      ) : (
        <Switch
          checked={enabled}
          disabled={toggle.isPending}
          onCheckedChange={(next) => toggle.mutate(next)}
          aria-label={`${enabled ? "Disable" : "Enable"} ${title}`}
        />
      )}
    </>
  );
}
