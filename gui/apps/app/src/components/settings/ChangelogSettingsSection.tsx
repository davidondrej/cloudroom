import { useQuery } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";

export const CHANGELOG_PAGE_URL = "https://www.cloudroom.dev/changelog";
const CHANGELOG_JSON_FEED_URL = "https://www.cloudroom.dev/changelog/feed.json";
const CHANGELOG_MARKDOWN_FEED_URL = "https://www.cloudroom.dev/changelog/feed";
const CHANGELOG_STALE_TIME_MS = 5 * 60_000;

export interface ChangelogReleaseStats {
  prs: number;
  commits: number;
  added: number;
  removed: number;
}

export interface ChangelogRelease {
  version: string;
  date: string;
  title: string;
  notes: string[];
  url: string | null;
  stats?: ChangelogReleaseStats;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseReleaseStats(value: unknown): ChangelogReleaseStats | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    !isNonNegativeNumber(candidate.prs) ||
    !isNonNegativeNumber(candidate.commits) ||
    !isNonNegativeNumber(candidate.added) ||
    !isNonNegativeNumber(candidate.removed)
  ) {
    return undefined;
  }
  return {
    prs: candidate.prs,
    commits: candidate.commits,
    added: candidate.added,
    removed: candidate.removed,
  };
}

function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function parseChangelogJson(raw: unknown): ChangelogRelease[] {
  if (!Array.isArray(raw)) return [];
  const parsed: ChangelogRelease[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.version !== "string" ||
      candidate.version.trim() === "" ||
      typeof candidate.date !== "string" ||
      typeof candidate.title !== "string" ||
      !Array.isArray(candidate.notes)
    ) {
      continue;
    }
    const notes = candidate.notes.filter(
      (note): note is string => typeof note === "string" && note.trim() !== "",
    );
    if (notes.length === 0) continue;
    parsed.push({
      version: candidate.version.trim(),
      date: candidate.date.trim(),
      title: candidate.title.trim(),
      notes,
      url: safeHttpsUrl(candidate.url),
      stats: parseReleaseStats(candidate.stats),
    });
  }
  return parsed;
}

// Fallback parser for /changelog/feed Markdown if feed.json is not deployed yet.
export function parseChangelogMarkdown(markdown: string): ChangelogRelease[] {
  const releases: ChangelogRelease[] = [];
  let current: ChangelogRelease | null = null;

  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.trimEnd();
    if (line.startsWith("## ") && !line.startsWith("### ")) {
      current = {
        version: line.slice(3).trim(),
        date: "",
        title: "",
        notes: [],
        url: null,
      };
      releases.push(current);
      continue;
    }
    if (current === null || line.startsWith("### ") || line.trim() === "") {
      continue;
    }
    if (line.startsWith("- ")) {
      current.notes.push(line.slice(2).trim());
      continue;
    }
    if (line.startsWith("  ") && current.notes.length > 0) {
      current.notes[current.notes.length - 1] += ` ${line.trim()}`;
      continue;
    }
    if (current.title === "") {
      const match = /^(.*)\s+\((\d{4}-\d{2}-\d{2})\)$/.exec(line.trim());
      if (match) {
        current.title = match[1]!.trim();
        current.date = match[2]!;
      } else {
        current.title = line.trim();
      }
    }
  }

  return releases.filter(
    (entry) => entry.version !== "" && entry.notes.length > 0,
  );
}

export async function fetchChangelogReleases(
  signal?: AbortSignal,
): Promise<ChangelogRelease[]> {
  try {
    const jsonResponse = await fetch(CHANGELOG_JSON_FEED_URL, { signal });
    if (jsonResponse.ok) {
      const releases = parseChangelogJson(await jsonResponse.json());
      if (releases.length > 0) return releases;
    }
  } catch (error) {
    if (signal?.aborted) throw error;
  }

  const mdResponse = await fetch(CHANGELOG_MARKDOWN_FEED_URL, { signal });
  if (!mdResponse.ok) {
    throw new Error(`Changelog request failed (${mdResponse.status})`);
  }
  const releases = parseChangelogMarkdown(await mdResponse.text());
  if (releases.length === 0) {
    throw new Error("The changelog has no releases");
  }
  return releases;
}

// Always UTC so release times match cloudroom.dev/changelog (ADR 20261103-230651).
function formatUtcReleaseDate(date: string): string {
  if (!date) return "";
  const hasTime = date.includes("T");
  const at = new Date(hasTime ? date : `${date}T00:00:00Z`);
  if (Number.isNaN(at.getTime())) return date;
  const day = at.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  if (!hasTime) return day;
  const time = at.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  });
  return `${day} · ${time}`;
}

const formatCount = (n: number) => n.toLocaleString("en-US");

function ChangelogLoadingState() {
  return (
    <div aria-busy="true" aria-label="Loading changelog">
      {[0, 1].map((row) => (
        <div
          key={row}
          className={cn(
            "grid grid-cols-1 gap-6 md:grid-cols-[240px_minmax(0,1fr)] md:gap-14",
            row === 0 ? "pt-4 pb-12" : "border-t border-border py-12",
          )}
        >
          <div className="space-y-4">
            <Skeleton className="h-24 w-44" />
            <Skeleton className="h-3.5 w-40" />
            <div className="max-w-[220px] space-y-2 pt-2">
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-full" />
            </div>
          </div>
          <div className="space-y-4 pt-1">
            <Skeleton className="h-8 w-80 max-w-full" />
            <Skeleton className="h-3.5 w-32" />
            <div className="space-y-3 pt-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function ReleaseRow({
  release,
  isFirst,
}: {
  release: ChangelogRelease;
  isFirst: boolean;
}) {
  const dateLabel = formatUtcReleaseDate(release.date);
  const { stats } = release;

  return (
    <article
      className={cn(
        "grid grid-cols-1 gap-6 md:grid-cols-[240px_minmax(0,1fr)] md:gap-14",
        isFirst ? "pt-4 pb-12" : "border-t border-border py-12",
      )}
    >
      <div>
        <p
          className={cn(
            "m-0 text-[84px] font-bold leading-[0.85] tracking-[-5px] tabular-nums md:text-[112px] md:tracking-[-7px]",
            isFirst && "text-foreground dark:text-primary",
          )}
          style={
            isFirst
              ? undefined
              : {
                  color: "var(--background)",
                  WebkitTextStroke:
                    "2.5px color-mix(in oklab, var(--foreground) 24%, transparent)",
                  paintOrder: "stroke fill",
                }
          }
        >
          <span className="sr-only">Version </span>
          {release.version}
        </p>

        {dateLabel ? (
          <time
            dateTime={release.date}
            className="mt-4 block text-xs uppercase tracking-[0.5px] text-muted-foreground tabular-nums md:mt-[18px]"
          >
            {dateLabel}
          </time>
        ) : null}

        {stats ? (
          <dl className="mt-5 max-w-[220px] border-t border-border md:mt-6">
            {stats.prs > 0 ? (
              <div className="flex items-baseline justify-between gap-3 border-b border-border py-[7px]">
                <dt className="text-[11.5px] uppercase tracking-[0.5px] text-muted-foreground">
                  PRs merged
                </dt>
                <dd className="m-0 whitespace-nowrap text-[13.5px] font-medium text-foreground/85 tabular-nums">
                  {formatCount(stats.prs)}
                </dd>
              </div>
            ) : null}
            <div className="flex items-baseline justify-between gap-3 border-b border-border py-[7px]">
              <dt className="text-[11.5px] uppercase tracking-[0.5px] text-muted-foreground">
                Commits
              </dt>
              <dd className="m-0 whitespace-nowrap text-[13.5px] font-medium text-foreground/85 tabular-nums">
                {formatCount(stats.commits)}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3 border-b border-border py-[7px]">
              <dt className="text-[11.5px] uppercase tracking-[0.5px] text-muted-foreground">
                Lines
              </dt>
              <dd className="m-0 whitespace-nowrap text-[13.5px] font-medium tabular-nums">
                <span className="text-diff-added dark:text-primary">
                  +{formatCount(stats.added)}
                </span>
                <span className="ml-1.5 text-diff-removed">
                  −{formatCount(stats.removed)}
                </span>
              </dd>
            </div>
          </dl>
        ) : null}
      </div>

      <div className="min-w-0 pt-1">
        {release.title ? (
          <h2 className="m-0 text-2xl font-semibold leading-[1.12] tracking-[-0.035em] text-foreground md:text-[32px]">
            {release.title}
          </h2>
        ) : null}

        {stats && stats.prs > release.notes.length ? (
          <p className="mt-5 -mb-2.5 text-xs uppercase tracking-[0.5px] text-muted-foreground">
            Top {release.notes.length} of {formatCount(stats.prs)} changes
          </p>
        ) : null}

        <ol className="mt-5 list-none border-t border-border p-0">
          {release.notes.map((note, index) => (
            <li
              key={`${release.version}-${index}`}
              className="flex gap-4 border-b border-border py-3 text-[14.5px] leading-[1.55] text-foreground/86 [overflow-wrap:anywhere]"
            >
              <span
                aria-hidden
                className="shrink-0 pt-0.5 text-[12.5px] text-muted-foreground/55 tabular-nums"
              >
                {String(index + 1).padStart(2, "0")}
              </span>
              <span>{note}</span>
            </li>
          ))}
        </ol>

        {release.url ? (
          <a
            href={release.url}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-[18px] inline-block text-[13px] text-foreground underline-offset-4 hover:underline dark:text-primary"
            onClick={(event) => {
              event.preventDefault();
              openUrlInExternalBrowser(release.url!);
            }}
          >
            Full release on GitHub ↗
          </a>
        ) : null}
      </div>
    </article>
  );
}

export function ChangelogSettingsSection() {
  const query = useQuery({
    queryKey: ["settings", "changelog", "releases"],
    queryFn: ({ signal }) => fetchChangelogReleases(signal),
    retry: false,
    staleTime: CHANGELOG_STALE_TIME_MS,
  });

  if (query.isPending) {
    return <ChangelogLoadingState />;
  }

  if (query.isError || !query.data || query.data.length === 0) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface-recessed px-4 py-4 text-sm">
        <p className="text-muted-foreground">
          Couldn&apos;t load the changelog right now.
        </p>
        <div className="flex items-center gap-3">
          <a
            href={CHANGELOG_PAGE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-foreground underline-offset-4 hover:underline dark:text-primary"
            onClick={(event) => {
              event.preventDefault();
              openUrlInExternalBrowser(CHANGELOG_PAGE_URL);
            }}
          >
            cloudroom.dev/changelog ↗
          </a>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={() => void query.refetch()}
          >
            Retry
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="pb-12">
      {query.data.map((release, index) => (
        <ReleaseRow
          key={release.version}
          release={release}
          isFirst={index === 0}
        />
      ))}
    </div>
  );
}
