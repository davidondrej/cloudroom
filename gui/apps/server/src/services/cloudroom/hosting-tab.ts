import { and, desc, eq } from "drizzle-orm";
import { events, getStoredThreadTabs, getThreadPluginMetadata, patchThreadPluginMetadata, replaceStoredThreadTabs, threadPluginMetadata, threads } from "@cloudroom/db";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { threadTabsSchema } from "@cloudroom/server-contract";
import { z } from "zod";

type Db = Parameters<typeof getStoredThreadTabs>[0];
const SITE = "cloudroom.site";
/** A site as the website lists it. */
export const hostedSiteSchema = z.object({ slug: z.string().min(1), url: z.string(), visibility: z.enum(["public", "private"]), status: z.enum(["active", "grace", "paused", "killed"]) });
type Hosted = z.infer<typeof hostedSiteSchema>;
const savedSiteSchema = hostedSiteSchema.extend({
  folder: z.string().nullable(),
  updatedAt: z.number(),
  /** When the newest message its code answers was sent. A later one means the site may be behind. */
  includes: z.number(),
  /** It calls a server on the user's computer, which its visitors can't reach. */
  local: z.boolean(),
});

function readTabs(db: Db, threadId: string) {
  const stored = getStoredThreadTabs(db, threadId);
  const tabs = stored ? threadTabsSchema.safeParse(JSON.parse(stored.tabsJson)) : null;
  return { revision: stored?.revision ?? 0, tabs: tabs?.success ? [...tabs.data] : [] };
}

/** The site a thread put online. */
export function savedSite(db: Db, threadId: string): z.infer<typeof savedSiteSchema> | null {
  const { metadata } = getThreadPluginMetadata(db, threadId, SITE);
  // One from before 2026-12-19 has only its slug and folder.
  return savedSiteSchema.safeParse({ url: `https://${String(metadata.slug)}.cloudroom.page`, visibility: "private", status: "active", updatedAt: 0, includes: Number.MAX_SAFE_INTEGER, local: false, ...metadata }).data ?? null;
}

/** Remembers the site a thread put online. The app's own publishes know its folder; `room-cli deploy` doesn't say. */
export function saveSite(db: Db, threadId: string, { slug, url, visibility, status }: Hosted, more: { folder?: string; includes?: number; local?: boolean } = {}): void {
  const last = savedSite(db, threadId);
  patchThreadPluginMetadata(db, { threadId, pluginId: SITE, remove: [], set: {
    slug, url, visibility, status, folder: more.folder ?? (last?.slug === slug ? last.folder : null),
    updatedAt: Date.now(), includes: more.includes ?? lastMessageAt(db, threadId), local: more.local ?? false,
  } });
}

export function lastMessageAt(db: Db, threadId: string): number {
  return db.select({ at: events.createdAt }).from(events).where(and(eq(events.threadId, threadId), eq(events.type, "client/turn/requested")))
    .orderBy(desc(events.sequence)).limit(1).get()?.at ?? 0;
}

const answerSchema = z.object({ sites: z.array(hostedSiteSchema.extend({ deployBytes: z.number() })), site: hostedSiteSchema }).partial();
/** Call it before a hosting request, then with the answer: a site can be deleted, renamed, paused, or made public anywhere,
 *  and what threads saved follows. A site saved again in between is newer than the answer, so it stays. */
export function followSites(db: Db, body: Record<string, unknown>): (reply: unknown) => void {
  const saved = () => db.select({ threadId: threadPluginMetadata.threadId, json: threadPluginMetadata.metadataJson }).from(threadPluginMetadata).where(eq(threadPluginMetadata.pluginId, SITE)).all();
  const before = new Map(saved().map(({ threadId, json }) => [threadId, json]));
  return (reply) => {
    const { sites, site } = answerSchema.safeParse(reply).data ?? {}, slug = body.slug ?? site?.slug;
    if (!sites && !site && body.action !== "delete") return;
    for (const { threadId, json } of saved()) {
      const last = JSON.parse(json) as { slug: string };
      if (before.get(threadId) !== json || (!sites && last.slug !== slug)) continue;
      const now = sites ? sites.find((one) => one.slug === last.slug && one.deployBytes > 0) : site;
      if (!now) db.delete(threadPluginMetadata).where(and(eq(threadPluginMetadata.threadId, threadId), eq(threadPluginMetadata.pluginId, SITE))).run();
      else {
        const set = { slug: now.slug, url: now.url, visibility: now.visibility, status: now.status };
        if (JSON.stringify({ ...last, ...set }) !== json) patchThreadPluginMetadata(db, { threadId, pluginId: SITE, set, remove: [] });
      }
    }
  };
}

/** How many sites this computer's threads have online. Two threads can share one. */
export const countSites = (db: Db): number =>
  new Set(db.select({ json: threadPluginMetadata.metadataJson }).from(threadPluginMetadata).where(eq(threadPluginMetadata.pluginId, SITE)).all().map(({ json }) => (JSON.parse(json) as { slug: string }).slug)).size;

/** What a thread and its project's others put online. */
function projectSites(db: Db, thread: { id: string; projectId: string }) {
  return db.select({ threadId: threads.id, value: threadPluginMetadata.metadataJson }).from(threadPluginMetadata)
    .innerJoin(threads, eq(threads.id, threadPluginMetadata.threadId))
    .where(and(eq(threadPluginMetadata.pluginId, SITE), thread.projectId === PERSONAL_PROJECT_ID ? eq(threads.id, thread.id) : eq(threads.projectId, thread.projectId))).all()
    .map((row) => ({ own: row.threadId === thread.id, ...JSON.parse(row.value) as { slug: string; folder: string | null } }));
}

/** The project's address, when its threads put just one online. With more, it's unclear which one a page belongs to. One
 *  HTML file of theirs (publish-site.ts saves its `file:` address as the folder) is not the project's site. */
export function projectSlug(db: Db, thread: { id: string; projectId: string }): string | null {
  const slugs = new Set(projectSites(db, thread).filter((site) => !site.folder?.startsWith("file:")).map((site) => site.slug));
  return slugs.size === 1 ? [...slugs][0]! : null;
}

/** Where the site in `folder` may be online: from this thread, then from its project's others. Updating one replaces it,
 *  so another thread's counts only for the same folder or, from `room-cli deploy`, under this site's own `name`. */
export function savedSites(db: Db, thread: { id: string; projectId: string }, folder: string | null, name?: string): string[] {
  const saved = projectSites(db, thread), own = saved.find((site) => site.own);
  // A site from before 2026-12-18 left only its tab.
  const tabs = own ? [] : readTabs(db, thread.id).tabs.flatMap((tab) => tab.id.startsWith("hosted:") ? tab.id.slice("hosted:".length) : []).reverse();
  return [
    ...(own && (!own.folder || !folder || own.folder === folder) ? [own.slug] : tabs),
    ...saved.filter((site) => !site.own && folder && (site.folder ? site.folder === folder : site.slug === name)).map((site) => site.slug),
  ];
}

/** Adds or updates a hosted `*.cloudroom.page` browser tab in a thread's right panel. */
export function openHostedBrowserTab(
  db: Db,
  notifyTabsChanged: (threadId: string, revealTabId: string) => void,
  threadId: string,
  site: Hosted,
): void {
  const { slug, url } = site;
  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "https:" || !parsedUrl.hostname.endsWith(".cloudroom.page")) return;
  } catch {
    return;
  }
  saveSite(db, threadId, site);
  const { revision, tabs } = readTabs(db, threadId);
  const id = `hosted:${slug}`;
  const tab = { id, kind: "browser" as const, environmentId: null, title: slug, url };
  const idx = tabs.findIndex((item) => item.id === id);
  if (idx >= 0) tabs[idx] = tab;
  else tabs.push(tab);
  const checked = threadTabsSchema.safeParse(tabs);
  if (!checked.success) return;
  const res = replaceStoredThreadTabs(db, {
    threadId,
    expectedRevision: revision,
    tabsJson: JSON.stringify(checked.data),
  });
  if (res.outcome === "updated") notifyTabsChanged(threadId, id);
}
