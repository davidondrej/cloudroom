import { useMemo } from "react";
import { Link } from "react-router";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  ResourceCollectionViewport,
  ResourceListState,
  ResourceToolbar,
} from "@cloudroom/shared-ui/resource-list";
import {
  usePluginCatalogSearch,
  type PluginCatalogSearchEntry,
} from "@/hooks/queries/plugin-catalog-queries";
import { usePluginList } from "@/hooks/queries/plugin-settings-queries";
import { getPluginsRoutePath } from "@cloudroom/client-core";
import type { AddPluginInitial } from "./AddPluginDialog";
import {
  PLUGINS_LIST_BAND_CLASSES,
  PLUGINS_LIST_SCROLL_CONTENT_CLASS,
  PluginRowGroups,
  usePluginSearchQuery,
  type OpenPlugin,
} from "./BrowsePluginsTab";
import { PluginAuthorAvatar } from "./PluginAuthorAvatar";
import {
  filterPluginRows,
  groupPluginRows,
  pluginListRows,
} from "./plugin-browse-discovery";
import {
  entriesByMarketplaceAuthor,
  pluginAuthorGithub,
} from "./plugin-marketplace-author";
import { formatUrlLabel } from "./plugin-ui";

function pickCanonicalAuthor(
  entries: readonly PluginCatalogSearchEntry[],
): PluginCatalogSearchEntry["author"] {
  const frequencyByName = new Map<string, number>();
  for (const item of entries) {
    if (!item.author) continue;
    frequencyByName.set(
      item.author.name,
      (frequencyByName.get(item.author.name) ?? 0) + 1,
    );
  }

  let best: PluginCatalogSearchEntry["author"] = null;
  let bestCount = 0;

  for (const item of entries) {
    const candidate = item.author;
    if (!candidate) continue;
    const count = frequencyByName.get(candidate.name) ?? 0;
    const beatsBest =
      best === null ||
      count > bestCount ||
      (count === bestCount && candidate.name.length > best.name.length);
    if (beatsBest) {
      best = candidate;
      bestCount = count;
    }
  }

  return best;
}

function buildBrowseReturnSearch(
  currentParams: URLSearchParams,
  queryText: string,
): string {
  const next = new URLSearchParams(currentParams);
  next.delete("author");
  if (queryText.length > 0) next.set("query", queryText);
  else next.delete("query");
  const serialized = next.toString();
  return serialized.length > 0 ? `?${serialized}` : "";
}

export function PluginAuthorPage({
  authorKey,
  onInstall,
  onOpenPlugin,
}: {
  authorKey: string;
  onInstall: (initial: AddPluginInitial) => void;
  onOpenPlugin: OpenPlugin;
}) {
  const { searchParams, inputQuery, deferredQuery, onQueryChange, flushQuery } =
    usePluginSearchQuery();
  const catalogQuery = usePluginCatalogSearch("", { enabled: true });
  const installedQuery = usePluginList({ enabled: true });

  const authorEntries = useMemo(() => {
    const compatible = (catalogQuery.data?.entries ?? []).filter(
      (entry) => entry.compatible,
    );
    return entriesByMarketplaceAuthor(compatible, authorKey);
  }, [authorKey, catalogQuery.data?.entries]);

  const author = useMemo(
    () => pickCanonicalAuthor(authorEntries),
    [authorEntries],
  );

  const rowItems = useMemo(
    () =>
      pluginListRows(authorEntries, installedQuery.data?.plugins ?? []).filter(
        (row) => row.entry !== null,
      ),
    [authorEntries, installedQuery.data?.plugins],
  );

  const groupedRows = useMemo(
    () => groupPluginRows(filterPluginRows(rowItems, "all", deferredQuery)),
    [deferredQuery, rowItems],
  );

  const backSearch = buildBrowseReturnSearch(searchParams, inputQuery);
  const openPluginWithFlush: OpenPlugin = (pluginId, trigger, marketplace) => {
    onOpenPlugin(pluginId, trigger, marketplace, flushQuery());
  };

  let bodySection;
  if (catalogQuery.isPending) {
    bodySection = (
      <ResourceListState state="loading" message="Loading author" />
    );
  } else if (catalogQuery.isError && authorEntries.length === 0) {
    bodySection = (
      <ResourceListState
        state="error"
        message="The author catalog is not available."
        onRetry={() => void catalogQuery.refetch()}
      />
    );
  } else if (author === null) {
    bodySection = (
      <ResourceListState state="empty" message="Author not found." />
    );
  } else {
    bodySection = (
      <section className="space-y-6">
        <ResourceToolbar
          soft
          searchValue={inputQuery}
          searchPlaceholder="Search plugins"
          onSearchChange={onQueryChange}
          onSearchBlur={flushQuery}
        />
        {catalogQuery.isError ? (
          <p className="text-xs text-warning-text" role="status">
            The latest search failed. The page shows saved catalog results.
          </p>
        ) : null}
        {groupedRows.length === 0 ? (
          <ResourceListState
            state="empty"
            message="No plugins match this search."
          />
        ) : (
          <PluginRowGroups
            groups={groupedRows}
            resetKey={`${authorKey}:${deferredQuery}`}
            onInstall={onInstall}
            onOpenPlugin={openPluginWithFlush}
          />
        )}
      </section>
    );
  }

  return (
    <ResourceCollectionViewport
      scrollId="plugin-author-results"
      contentClassName={PLUGINS_LIST_SCROLL_CONTENT_CLASS}
    >
      <div className={cn("space-y-6 pb-8", PLUGINS_LIST_BAND_CLASSES)}>
        <div className="space-y-2">
          <Link
            to={{ pathname: getPluginsRoutePath(), search: backSearch }}
            className="-ml-1 inline-flex items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Icon name="ChevronLeft" className="size-3" aria-hidden />
            Browse plugins
          </Link>
          {author ? (
            <div className="flex items-center gap-3">
              <PluginAuthorAvatar
                name={author.name}
                github={pluginAuthorGithub(author)}
                size="page"
              />
              <div className="min-w-0 space-y-1">
                <h1 className="flex flex-wrap items-center gap-2 text-xl font-semibold text-foreground">
                  <span>{author.name}</span>
                  <span className="rounded-md bg-muted px-2 py-1 text-2xs font-medium tabular-nums text-subtle-foreground">
                    {authorEntries.length.toLocaleString()}{" "}
                    {authorEntries.length === 1 ? "plugin" : "plugins"}
                  </span>
                </h1>
                {author.url ? (
                  <a
                    href={author.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded-sm text-xs text-subtle-foreground underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {formatUrlLabel(author.url)}
                    <Icon name="ExternalLink" className="size-3" aria-hidden />
                    <span className="sr-only">Opens in a new tab</span>
                  </a>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        {bodySection}
      </div>
    </ResourceCollectionViewport>
  );
}
