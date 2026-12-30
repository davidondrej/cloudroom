import { useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { atom } from "jotai";
import type { HostedSite, ThreadSite } from "@cloudroom/sdk";
import { appToast } from "@/components/ui/app-toast";
import { useStoringAccount, useThreadPublish } from "@/hooks/queries/cloudroom-queries";
import { showMutationErrorToast } from "@/lib/display/errors";
import { inNativeApp } from "@/lib/native-app";
import { sdk } from "@/lib/net/sdk";

/** What a site costs (ADR 20261219-222305). */
export const HOSTING_PRICE = "1 credit a day, plus 1 per 20 visits";
/** What the agent is asked when a site needs a build first. `live`: where it is online, which keeps who can open it. */
export const askToPublish = (name: string, { live, open }: { live?: string; open?: boolean }) =>
  `${live ? `Update the live site ${live}` : `Put this site online for ${open ? "anyone with the link" : "only me"}`}: build it if it needs a build, then run \`room-cli deploy <folder> --name ${name}${open ? " --public" : ""}\`.${live ? "" : " Then give me the link."}`;
const SITES = ["cloudroom-hosted-sites"];
/** The account's sites, from the website. */
export const hostedSitesQuery = { queryKey: SITES, queryFn: async () => (await sdk.cloudroom.hosting({ action: "list" }) as { sites: HostedSite[] }).sites };
/** A site changed in the Share menu or in the browser's Deploy card, so the other one reads it again. */
export function refreshSites(client: QueryClient): void {
  for (const queryKey of [SITES, ["cloudroom-thread-site"], ["cloudroom-thread-publish"]]) void client.invalidateQueries({ queryKey });
}
/** The chat whose Deploy button puts the account's first site online, until the card that explains it closes. */
export const firstSiteAtom = atom<string | null>(null);
const threadSiteKey = (threadId: string) => ["cloudroom-thread-site", threadId];
/** `publish` also updates a site that is online. */
type SiteAction = "publish" | "public" | "private" | "delete";

/** The first of these that is online. One with 0 bytes never finished its first upload. */
const findOnline = (slugs: string[], sites: HostedSite[]) =>
  slugs.flatMap((slug) => sites.find((site) => site.slug === slug && site.deployBytes > 0) ?? [])[0];

/** Whether the site this chat put online still is. Only the website knows: a Cloud agent's delete never reaches this app.
 *  `turn` changes after each reply, which can delete it, so each one is asked about once. Null until it answers. */
export function useLiveSite(threadId: string, turn: number, enabled: boolean): boolean | null {
  const saved = useThreadPublish(threadId, enabled), slug = saved.data?.site?.slug;
  const { data: sites, isLoading } = useQuery({ ...hostedSitesQuery, queryKey: [...SITES, turn], enabled: enabled && slug !== undefined, staleTime: Infinity });
  const site = enabled && slug && sites ? findOnline([slug], sites) : undefined;
  return saved.isLoading || isLoading ? null : site !== undefined && site.status !== "paused" && site.status !== "killed";
}

/** What a mutation with this key is doing right now: its variables. `isPending` and `useIsMutating` stay stuck when it
 *  ends while its chat is hidden, and a chat that was closed and opened again would forget it. */
export function useRunning<T>(mutationKey: string[]): T | undefined {
  const mutations = useQueryClient().getMutationCache();
  return useSyncExternalStore((changed) => mutations.subscribe(changed), () => mutations.find({ mutationKey, status: "pending" })?.state.variables as T | undefined);
}

/** The site a thread built, where it is online, and what the Share menu does with it
 *  (docs/scopes/hosting-offering.md#share-menu). Hosting needs a paid plan and the native app may not show a price, so
 *  `found` stays false there. Only an open menu asks the website. `preload` runs when the pointer reaches the Share
 *  button, so the menu opens complete. */
export function useThreadSite(threadId: string, { open, isOpen, close, copy }: { open: boolean; isOpen: () => boolean; close: () => void; copy: (url: string) => void }) {
  const client = useQueryClient();
  const canHost = Boolean(useStoringAccount()?.hosts) && !inNativeApp();
  const builtQuery = { queryKey: threadSiteKey(threadId), queryFn: ({ signal }: { signal: AbortSignal }) => sdk.cloudroom.threadSite(threadId, signal), staleTime: 5_000 };
  const built = useQuery({ ...builtQuery, enabled: canHost && open }).data;
  const sites = useQuery({ ...hostedSitesQuery, enabled: canHost && open && Boolean(built?.folder || built?.online.length) }).data;
  // Until the website answers, the address this thread published to, so a site that is online never starts at Deploy.
  const last = sites ? undefined : built?.online[0];
  const online: (Pick<HostedSite, "slug" | "url"> & Partial<HostedSite>) | undefined =
    built && sites ? findOnline(built.online, sites) : last ? { slug: last, url: `https://${last}.cloudroom.page` } : undefined;
  const save = (slug: string, site?: HostedSite) => client.setQueriesData<HostedSite[]>({ queryKey: SITES }, (all = []) => [...(site ? [site] : []), ...all.filter((other) => other.slug !== slug)]);

  /** Publishes the site, or asks the agent to when it needs a build first. */
  const publish = async () => {
    const { names = [], online: slugs = [], ready = false } = built ?? {};
    const mine = await client.fetchQuery({ ...hostedSitesQuery, staleTime: 30_000 });
    const live = findOnline(slugs, mine);
    // Never the name of another site of theirs, which publishing would replace. The last one is this project's alone.
    const name = live?.slug ?? names.find((free) => !findOnline([free], mine)) ?? names.at(-1) ?? "";
    if (!ready) {
      await sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", mentions: [], text: askToPublish(name, live ? { live: live.url } : { open: true }) }] });
      return "asked";
    }
    const site = await sdk.cloudroom.publishThreadSite(threadId, { name, update: Boolean(live) });
    save(site.slug, site);
    client.setQueryData<ThreadSite>(threadSiteKey(threadId), (now) => now && { ...now, online: [site.slug, ...now.online] });
    return live ? "updated" : site;
  };
  const mutationKey = ["cloudroom-share-site", threadId];
  const run = useMutation({
    mutationKey,
    meta: { showErrorToast: false },
    mutationFn: async (action: SiteAction) => {
      if (action === "publish") return publish();
      const { slug } = online!;
      const { site } = await sdk.cloudroom.hosting(action === "delete" ? { action, slug } : { action: "set-visibility", slug, visibility: action }) as { site?: HostedSite };
      save(slug, site);
      return null;
    },
    onSuccess: (done) => {
      void client.invalidateQueries({ queryKey: ["cloudroom-thread-publish"] });
      if (done === "asked") close();
      else if (done === "updated") { if (!isOpen()) appToast.success("Site updated"); }
      else if (done) copy(done.url);
    },
    onError: (error, action) => {
      if (!isOpen()) showMutationErrorToast({ error, fallbackMessage: `The site could not be ${action === "publish" ? "deployed" : action === "delete" ? "deleted" : "changed"}` });
    },
  });

  return {
    found: canHost && Boolean(built?.folder || online),
    hasFolder: Boolean(built?.folder),
    ready: Boolean(built?.ready),
    online,
    run: (action: SiteAction) => run.mutate(action),
    doing: useRunning<SiteAction>(mutationKey),
    error: run.error,
    clearError: () => { if (run.isError) run.reset(); },
    preload: () => { if (canHost) void client.prefetchQuery(builtQuery); },
  };
}
