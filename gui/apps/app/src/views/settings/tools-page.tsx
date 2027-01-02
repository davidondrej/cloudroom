import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { matchPath, Navigate, useLocation, useNavigate, useSearchParams } from "react-router";
import { useMutation } from "@tanstack/react-query";
import "@cloudroom/shared-ui/icon-extended";
import {
  REGISTRY_SKILLS_ROUTE_PATH,
  SETTINGS_PLUGINS_ROUTE_PATH,
  SKILLS_ROUTE_PATH,
  getPluginConfigurationRoutePath,
  getPluginDetailRoutePath,
  getPluginsRoutePath,
  getRootComposeRoutePath,
} from "@cloudroom/client-core";
import { DIRECTOR_PLUGIN_ID } from "@cloudroom/domain";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { buildPluginEditThreadPrompt } from "@cloudroom/shared-ui/resource-edit-prompt";
import { ResourceListState, useResourceRouteLabel } from "@cloudroom/shared-ui/resource-list";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { AddPluginDialog } from "@/components/plugin/management/AddPluginDialog";
import { OFFICIAL_MARKETPLACE } from "@/components/plugin/management/plugin-browse-discovery";
import { pluginToast } from "@/components/plugin/PluginNotificationDescription";
import { Print, PrintDialog } from "@/components/plugin/PluginPrint";
import { PluginSettingsPage } from "@/components/plugin/PluginSettings";
import { PluginsOverview } from "@/components/plugin/PluginsOverview";
import { useScrollOverflowState } from "@/components/thread/timeline/useScrollOverflowState";
import {
  CatalogPluginDetail,
  CatalogPluginDetailBanner,
  PluginDetail,
  PluginDetailBanners,
  pluginIsLocalSource,
  pluginRemovalPrint,
} from "@/components/tools/PluginDetail";
import { SkillsLibrary } from "@/components/tools/SkillsLibrary";
import { TOOLS_PAGE_BAND_CLASSES } from "@/components/tools/tools-navigation";
import { OverflowFade } from "@/components/ui/overflow-fade";
import { usePluginCatalogSearch } from "@/hooks/queries/plugin-catalog-queries";
import { removePlugin, usePluginList, type PluginListItem } from "@/hooks/queries/plugin-settings-queries";
import { useLocalOpenTargets } from "@/hooks/useLocalOpenTargets";
import { pluginAdminErrorMessage } from "@/lib/display/errors";
import { isPluginsRoutePath } from "@/lib/links/routes";

const MARKETPLACE_PARAM = "marketplace";

const FALLBACK_SKELETON = (
  <div className="h-full overflow-y-auto">
    <div className={cn(TOOLS_PAGE_BAND_CLASSES, "space-y-2 pb-4 pt-2")}>
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-24 w-full rounded-md" />
      <Skeleton className="h-24 w-full rounded-md" />
    </div>
  </div>
);

const ViewportBox = ({ children }: { children: ReactNode }) => (
  <div className="box-border h-full w-full pb-4 pt-3 md:pt-4">{children}</div>
);

function ResourceScrollContainer({ children }: { children: ReactNode }) {
  const { scrollRef, topSentinelRef, bottomSentinelRef, aboveOverflow, belowOverflow } = useScrollOverflowState<HTMLDivElement>({ measureOverflow: true });
  const edges = [
    { active: aboveOverflow, edgeClass: "top-0", placement: "below" as const },
    { active: belowOverflow, edgeClass: "bottom-0", placement: "above" as const },
  ];
  return (
    <div className="relative h-full overflow-hidden">
      <div ref={scrollRef} className="h-full overflow-y-auto">
        <div ref={topSentinelRef} aria-hidden className="h-0" />
        <div className={cn(TOOLS_PAGE_BAND_CLASSES, "box-border min-h-full space-y-4 pb-4 pt-3 md:pt-4")}>{children}</div>
        <div ref={bottomSentinelRef} aria-hidden className="h-0" />
      </div>
      {edges.map(({ active, edgeClass, placement }) =>
        active ? (
          <div key={placement} className={cn("pointer-events-none absolute inset-x-0 z-10 h-0", edgeClass)}>
            <OverflowFade placement={placement} tone="background" />
          </div>
        ) : null,
      )}
    </div>
  );
}

const PluginStateCard = ({ state, message, onRetry }: { state: "loading" | "error" | "empty"; message: string; onRetry?: () => void }) => (
  <ResourceListState state={state} message={message} layout="detail" maxWidthClassName="max-w-5xl" onRetry={onRetry} />
);

function useOpenPluginRoute() {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const installed = usePluginList({ enabled: true }).data?.plugins;

  return useCallback(
    (pluginId: string, marketplace?: string, query?: string) => {
      if (installed?.some((p) => p.id === pluginId)) {
        navigate(getPluginConfigurationRoutePath({ pluginId }));
        return;
      }
      const fromList = isPluginsRoutePath(pathname);
      const next = new URLSearchParams(fromList ? search : "");
      if (fromList && query !== undefined) {
        if (query) next.set("query", query);
        else next.delete("query");
      }
      if (marketplace === undefined) next.delete(MARKETPLACE_PARAM);
      else next.set(MARKETPLACE_PARAM, marketplace);
      navigate({ pathname: getPluginDetailRoutePath({ pluginId }), search: next.size ? `?${next}` : "" });
    },
    [installed, navigate, pathname, search],
  );
}

export function PluginDetailPaneView({ pluginId, settings, inFlow = false }: { pluginId: string; settings?: ReactNode; inFlow?: boolean }) {
  const navigate = useNavigate();
  const openPlugin = useOpenPluginRoute();
  const [deleteCandidate, setDeleteCandidate] = useState<PluginListItem | null>(null);
  const mountedIdRef = useRef<string | null>(pluginId);
  useLayoutEffect(() => {
    mountedIdRef.current = pluginId;
    return () => { mountedIdRef.current = null; };
  }, [pluginId]);

  const listQuery = usePluginList({ enabled: true });
  const catalogQuery = usePluginCatalogSearch("", { enabled: true });
  const plugin = listQuery.data?.plugins.find((p) => p.id === pluginId) ?? null;
  const entries = catalogQuery.data?.entries ?? [];
  const catalogMatch = plugin
    ? entries.find((e) => e.pluginId === plugin.id && e.entryId === plugin.catalogEntryId && e.marketplace === plugin.catalogMarketplaceName)
    : undefined;

  const { canOpenPreferredDirectoryTarget, openPathInPreferredDirectoryTarget } = useLocalOpenTargets({
    enabled: plugin !== null && pluginIsLocalSource(plugin),
  });

  const removeMutation = useMutation({
    meta: { showErrorToast: false },
    mutationFn: (target: PluginListItem) => removePlugin(fetch, target.id),
    onSuccess: (_res, removed) => {
      pluginToast.success(pluginIsLocalSource(removed) ? "Plugin removed from Cloudroom" : "Plugin uninstalled", removed, "catalog");
      setDeleteCandidate(null);
      if (mountedIdRef.current === removed.id) navigate(SETTINGS_PLUGINS_ROUTE_PATH);
      return listQuery.refetch();
    },
    onError: (err, target) => {
      pluginToast.error(
        pluginIsLocalSource(target) ? "Plugin removal failed" : "Plugin uninstall failed",
        target,
        "installed",
        pluginAdminErrorMessage(err),
      );
    },
  });

  useResourceRouteLabel(plugin?.name ?? plugin?.id ?? null);

  let body: ReactNode;
  if (plugin) {
    body = (
      <PluginDetail
        plugin={plugin}
        pending={removeMutation.isPending}
        openSourceDisabled={!canOpenPreferredDirectoryTarget}
        onEdit={(target) =>
          navigate(getRootComposeRoutePath(), {
            state: {
              focusPrompt: true,
              initialPrompt: buildPluginEditThreadPrompt({ name: target.name ?? target.id, path: target.rootDir }),
              replaceInitialPrompt: true,
            },
          })
        }
        onOpenSource={(target) => void openPathInPreferredDirectoryTarget({ path: target.rootDir, lineNumber: null })}
        onDelete={setDeleteCandidate}
        catalogEntry={catalogMatch}
        catalogEntries={entries}
        onOpenPlugin={openPlugin}
        settings={settings}
      />
    );
  } else if (listQuery.isError) {
    body = <PluginStateCard state="error" message="Couldn't load plugin." onRetry={() => void listQuery.refetch()} />;
  } else if (listQuery.data === undefined) {
    body = inFlow ? <PluginSettingsPage pluginId={pluginId} /> : <PluginStateCard state="loading" message="Loading plugin" />;
  } else {
    body = <Navigate to={getPluginDetailRoutePath({ pluginId })} replace />;
  }

  const activeDelete = deleteCandidate?.id === pluginId ? deleteCandidate : null;
  const closeDelete = () => !removeMutation.isPending && setDeleteCandidate(null);
  const banner = plugin ? <PluginDetailBanners plugin={plugin} /> : null;
  const dialog = (
    <PrintDialog open={activeDelete !== null} onOpenChange={(open) => !open && closeDelete()} testId="remove-plugin-print">
      {activeDelete ? (
        <Print
          {...pluginRemovalPrint(activeDelete, removeMutation.isPending)}
          approve={{ label: pluginIsLocalSource(activeDelete) ? "Remove" : "Uninstall", onClick: () => removeMutation.mutate(activeDelete) }}
          decline={{ label: "Cancel", onClick: closeDelete }}
        />
      ) : null}
    </PrintDialog>
  );

  if (inFlow) {
    return (
      <div className="space-y-4">
        {banner}
        {body}
        {dialog}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {banner}
      <div className="min-h-0 flex-1">
        <ResourceScrollContainer>
          {body}
          {dialog}
        </ResourceScrollContainer>
      </div>
    </div>
  );
}

function CatalogPluginDetailView({ pluginId }: { pluginId: string }) {
  const openPlugin = useOpenPluginRoute();
  const [params] = useSearchParams();
  const [installOpen, setInstallOpen] = useState(false);
  const catalogQuery = usePluginCatalogSearch("", { enabled: true });

  const entries = catalogQuery.data?.entries ?? [];
  const requestedMarket = params.get(MARKETPLACE_PARAM);
  const matches = entries.filter((e) => e.pluginId === pluginId);
  const listing = matches.find((e) => e.marketplace === (requestedMarket ?? OFFICIAL_MARKETPLACE)) ?? (requestedMarket === null ? matches[0] : undefined);
  useResourceRouteLabel(listing?.displayName ?? null);

  if (listing?.installed) return <Navigate to={getPluginConfigurationRoutePath({ pluginId })} replace />;
  if (!listing) {
    if (catalogQuery.isError) return <PluginStateCard state="error" message="Couldn't load plugin." onRetry={() => void catalogQuery.refetch()} />;
    return <PluginStateCard state={catalogQuery.data === undefined ? "loading" : "empty"} message={catalogQuery.data === undefined ? "Loading plugin" : "Plugin not found."} />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <CatalogPluginDetailBanner entry={listing} />
      <div className="min-h-0 flex-1">
        <ResourceScrollContainer>
          <CatalogPluginDetail entry={listing} onInstall={() => setInstallOpen(true)} catalogEntries={entries} onOpenPlugin={openPlugin} />
          <AddPluginDialog open={installOpen} initial={listing} onOpenChange={setInstallOpen} />
        </ResourceScrollContainer>
      </div>
    </div>
  );
}

export function PluginsView({ pluginId }: { pluginId?: string } = {}) {
  const { search } = useLocation();
  const navigate = useNavigate();
  const openPlugin = useOpenPluginRoute();
  const returnTriggerRef = useRef<HTMLButtonElement | null>(null);
  const listQuery = usePluginList({ enabled: true });
  const installed = pluginId !== undefined && (listQuery.data?.plugins.some((p) => p.id === pluginId) ?? false);
  // Phones and a Director that ran before get no onboarding, so there a click still opens its page: it must not
  // silently restart a Director that was left on.
  const compact = useIsCompactViewport();
  const directorIsNew = !compact && listQuery.data?.plugins.some((p) => p.id === DIRECTOR_PLUGIN_ID && !p.enabled && !p.ranBefore);

  useEffect(() => {
    if (pluginId !== undefined) return;
    const btn = returnTriggerRef.current;
    returnTriggerRef.current = null;
    if (btn?.isConnected) btn.focus({ preventScroll: true });
  }, [pluginId]);

  if (pluginId !== undefined && installed) return <Navigate to={getPluginConfigurationRoutePath({ pluginId })} replace />;

  const backParams = new URLSearchParams(search);
  backParams.delete(MARKETPLACE_PARAM);

  return (
    <div className="relative -mx-4 -mb-4 -mt-4 flex min-h-0 min-w-0 flex-1 overflow-hidden md:-mx-5 md:-mb-5 md:-mt-5">
      <div className={cn("min-h-0 min-w-0 flex-1 overflow-hidden", pluginId !== undefined && "invisible")}>
        <Suspense fallback={FALLBACK_SKELETON}>
          <ViewportBox>
            <PluginsOverview
              onOpenPlugin={(nextId, trigger, marketplace, query) => {
                // Its onboarding starts on this page, so a click flips its switch instead of opening Settings (David, 2027-01-02).
                if (nextId === DIRECTOR_PLUGIN_ID && directorIsNew) {
                  trigger.closest(':has([role="switch"])')?.querySelector<HTMLElement>('[role="switch"]')?.click();
                  return;
                }
                returnTriggerRef.current = trigger;
                openPlugin(nextId, marketplace, query);
              }}
            />
          </ViewportBox>
        </Suspense>
      </div>

      {pluginId !== undefined ? (
        <div className="absolute inset-0 flex flex-col bg-background">
          <div className={cn(TOOLS_PAGE_BAND_CLASSES, "shrink-0 pt-3 md:pt-4")}>
            <button
              type="button"
              className="-ml-1 inline-flex items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => navigate({ pathname: getPluginsRoutePath(), search: backParams.size ? `?${backParams}` : "" })}
            >
              <Icon name="ChevronLeft" className="size-3" aria-hidden />
              Browse plugins
            </button>
          </div>
          <div className="min-h-0 flex-1">
            <Suspense fallback={FALLBACK_SKELETON}>
              {listQuery.data === undefined && !listQuery.isError ? FALLBACK_SKELETON : <CatalogPluginDetailView key={pluginId} pluginId={pluginId} />}
            </Suspense>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function SkillsView() {
  const { pathname } = useLocation();
  const Container = matchPath(SKILLS_ROUTE_PATH, pathname) !== null || pathname === REGISTRY_SKILLS_ROUTE_PATH ? ViewportBox : ResourceScrollContainer;
  return (
    <div className="-mx-4 -mb-4 -mt-4 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:-mx-5 md:-mb-5 md:-mt-5">
      <div className="min-h-0 flex-1 overflow-hidden">
        <Suspense fallback={FALLBACK_SKELETON}>
          <Container>
            <SkillsLibrary />
          </Container>
        </Suspense>
      </div>
    </div>
  );
}
