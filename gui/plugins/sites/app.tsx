import { useCallback, useEffect, useState, type ReactNode } from "react";
import { definePluginApp, experimental_copyToClipboard as copy, useRoomNavigate, useRpc } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { SOFT_CONTROL_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { ConfirmDialog, ConfirmDialogContent } from "@cloudroom/shared-ui/confirm-dialog";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { ResourceOverflowMenu, ResourceRow, ResourceStatus } from "@cloudroom/shared-ui/resource-list";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { toast } from "sonner";
import type { Half, rpcContract, Site, View } from "./server.js";

const PAGE = 100;
const say = (error: unknown) => (error instanceof Error ? error.message : String(error));
const day = (at: string) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
/** Like the website: 1 GB is 1,000 MB. */
function size(bytes: number): string {
  let unit = 0;
  for (; bytes >= 1000 && unit < 4; unit++) bytes /= 1000;
  return `${bytes.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${["B", "KB", "MB", "GB", "TB"][unit]}`;
}
const STATUS: Record<Exclude<Site["status"], "active">, string> = {
  grace: "Pauses or turns private soon: it needs credits, and a paid plan to be public",
  paused: "Paused: out of credits",
  killed: "Turned off by Cloudroom",
};

// Soft gray cards with no lines around them, and no lime (David, 2026-12-20).
const SOFT_BUTTON = cn("shrink-0 gap-1.5 hover:bg-foreground/17", SOFT_CONTROL_CLASS);
/** Room for a Tile. The line below a row starts where its name does. */
const ROW = "relative grid-cols-[2rem_minmax(0,1fr)_auto] py-2.5 pr-3 pl-3.5 hover:bg-foreground/4 after:absolute after:right-0 after:bottom-0 after:left-14.5 after:h-px after:bg-foreground/7 last:after:hidden [&>span:first-child]:size-8";

const Tile = ({ icon, className = "text-foreground/85" }: { icon: IconName; className?: string }) => (
  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-foreground/7">
    <Icon name={icon} className={cn("size-4", className)} aria-hidden />
  </span>
);

/** Fixed widths, so both line up from row to row. A narrow pane keeps its room for the name. */
const Meta = ({ text, bright, at }: { text: string; bright?: boolean; at: string }) => (
  <span className="mr-2 flex text-xs tabular-nums text-subtle-foreground">
    <span className={cn("w-18", bright && "text-foreground")}>{text}</span>
    <span className="w-14 text-right whitespace-nowrap @max-md:hidden">{day(at)}</span>
  </span>
);

/** Says why there are no rows. */
const Note = ({ role, icon, title, text, children }: { role: "status" | "alert"; icon: IconName; title: string; text?: string; children?: ReactNode }) => (
  <div role={role} className="flex items-center gap-3 py-3 pr-3 pl-3.5">
    <Tile icon={icon} className="text-subtle-foreground" />
    <div className="min-w-0 flex-1">
      <p className="text-sm font-medium text-foreground">{title}</p>
      {text && <p className="mt-0.5 text-xs text-subtle-foreground">{text}</p>}
    </div>
    {children}
  </div>
);

/** A title, what it costs, a button that starts a chat, and the rows, or why there are none. */
function Section<T>({ title, icon, half, add, empty, row, onRetry }: {
  title: string;
  icon: IconName;
  half: Half<T> | null;
  add: { label: string; prompt: string };
  empty: string;
  row: (item: T) => ReactNode;
  onRetry: () => void;
}) {
  const navigate = useRoomNavigate();
  const [shown, setShown] = useState(PAGE);
  const items = half?.items ?? [];
  return (
    <section className="@container space-y-3">
      <div className="flex min-h-8 items-center gap-4">
        <h2 className="flex shrink-0 items-baseline gap-2 text-base font-semibold text-foreground">
          {title}
          {items.length > 0 && <span className="text-xs font-normal tabular-nums text-subtle-foreground">{items.length.toLocaleString()}</span>}
        </h2>
        <span className="min-w-0 flex-1 truncate text-right text-xs text-subtle-foreground">{half?.cost?.replace(/\.$/, "")}</span>
        <Button type="button" size="sm" variant="ghost" className={SOFT_BUTTON}
          onClick={() => navigate.toCompose({ initialPrompt: add.prompt, focusPrompt: true })}>
          <Icon name="Plus" className="size-3.5" aria-hidden />
          {add.label}
        </Button>
      </div>
      <div className="overflow-hidden rounded-xl bg-sidebar shadow-message">
        {half === null ? (
          <div role="status">
            <span className="sr-only">Loading {title.toLowerCase()}</span>
            {[0, 1].map((key) => (
              <div key={key} className="flex items-center gap-3 py-2.5 pr-3 pl-3.5">
                <Skeleton className="size-8 rounded-lg bg-foreground/7" />
                <Skeleton className="h-3.5 w-56 bg-foreground/7" />
              </div>
            ))}
          </div>
        ) : half.error !== null ? (
          <Note role="alert" icon="AlertTriangle" title={half.error}>
            <Button type="button" size="sm" variant="ghost" className={SOFT_BUTTON} onClick={onRetry}>Retry</Button>
          </Note>
        ) : items.length === 0 ? <Note role="status" icon={icon} title={`No ${title.toLowerCase()} yet`} text={empty} />
          : items.slice(0, shown).map(row)}
      </div>
      {items.length > shown && (
        <Button type="button" size="sm" variant="ghost" className={SOFT_BUTTON} onClick={() => setShown(shown + PAGE)}>
          Show more ({(items.length - shown).toLocaleString()})
        </Button>
      )}
    </section>
  );
}

function SitesPage() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const [view, setView] = useState<View | null>(null);
  const [asking, setAsking] = useState<{ title: string; text: string; run: () => Promise<unknown> } | null>(null);
  const load = useCallback(
    () => rpc.call("view", null).then(setView, (error: unknown) => {
      const half = { items: [], cost: null, error: say(error) };
      setView({ sites: half, files: half });
    }),
    [rpc],
  );
  useEffect(() => { void load(); }, [load]);
  const act = (done: string | null, run: () => Promise<unknown>) =>
    void run().then(() => { if (done) toast.success(done); }, (error: unknown) => toast.error(say(error))).then(load);
  const copyLink = async (url: string, done: string) => {
    if (await copy({ text: url })) toast.success(done);
    else toast.error("The link could not be copied.");
  };
  const withLink = (key: string, use: (url: string) => unknown) =>
    void rpc.call("fileLink", { key }).then(({ url }) => use(url)).catch((error: unknown) => toast.error(say(error)));

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-9 px-4 pt-4 pb-10 md:px-10">
        <Section title="Sites" icon="Globe" half={view?.sites ?? null} onRetry={() => void load()}
          add={{ label: "New site", prompt: "Deploy this project as a private site on cloudroom.page." }}
          empty={"Ask any agent to “deploy this site”, and it goes online at your-name.cloudroom.page."}
          row={(site) => {
            const isPublic = site.visibility === "public";
            const isApp = site.target === "metal";
            const tierLabel = site.tier ? ({ s256: "256m", s512: "512m", s1024: "1g", s2048: "2g", s4096: "4g" }[site.tier] ?? site.tier) : null;
            const runtimeLabel = site.runtime && site.runtime !== "unknown" ? site.runtime[0]!.toUpperCase() + site.runtime.slice(1) : null;
            const appMeta = [tierLabel, runtimeLabel, site.sleepMinutes === 0 ? "Always on" : null].filter(Boolean).join(" · ");
            return (
              <ResourceRow key={site.slug} className={ROW} leading={<Tile icon="Globe" />}
                title={<>{site.slug}<span className="font-normal text-subtle-foreground">.cloudroom.page</span></>}
                description={site.status === "active" ? (isApp ? (appMeta ? `Full-stack · ${appMeta}` : "Full-stack") : undefined) : (
                  <span className="flex"><ResourceStatus tone={site.status === "killed" ? "error" : "warning"}>{STATUS[site.status]}</ResourceStatus></span>
                )}
                openLabel={`Open ${site.slug}`} onOpen={() => navigate.openUrl(site.url)}
                trailingMeta={<Meta text={isPublic ? "Public" : "Private"} bright={isPublic} at={site.updatedAt} />}
                persistentActions={
                  <ResourceOverflowMenu label={`${site.slug} options`} items={[
                    { label: "Open", icon: "ArrowUpRight", onSelect: () => navigate.openUrl(site.url) },
                    { label: "Copy link", icon: "Link", onSelect: () => void copyLink(site.url, "Link copied") },
                    ...(!isPublic ? [{ label: "Copy private share link", icon: "UserRoundPlus", onSelect: () => void rpc.call("shareLink", { slug: site.slug }).then(({ shareUrl }) => copyLink(shareUrl, "Private share link copied"), (error: unknown) => toast.error(say(error))) }] : []),
                    { label: isPublic ? "Make private" : "Make public", icon: isPublic ? "Lock" : "Globe",
                      onSelect: () => act(isPublic ? "Only you and invited viewers can open it now." : "Anyone with the link can open it now.", () => rpc.call("setVisibility", { slug: site.slug, visibility: isPublic ? "private" : "public" })) },
                    { kind: "separator" },
                    { label: "Delete", icon: "Trash2", tone: "destructive",
                      onSelect: () => setAsking({ title: `Delete ${site.slug}?`, text: isApp ? "The app goes offline and its files, database, and backups are deleted. This can't be undone." : "The site goes offline and its files are deleted. This can't be undone.", run: () => rpc.call("deleteSite", { slug: site.slug }) }) },
                  ]} />
                } />
            );
          }} />
        <Section title="Files" icon="File" half={view?.files ?? null} onRetry={() => void load()}
          add={{ label: "Add file", prompt: "Store this file in my Cloudroom storage: " }}
          empty={"Ask any agent to “store this file”. It stays after the thread is gone, and any thread can use it."}
          row={(file) => (
            <ResourceRow key={file.key} className={ROW} leading={<Tile icon="File" />} title={file.key} openLabel={`Open ${file.key}`}
              onOpen={() => withLink(file.key, (url) => navigate.openUrl(url))}
              trailingMeta={<Meta text={size(file.size)} at={file.modified_at} />}
              persistentActions={
                <ResourceOverflowMenu label={`${file.key} options`} items={[
                  { label: "Open", icon: "ArrowUpRight", onSelect: () => withLink(file.key, (url) => navigate.openUrl(url)) },
                  { label: "Copy link for 1 hour", icon: "Link", onSelect: () => withLink(file.key, (url) => copyLink(url, "Link copied. It works for an hour.")) },
                  { kind: "separator" },
                  { label: "Delete", icon: "Trash2", tone: "destructive",
                    onSelect: () => setAsking({ title: `Delete ${file.key}?`, text: "The file is gone for every thread. This can't be undone.", run: () => rpc.call("deleteFile", { key: file.key }) }) },
                ]} />
              } />
          )} />
      </div>
      <ConfirmDialog open={asking !== null} onOpenChange={(open) => { if (!open) setAsking(null); }}>
        {asking && <ConfirmDialogContent title={asking.title} description={asking.text} confirmLabel="Delete"
          onConfirm={() => { act("Deleted", asking.run); setAsking(null); }} />}
      </ConfirmDialog>
    </div>
  );
}

export default definePluginApp((app) => {
  // The app shows this row too while the plugin is off, once the account has a site or a file: same id, title, icon,
  // and path (gui/apps/app/src/lib/sites-offer.ts).
  app.slots.navPanel({ id: "sites", title: "Sites & files", icon: "Globe", path: "sites", component: SitesPage });
});
