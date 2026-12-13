import { getStoredThreadTabs, replaceStoredThreadTabs } from "@cloudroom/db";
import { threadTabsSchema } from "@cloudroom/server-contract";

type Db = Parameters<typeof getStoredThreadTabs>[0];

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
  const stored = getStoredThreadTabs(db, threadId);
  const existing = stored ? threadTabsSchema.safeParse(JSON.parse(stored.tabsJson)) : null;
  const tabs = existing?.success ? [...existing.data] : [];
  const id = `hosted:${slug}`;
  const tab = { id, kind: "browser" as const, environmentId: null, title: slug, url };
  const idx = tabs.findIndex((item) => item.id === id);
  if (idx >= 0) tabs[idx] = tab;
  else tabs.push(tab);
  const checked = threadTabsSchema.safeParse(tabs);
  if (!checked.success) return;
  const res = replaceStoredThreadTabs(db, {
    threadId,
    expectedRevision: stored?.revision ?? 0,
    tabsJson: JSON.stringify(checked.data),
  });
  if (res.outcome === "updated") notifyTabsChanged(threadId, id);
}
