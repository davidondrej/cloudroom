import { useCallback, useEffect, useState, type ReactNode } from "react";
import { definePluginApp, experimental_copyToClipboard as copy, useRoomNavigate, useRpc } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { ResourceListPanel, ResourceListState, ResourceOverflowMenu, ResourceRow } from "@cloudroom/shared-ui/resource-list";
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
  grace: "Pauses soon: out of credits or no paid plan",
  paused: "Paused: out of credits or no paid plan",
  killed: "Turned off by Cloudroom",
};

/** A title, what it costs, a button that starts a chat, and the rows, or why there are none. */
function Section<T>({ title, half, add, empty, row, onRetry }: {
  title: string;
  half: Half<T> | null;
  add: { label: string; prompt: string };
  empty: string;
  row: (item: T) => ReactNode;
  onRetry: () => void;
}) {
  const navigate = useRoomNavigate();
  const [shown, setShown] = useState(PAGE);
  return (
    <section className="space-y-2.5">
      <div className="flex min-h-8 items-center gap-2.5">
        <h2 className="text-sm font-medium text-foreground">{title}</h2>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{half?.cost}</span>
        <Button type="button" size="sm" variant="outline" className="h-8 shrink-0 gap-1.5"
          onClick={() => navigate.toCompose({ initialPrompt: add.prompt, focusPrompt: true })}>
          <Icon name="Plus" className="size-3.5" aria-hidden />
          {add.label}
        </Button>
      </div>
      {half === null ? <ResourceListState state="loading" message={`Loading ${title.toLowerCase()}`} loadingRows={2} />
        : half.error !== null ? <ResourceListState state="error" message={half.error} onRetry={onRetry} />
        : half.items.length === 0 ? <ResourceListState state="empty" message={empty} />
        : <ResourceListPanel>{half.items.slice(0, shown).map(row)}</ResourceListPanel>}
      {half !== null && half.items.length > shown && (
        <Button type="button" size="sm" variant="ghost" onClick={() => setShown(shown + PAGE)}>
          Show more ({(half.items.length - shown).toLocaleString()})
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
  const icon = (name: IconName) => <Icon name={name} className="size-4 text-muted-foreground" aria-hidden />;
  const meta = (...parts: string[]) => <span className="mr-1 text-xs text-muted-foreground tabular-nums">{parts.join(" · ")}</span>;

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-7 px-4 pt-4 pb-10 md:px-10">
        <Section title="Sites" half={view?.sites ?? null} onRetry={() => void load()}
          add={{ label: "New site", prompt: "Publish this project as a private site on cloudroom.page." }}
          empty={"No sites yet. Ask any agent to “publish this site”, and it goes online at your-name.cloudroom.page."}
          row={(site) => {
            const isPublic = site.visibility === "public";
            return (
              <ResourceRow key={site.slug} leading={icon(isPublic ? "Globe" : "Lock")} title={`${site.slug}.cloudroom.page`}
                description={site.status === "active" ? undefined : STATUS[site.status]} openLabel={`Open ${site.slug}`}
                onOpen={() => navigate.openUrl(site.url)}
                trailingMeta={meta(isPublic ? "Public" : "Only you", day(site.updatedAt))}
                persistentActions={
                  <ResourceOverflowMenu label={`${site.slug} options`} items={[
                    { label: "Open", icon: "ArrowUpRight", onSelect: () => navigate.openUrl(site.url) },
                    { label: "Copy link", icon: "Link", onSelect: () => void copyLink(site.url, "Link copied") },
                    { label: isPublic ? "Make private" : "Make public", icon: isPublic ? "Lock" : "Globe",
                      onSelect: () => act(isPublic ? "Only you can open it now." : "Anyone with the link can open it now.", () => rpc.call("setVisibility", { slug: site.slug, visibility: isPublic ? "private" : "public" })) },
                    { kind: "separator" },
                    { label: "Delete", icon: "Trash2", tone: "destructive",
                      onSelect: () => setAsking({ title: `Delete ${site.slug}?`, text: "The site goes offline and its files are deleted. This can't be undone.", run: () => rpc.call("deleteSite", { slug: site.slug }) }) },
                  ]} />
                } />
            );
          }} />
        <Section title="Files" half={view?.files ?? null} onRetry={() => void load()}
          add={{ label: "Add file", prompt: "Store this file in my Cloudroom storage: " }}
          empty={"No files yet. Ask any agent to “store this file”. It stays after the thread is gone, and any thread can use it."}
          row={(file) => (
            <ResourceRow key={file.key} leading={icon("File")} title={file.key} openLabel={`Open ${file.key}`}
              onOpen={() => withLink(file.key, (url) => navigate.openUrl(url))}
              trailingMeta={meta(size(file.size), day(file.modified_at))}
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
      <Dialog open={asking !== null} onOpenChange={(open) => { if (!open) setAsking(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="break-all">{asking?.title}</DialogTitle>
            <DialogDescription>{asking?.text}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAsking(null)}>Cancel</Button>
            <Button type="button" variant="destructive" onClick={() => { if (asking) act("Deleted", asking.run); setAsking(null); }}>Delete</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default definePluginApp((app) => {
  // The app shows this row too while the plugin is off, once the account has a site or a file: same id, title, icon,
  // and path (gui/apps/app/src/lib/sites-offer.ts).
  app.slots.navPanel({ id: "sites", title: "Sites & files", icon: "Globe", path: "sites", component: SitesPage });
});
