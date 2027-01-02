import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { definePluginApp, experimental_copyToClipboard as copy, useRoomNavigate, useRpc } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { SOFT_CONTROL_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { COARSE_POINTER_HOVER_REVEAL_VISIBLE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-visibility";
import { ConfirmDialog, ConfirmDialogContent } from "@cloudroom/shared-ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@cloudroom/shared-ui/dropdown-menu";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { ResourceOverflowMenu, ResourceRow, ResourceStatus } from "@cloudroom/shared-ui/resource-list";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@cloudroom/shared-ui/toggle-group";
import { toast } from "sonner";
import type { Half, rpcContract, Site, StoredFile, View } from "./server.js";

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
const CARD = "overflow-hidden rounded-xl bg-sidebar shadow-message";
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

/** A title, what it costs, a button that starts a chat, and `children`, or why there is nothing to show. */
function Section({ title, icon, half, add, empty, onRetry, children }: {
  title: string;
  icon: IconName;
  half: Half<unknown> | null;
  add: { label: string; prompt: string };
  empty: string;
  onRetry: () => void;
  children: ReactNode;
}) {
  const navigate = useRoomNavigate();
  const count = half?.items.length ?? 0;
  return (
    <section className="@container space-y-3">
      <div className="flex min-h-8 items-center gap-4">
        <h2 className="flex shrink-0 items-baseline gap-2 text-base font-semibold text-foreground">
          {title}
          {count > 0 && <span className="text-xs font-normal tabular-nums text-subtle-foreground">{count.toLocaleString()}</span>}
        </h2>
        <span className="min-w-0 flex-1 truncate text-right text-xs text-subtle-foreground">{half?.cost?.replace(/\.$/, "")}</span>
        <Button type="button" size="sm" variant="ghost" className={SOFT_BUTTON}
          onClick={() => navigate.toCompose({ initialPrompt: add.prompt, focusPrompt: true })}>
          <Icon name="Plus" className="size-3.5" aria-hidden />
          {add.label}
        </Button>
      </div>
      {count > 0 ? children : <div className={CARD}>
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
        ) : <Note role="status" icon={icon} title={`No ${title.toLowerCase()} yet`} text={empty} />}
      </div>}
    </section>
  );
}

/** As many files show at first, and with each "Show more". Also the most preview links one call gives. */
const PAGE = 100;
/** By a file's ending. The icons are those of files in the chat box. */
const KINDS: [tab: string, icon: IconName, endings: RegExp][] = [
  ["Images", "Image", /\.(png|jpe?g|gif|webp|avif|svg|heic)$/i],
  ["Videos", "FileVideo", /\.(mp4|mov|webm|mkv|avi)$/i],
  ["Docs", "FileText", /\.(pdf|docx?|pptx?|xlsx?|csv|md|txt|rtf)$/i],
  ["Other", "FileAudio", /\.(mp3|wav|m4a|aac|flac|ogg)$/i],
  ["Other", "FileZip", /\.(zip|tar|gz|tgz|rar|7z)$/i],
  ["Other", "FileCode", /\.(tsx?|jsx?|py|rs|go|json|ya?ml|html?|css|sh|sql)$/i],
  ["Other", "File", /(?:)/],
];
const kindOf = (file: StoredFile) => KINDS.find(([, , endings]) => endings.test(file.key))!;
const nameOf = (file: StoredFile) => file.key.slice(file.key.lastIndexOf("/") + 1);
const byName = new Intl.Collator(undefined, { numeric: true });
const SORTS: Record<string, (a: StoredFile, b: StoredFile) => number> = {
  Newest: (a, b) => b.modified_at.localeCompare(a.modified_at),
  Largest: (a, b) => b.size - a.size,
  Name: (a, b) => byName.compare(nameOf(a), nameOf(b)),
};

/** How the user last looked at Files, kept on this device. */
const CHOICE_KEY = "cloudroom.sites.files";
const FIRST_CHOICE = { tab: "All", sort: "Newest", layout: "grid" };
function savedChoice(): typeof FIRST_CHOICE {
  try { return { ...FIRST_CHOICE, ...JSON.parse(localStorage.getItem(CHOICE_KEY) ?? "{}") }; } catch { return FIRST_CHOICE; }
}

/** Kept while the app is open: the same link lets the browser reuse the picture. A link works for an hour. */
let links: ReadonlyMap<string, { url: string; until: number }> = new Map();
const listeners = new Set<() => void>();
const onLinks = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const linkId = (file: StoredFile) => `${file.key} ${file.modified_at}`;
/** The browser shows the file itself, so a giant one keeps its icon. */
const hasPreview = (file: StoredFile) => file.size <= 20e6 && /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(file.key);
/** Fetches the links these files miss, and gives each file's Preview props. Without links, as on an older website, every
 *  file keeps its icon. */
function usePreviewLinks(files: StoredFile[]) {
  const rpc = useRpc<typeof rpcContract>();
  const known = useSyncExternalStore(onLinks, () => links);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const missing = files.filter((file) => hasPreview(file) && !((links.get(linkId(file))?.until ?? 0) > Date.now()));
    for (let from = 0; from < missing.length; from += PAGE) {
      const batch = missing.slice(from, from + PAGE), until = Date.now() + 50 * 60_000;
      void rpc.call("previewLinks", { keys: batch.map(({ key }) => key) }).then(({ urls }) => {
        links = new Map([...links, ...batch.map((file, index) => [linkId(file), { url: urls[index]!, until }] as const)]);
        for (const listener of listeners) listener();
      }, () => {});
    }
  }, [files, rpc, retry]);
  // In a page open for over an hour, the links have ended. This looks again at most once a minute.
  const onError = () => setRetry(Math.floor(Date.now() / 60_000));
  return (file: StoredFile) => ({ file, url: known.get(linkId(file))?.url, onError });
}

/** A picture shows itself. Until it has loaded, and for anything else, there is an icon. */
function Preview({ file, url, onError, className, iconClassName }: { file: StoredFile; url: string | undefined; onError: () => void; className: string; iconClassName: string }) {
  const [loaded, setLoaded] = useState(false);
  return (
    <span className={cn("relative flex items-center justify-center overflow-hidden", className)}>
      {!loaded && <Icon name={kindOf(file)[1]} className={iconClassName} aria-hidden />}
      {url && <img src={url} alt="" loading="lazy" decoding="async" data-streamer-mode-hide="Picture" onLoad={() => setLoaded(true)} onError={onError}
        className={cn("absolute inset-0 size-full object-cover object-top transition-opacity", !loaded && "pointer-events-none opacity-0")} />}
      {loaded && <span className="pointer-events-none absolute inset-0 rounded-[inherit] inset-ring inset-ring-foreground/10" />}
    </span>
  );
}

/** The Plugins page's own switch. */
const Switch = ({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label?: string; text: ReactNode }[]; onChange: (next: string) => void }) => (
  <ToggleGroup type="single" aria-label={label} value={value} onValueChange={(next) => { if (next !== "") onChange(next); }}
    className={cn("h-8 max-w-full justify-start gap-0.5 overflow-x-auto p-0.5", SOFT_CONTROL_CLASS)}>
    {options.map((option) => (
      <ToggleGroupItem key={option.value} value={option.value} aria-label={option.label}
        className="h-7 shrink-0 gap-1.5 rounded-md px-2.5 text-xs font-medium text-muted-foreground shadow-none hover:bg-state-hover hover:text-foreground data-[state=on]:bg-foreground/19 data-[state=on]:text-foreground data-[state=on]:hover:bg-foreground/19">
        {option.text}
      </ToggleGroupItem>
    ))}
  </ToggleGroup>
);

/** Every file, as a grid of previews or a list (David, 2027-01-02, design 3 of 3). */
function Files({ files, onOpen, menu }: { files: StoredFile[]; onOpen: (file: StoredFile) => void; menu: (file: StoredFile) => ReactNode }) {
  const [choice, setChoice] = useState(savedChoice);
  const [shown, setShown] = useState(PAGE);
  const choose = (next: Partial<typeof choice>) => {
    const all = { ...choice, ...next };
    setChoice(all);
    setShown(PAGE);
    try { localStorage.setItem(CHOICE_KEY, JSON.stringify(all)); } catch { /* It lasts until the page closes. */ }
  };
  const tabs = useMemo(() => {
    const counts = new Map([["All", files.length], ...KINDS.map(([tab]): [string, number] => [tab, 0])]);
    for (const file of files) counts.set(kindOf(file)[0], counts.get(kindOf(file)[0])! + 1);
    return [...counts].filter(([, count]) => count > 0);
  }, [files]);
  // The last file of the saved tab may be gone.
  const tab = tabs.some(([name]) => name === choice.tab) ? choice.tab : "All";
  const sort = Object.hasOwn(SORTS, choice.sort) ? choice.sort : "Newest";
  const found = useMemo(() => files.filter((file) => tab === "All" || kindOf(file)[0] === tab).sort(SORTS[sort]), [files, tab, sort]);
  const page = useMemo(() => found.slice(0, shown), [found, shown]);
  const previewOf = usePreviewLinks(page);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Switch label="File type" value={tab} onChange={(tab) => choose({ tab })} options={tabs.map(([name, count]) => ({
          value: name, text: <>{name}<span className="font-normal tabular-nums opacity-60 @max-md:hidden">{count.toLocaleString()}</span></>,
        }))} />
        <div className="flex items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="sm" variant="ghost" className={SOFT_BUTTON} aria-label={`Sort files: ${sort}`}>
                {sort}
                <Icon name="ChevronDown" className="size-3.5 text-muted-foreground" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-36" mobileTitle="Sort files">
              {Object.keys(SORTS).map((name) => (
                <DropdownMenuItem key={name} role="menuitemradio" aria-checked={name === sort} className="justify-between gap-3 px-2" onSelect={() => choose({ sort: name })}>
                  {name}
                  {name === sort && <Icon name="Check" className="size-4 text-subtle-foreground" aria-hidden />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Switch label="Layout" value={choice.layout === "list" ? "list" : "grid"} onChange={(layout) => choose({ layout })} options={[
            { value: "grid", label: "Grid", text: <Icon name="GridView" className="size-4" aria-hidden /> },
            { value: "list", label: "List", text: <Icon name="ListView" className="size-4" aria-hidden /> },
          ]} />
        </div>
      </div>
      {choice.layout === "list" ? (
        <div className={CARD}>
          {page.map((file) => (
            <ResourceRow key={linkId(file)} className={ROW} openLabel={`Open ${file.key}`} onOpen={() => onOpen(file)}
              leading={<Preview {...previewOf(file)} className="size-8 rounded-lg bg-foreground/7" iconClassName="size-4 text-foreground/85" />}
              title={<><span className="font-normal text-subtle-foreground">{file.key.slice(0, -nameOf(file).length)}</span>{nameOf(file)}</>}
              trailingMeta={<Meta text={size(file.size)} at={file.modified_at} />} persistentActions={menu(file)} />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-x-3 gap-y-4 pt-1">
          {page.map((file) => (
            <div key={linkId(file)} className="group relative min-w-0">
              <button type="button" title={file.key} aria-label={`Open ${file.key}`} onClick={() => onOpen(file)}
                className="block w-full cursor-pointer rounded-xl text-left focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none">
                <Preview {...previewOf(file)} className="aspect-[16/10] rounded-xl bg-sidebar shadow-message transition-[filter] group-hover:brightness-110" iconClassName="size-7 text-muted-foreground" />
                <span className="mt-2 block truncate px-0.5 text-xs font-medium text-foreground">{nameOf(file)}</span>
                <span className="mt-0.5 block truncate px-0.5 text-2xs tabular-nums text-subtle-foreground">
                  {file.key.includes("/") && `${file.key.slice(0, file.key.indexOf("/"))} · `}{size(file.size)}
                </span>
              </button>
              <span className={cn("absolute top-1.5 right-1.5 rounded-md bg-menu-surface opacity-0 shadow-menu transition-opacity group-hover:opacity-100 focus-within:opacity-100 has-data-[state=open]:opacity-100", COARSE_POINTER_HOVER_REVEAL_VISIBLE_CLASS)}>{menu(file)}</span>
            </div>
          ))}
        </div>
      )}
      {found.length > shown && (
        <Button type="button" size="sm" variant="ghost" className={SOFT_BUTTON} onClick={() => setShown(shown + PAGE)}>
          Show more ({(found.length - shown).toLocaleString()})
        </Button>
      )}
    </>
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
          empty={"Ask any agent to “deploy this site”, and it goes online at your-name.cloudroom.page."}>
          <div className={CARD}>{view?.sites.items.map((site) => {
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
          })}</div>
        </Section>
        <Section title="Files" icon="File" half={view?.files ?? null} onRetry={() => void load()}
          add={{ label: "Add file", prompt: "Store this file in my Cloudroom storage: " }}
          empty={"Ask any agent to “store this file”. It stays after the thread is gone, and any thread can use it."}>
          <Files files={view?.files.items ?? []} onOpen={(file) => withLink(file.key, (url) => navigate.openUrl(url))}
            menu={(file) => (
              <ResourceOverflowMenu label={`${file.key} options`} items={[
                { label: "Open", icon: "ArrowUpRight", onSelect: () => withLink(file.key, (url) => navigate.openUrl(url)) },
                { label: "Copy link for 1 hour", icon: "Link", onSelect: () => withLink(file.key, (url) => copyLink(url, "Link copied. It works for an hour.")) },
                { kind: "separator" },
                { label: "Delete", icon: "Trash2", tone: "destructive",
                  onSelect: () => setAsking({ title: `Delete ${file.key}?`, text: "The file is gone for every thread. This can't be undone.", run: () => rpc.call("deleteFile", { key: file.key }) }) },
              ]} />
            )} />
        </Section>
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
