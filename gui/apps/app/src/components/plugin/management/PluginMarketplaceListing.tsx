import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
  type CarouselApi,
} from "@cloudroom/shared-ui/carousel";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  ResourceDefinitionSection,
  ResourceListPanel,
  ResourceRow,
  ResourceRowDetailChevron,
} from "@cloudroom/shared-ui/resource-list";
import type { PluginCatalogSearchEntry } from "@/hooks/queries/plugin-catalog-queries";
import { PluginAuthorAvatar } from "./PluginAuthorAvatar";
import { PluginAuthorLink } from "./PluginAuthorLink";
import { PluginOverviewMarkdown } from "./PluginOverviewMarkdown";
import {
  entriesByMarketplaceAuthor,
  pluginAuthorGithub,
  pluginImprovedByCloudroom,
  pluginMarketplaceAuthorKey,
} from "./plugin-marketplace-author";
import {
  CatalogEntryIconChip,
  formatUrlLabel,
  PluginCategoryLabel,
} from "./plugin-ui";

const MAX_SCREENSHOT_HEIGHT = 420;
const RELATED_PLUGINS_LIMIT = 4;

const UNDERLINE_LINK_CLASS =
  "rounded-sm underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function useCarouselSelection(api: CarouselApi | undefined): number {
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    if (!api) return;
    const update = () => setSelectedIndex(api.selectedScrollSnap());
    update();
    api.on("select", update);
    api.on("reInit", update);
    return () => {
      api.off("select", update);
      api.off("reInit", update);
    };
  }, [api]);

  return selectedIndex;
}

function SlideProgressDots({
  activeIndex,
  urls,
}: {
  activeIndex: number;
  urls: readonly string[];
}) {
  return (
    <div
      aria-label={`Screenshot ${activeIndex + 1} of ${urls.length}`}
      className="flex justify-center gap-1.5"
      role="status"
    >
      {urls.map((url, index) => (
        <span
          aria-hidden
          className={cn(
            "h-1 rounded-full transition-[width,background-color]",
            index === activeIndex ? "w-4 bg-foreground/70" : "w-2 bg-border",
          )}
          key={url}
        />
      ))}
    </div>
  );
}

function ScreenshotGallery({ entry }: { entry: PluginCatalogSearchEntry }) {
  const [api, setApi] = useState<CarouselApi>();
  const activeIndex = useCarouselSelection(api);

  if (entry.screenshots.length === 0) return null;
  const hasMultiple = entry.screenshots.length > 1;

  return (
    <>
      <Carousel
        aria-label={`${entry.displayName} screenshots`}
        className={cn("w-full", hasMultiple && "px-11")}
        opts={{ align: "start", containScroll: "trimSnaps" }}
        setApi={setApi}
      >
        <CarouselContent
          className="-ml-3 items-center"
          style={{ minHeight: `${MAX_SCREENSHOT_HEIGHT}px` }}
        >
          {entry.screenshots.map((url, index) => (
            <CarouselItem className="basis-auto pl-3" key={url}>
              <img
                alt={`${entry.displayName} screenshot ${index + 1}`}
                className="h-auto w-auto rounded-md border border-border object-contain"
                loading="lazy"
                referrerPolicy="no-referrer"
                src={url}
                style={{
                  maxHeight: `${MAX_SCREENSHOT_HEIGHT}px`,
                  maxWidth: `${MAX_SCREENSHOT_HEIGHT * 2}px`,
                }}
              />
            </CarouselItem>
          ))}
        </CarouselContent>
        {hasMultiple ? (
          <>
            <CarouselPrevious className="left-0 size-8" />
            <CarouselNext className="right-0 size-8" />
          </>
        ) : null}
      </Carousel>
      {hasMultiple ? (
        <SlideProgressDots activeIndex={activeIndex} urls={entry.screenshots} />
      ) : null}
    </>
  );
}

function buildDetailFacts(
  entry: PluginCatalogSearchEntry,
): { label: string; content: ReactNode }[] {
  const facts: { label: string; content: ReactNode }[] = [];

  if (entry.publishedAt && !Number.isNaN(Date.parse(entry.publishedAt))) {
    facts.push({
      content: (
        <time dateTime={entry.publishedAt}>
          {new Date(entry.publishedAt).toLocaleDateString(undefined, {
            day: "numeric",
            month: "short",
            year: "numeric",
          })}
        </time>
      ),
      label: "Listed",
    });
  }

  if (entry.author !== null && pluginImprovedByCloudroom(entry)) {
    const creator = entry.author.url ? (
      <a
        className={UNDERLINE_LINK_CLASS}
        href={entry.author.url}
        rel="noreferrer"
        target="_blank"
      >
        {entry.author.name}
      </a>
    ) : (
      entry.author.name
    );
    facts.push(
      { content: creator, label: "Created by" },
      { content: "Cloudroom", label: "Improved by" },
    );
  }

  facts.push({ content: entry.marketplaceDisplayName, label: "Marketplace" });
  return facts;
}

export function PluginMarketplaceHeaderMetadata({
  entry,
}: {
  entry: PluginCatalogSearchEntry;
}) {
  if (!entry.author) return null;
  if (pluginImprovedByCloudroom(entry)) {
    return (
      <span className="text-xs text-subtle-foreground">Official plugin</span>
    );
  }

  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <PluginAuthorAvatar
        github={pluginAuthorGithub(entry.author)}
        name={entry.author.name}
        size="detail"
      />
      <span className="min-w-0">
        By{" "}
        <PluginAuthorLink className={UNDERLINE_LINK_CLASS} entry={entry}>
          {entry.author.name}
        </PluginAuthorLink>
      </span>
    </span>
  );
}

export function PluginMarketplaceCategoryPill({
  entry,
}: {
  entry: PluginCatalogSearchEntry;
}) {
  return entry.category === undefined ? null : (
    <PluginCategoryLabel categoryId={entry.categoryId} label={entry.category} />
  );
}

export function PluginMarketplaceListingSections({
  entry,
  lead = true,
}: {
  entry: PluginCatalogSearchEntry;
  lead?: boolean;
}) {
  const showOverviewBlock =
    lead || entry.screenshots.length > 0 || entry.overview !== undefined;
  const facts = buildDetailFacts(entry);

  return (
    <>
      {showOverviewBlock ? (
        <section className="space-y-6" data-resource-detail-section="overview">
          <ScreenshotGallery entry={entry} />
          <div className="space-y-3">
            {lead ? (
              <p
                className="max-w-prose text-base leading-relaxed text-foreground"
                data-plugin-summary=""
              >
                {entry.description}
              </p>
            ) : null}
            {entry.overview !== undefined ? (
              <>
                {lead ? <hr className="border-t border-border" /> : null}
                <h2 className="text-sm font-medium text-foreground">
                  Overview
                </h2>
                <PluginOverviewMarkdown markdown={entry.overview} />
              </>
            ) : null}
          </div>
        </section>
      ) : null}
      {entry.repositoryUrl ? (
        <ResourceDefinitionSection label="Source">
          <a
            className={cn(
              "inline-flex max-w-full items-center gap-1.5 text-sm text-muted-foreground",
              UNDERLINE_LINK_CLASS,
            )}
            href={entry.repositoryUrl}
            rel="noreferrer"
            target="_blank"
          >
            <span className="truncate">
              {formatUrlLabel(entry.repositoryUrl)}
            </span>
            <Icon
              aria-hidden
              className="size-3.5 shrink-0"
              name="ExternalLink"
            />
            <span className="sr-only">Opens in a new tab</span>
          </a>
        </ResourceDefinitionSection>
      ) : null}
      <ResourceDefinitionSection label="Details">
        <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
          {facts.map((fact) => (
            <div className="min-w-0 space-y-1" key={fact.label}>
              <dt className="text-2xs font-medium text-subtle-foreground">
                {fact.label}
              </dt>
              <dd className="min-w-0 text-xs text-muted-foreground">
                {fact.content}
              </dd>
            </div>
          ))}
        </dl>
      </ResourceDefinitionSection>
    </>
  );
}

export function PluginMoreFromAuthorSection({
  entry,
  catalogEntries,
  onOpenPlugin,
}: {
  entry: PluginCatalogSearchEntry;
  catalogEntries: readonly PluginCatalogSearchEntry[];
  onOpenPlugin: (pluginId: string, marketplace?: string) => void;
}) {
  const authorKey = pluginMarketplaceAuthorKey(entry);
  const related = useMemo(() => {
    if (authorKey === null) return [];
    return entriesByMarketplaceAuthor(catalogEntries, authorKey)
      .filter(
        (candidate) =>
          candidate.compatible &&
          (candidate.marketplace !== entry.marketplace ||
            candidate.entryId !== entry.entryId),
      )
      .sort(
        (left, right) =>
          left.displayName.localeCompare(right.displayName) ||
          left.entryId.localeCompare(right.entryId),
      )
      .slice(0, RELATED_PLUGINS_LIMIT);
  }, [authorKey, catalogEntries, entry.entryId, entry.marketplace]);

  if (related.length === 0) return null;

  return (
    <ResourceDefinitionSection label="More from this author">
      <ResourceListPanel className="border-0 bg-surface-recessed py-0">
        {related.map((item) => (
          <ResourceRow
            description={item.description || undefined}
            key={`${item.marketplace}/${item.entryId}`}
            leading={<CatalogEntryIconChip entry={item} />}
            onOpen={() => onOpenPlugin(item.pluginId, item.marketplace)}
            openLabel={`Open ${item.displayName} details`}
            title={item.displayName}
            trailingVisual={<ResourceRowDetailChevron />}
          />
        ))}
      </ResourceListPanel>
    </ResourceDefinitionSection>
  );
}
