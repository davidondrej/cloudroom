import { and, eq } from "drizzle-orm";
import { getStoredThreadTabs, getThreadPluginMetadata, patchThreadPluginMetadata, replaceStoredThreadTabs, threadPluginMetadata, threads } from "@cloudroom/db";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { threadTabsSchema } from "@cloudroom/server-contract";

type Db = Parameters<typeof getStoredThreadTabs>[0];
const SITE = "cloudroom.site";

function readTabs(db: Db, threadId: string) {
  const stored = getStoredThreadTabs(db, threadId);
  const tabs = stored ? threadTabsSchema.safeParse(JSON.parse(stored.tabsJson)) : null;
  return { revision: stored?.revision ?? 0, tabs: tabs?.success ? [...tabs.data] : [] };
}

/** Remembers the site a thread put online. Only the Share menu knows its folder; `room-cli deploy` doesn't say. */
export function saveSite(db: Db, threadId: string, slug: string, folder?: string): void {
  const last = getThreadPluginMetadata(db, threadId, SITE).metadata;
  patchThreadPluginMetadata(db, { threadId, pluginId: SITE, set: { slug, folder: folder ?? (last.slug === slug ? last.folder ?? null : null) }, remove: [] });
}

/** Where the site in `folder` may be online: from this thread, then from its project's others. Updating one replaces it,
 *  so another thread's counts only for the same folder or, from `room-cli deploy`, under this site's own `name`. */
export function savedSites(db: Db, thread: { id: string; projectId: string }, folder: string | null, name?: string): string[] {
  const saved = db.select({ threadId: threads.id, value: threadPluginMetadata.metadataJson }).from(threadPluginMetadata)
    .innerJoin(threads, eq(threads.id, threadPluginMetadata.threadId))
    .where(and(eq(threadPluginMetadata.pluginId, SITE), thread.projectId === PERSONAL_PROJECT_ID ? eq(threads.id, thread.id) : eq(threads.projectId, thread.projectId))).all()
    .map((row) => ({ own: row.threadId === thread.id, ...JSON.parse(row.value) as { slug: string; folder: string | null } }));
  const own = saved.find((site) => site.own);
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
  slug: string,
  url: string,
): void {
  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "https:" || !parsedUrl.hostname.endsWith(".cloudroom.page")) return;
  } catch {
    return;
  }
  saveSite(db, threadId, slug);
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
