import { useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { COMPUTER, type Host } from "@cloudroom/domain";
import type { SystemMachineProvider } from "@cloudroom/server-contract";
import { RETRY_ACTION_ICON } from "@cloudroom/domain/update-state";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { targetsResourceAction } from "@cloudroom/shared-ui/resource-list";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { AddMachineDialog } from "@/components/dialogs/AddMachineDialog";
import { MachineAccessControls } from "@/components/settings/MachineAccessSettings";
import {
  ConnectVpsDialog,
  Step,
  VpsMachineRow,
  useCloudVps,
} from "@/components/settings/VpsSettings";
import { MacAccessControl } from "@/components/settings/CloudroomAccountSettings";
import { OsTile, PlaceChip, osFromPlatform, type OsKind } from "@/components/machines/OsTile";
import { getSettingsSectionRoutePath } from "@/components/settings/settings-sections";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { DESKTOP_DOWNLOAD_URL } from "@/hooks/useDesktopUpdateInfo";
import { useClipboardCopy } from "@/lib/composer/clipboard";
import { appToast } from "@/components/ui/app-toast";
import { MachineLifecycleActions } from "@/components/machines/MachineLifecycleActions";
import {
  MachineRemoveDialog,
  machineRemoveLabel,
} from "@/components/machines/MachineRemoveDialog";
import { MachineStatusDot } from "@/components/machines/MachineStatusDot";
import {
  HOST_PLATFORM_LABELS,
  PRIMARY_REMOVE_DISABLED_REASON,
  machineStatusLabel,
  machineStatusTone,
  useRelativeTimeNow,
} from "@/components/machines/machine-status";
import { MachineRenameDialog } from "@/components/settings/MachineRenameDialog";
import {
  OpenMacButton,
  ViewingMacCard,
  YourMacRow,
  useYourMacs,
  withoutOldCopies,
} from "@/components/settings/YourComputers";
import { MachineIcon } from "@/components/machines/MachineLabel";
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_ROW_CLASS,
  SettingsBadge,
  SettingsSection,
} from "@/components/ui/settings-section";
import {
  useResumeHost,
  useRetryHostCleanup,
  useRetryHostUpdate,
  useSuspendHost,
} from "@/hooks/mutations/host-mutations";
import { useHosts } from "@/hooks/queries/host-queries";
import { useSystemMachineProviders } from "@/hooks/queries/machine-provider-queries";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { getSettingsMachineRoutePath } from "@cloudroom/client-core";
import {
  formatHostUpdateStatus,
  hostCanRetryUpdate,
} from "@/lib/display/machines";

const MACHINE_MENU_ITEM_CLASS = "min-h-9 px-2.5 py-2";

interface MachineRowProps {
  host: Host;
  isPrimary: boolean;
  isThisMachine: boolean;
  showPrimaryBadge: boolean;
  os?: OsKind | null;
  platformLabel: string | null;
  projectCount: number;
  now: number;
  onRename: () => void;
  onRemove: () => void;
  onRetryUpdate: () => void;
  onSuspend: () => void;
  onResume: () => void;
  onRetryCleanup: () => void;
  lifecycleActionPending: boolean;
  retryUpdatePending: boolean;
  machineProvider: SystemMachineProvider | null;
  accessory?: ReactNode;
}

export function MachineRowContent({
  host,
  isPrimary,
  isThisMachine,
  showPrimaryBadge,
  os = null,
  platformLabel,
  projectCount,
  now,
  onRename,
  onRemove,
  onRetryUpdate,
  onSuspend,
  onResume,
  onRetryCleanup,
  lifecycleActionPending,
  retryUpdatePending,
  machineProvider,
  accessory,
}: MachineRowProps) {
  const navigate = useNavigate();
  const detailPath = getSettingsMachineRoutePath(host.id);
  const projectLabel = `${projectCount} ${projectCount === 1 ? "project" : "projects"}`;
  const connectionLabel = machineStatusLabel({ host, now });
  const updateStatus = formatHostUpdateStatus(host);
  const openingRemoveDialog = useRef(false);
  const removeItem = (
    <DropdownMenuItem
      variant="destructive"
      aria-disabled={isPrimary || undefined}
      className={cn(
        MACHINE_MENU_ITEM_CLASS,
        isPrimary && "cursor-not-allowed focus:bg-transparent",
      )}
      onSelect={(event) => {
        if (isPrimary) {
          event.preventDefault();
          return;
        }
        openingRemoveDialog.current = true;
        onRemove();
      }}
    >
      <Icon name="Trash2" aria-hidden />
      <span className="min-w-0 truncate">{machineRemoveLabel(host)}</span>
    </DropdownMenuItem>
  );

  return (
    <div
      data-machine-row
      className={cn(
        "@container group flex min-h-12 w-full min-w-0 cursor-pointer flex-col justify-center px-4 py-2.5 text-sm transition-colors hover:bg-state-hover focus-within:bg-state-hover",
      )}
      onClick={(event) => {
        // Menus render in a portal, but React still bubbles their clicks here: only a click inside the card opens it.
        if (!event.currentTarget.contains(event.target as Node) || targetsResourceAction(event.target)) return;
        navigate(detailPath);
      }}
    >
      <div className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 @xl:flex @xl:items-center @xl:gap-3">
        <Link
          to={detailPath}
          aria-label={`Open ${host.name}`}
          className="flex min-w-0 items-center gap-3 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring @xl:flex-1"
        >
          {os === null ? (
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-foreground">
              <MachineIcon
                host={host}
                machineProvider={machineProvider}
                className="size-4"
              />
            </span>
          ) : (
            <OsTile os={os} />
          )}
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
              <span className="max-w-full truncate text-sm text-foreground">
                {host.name}
              </span>
              <span className="inline-flex max-w-full shrink-0 flex-wrap items-center gap-1.5 empty:hidden">
                {host.type === "persistent" ? <PlaceChip place="local" /> : null}
                {isThisMachine ? <SettingsBadge>This {COMPUTER}</SettingsBadge> : null}
                {showPrimaryBadge && !isThisMachine ? <SettingsBadge>primary</SettingsBadge> : null}
              </span>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-subtle-foreground/75 @xl:gap-x-3">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <MachineStatusDot tone={machineStatusTone(host)} />
                <span className="min-w-0 truncate">{connectionLabel}</span>
              </span>
              {platformLabel === null ? null : (
                <span className="truncate">{platformLabel}</span>
              )}
              <span className="shrink-0">{projectLabel}</span>
              {updateStatus === null ? null : (
                <span className="min-w-0 text-warning-text">{updateStatus}</span>
              )}
            </div>
          </div>
        </Link>
        <div
          data-machine-row-actions
          className="col-span-full flex flex-wrap items-center gap-2 pl-11 empty:hidden @xl:col-auto @xl:shrink-0 @xl:pl-0"
        >
          {accessory}
        </div>
        <div className="col-start-2 row-start-1 flex shrink-0 items-center gap-1.5 @xl:gap-3">
          <div className="opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100">
            <TooltipProvider delayDuration={250}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 shrink-0 data-[state=open]:bg-state-active data-[state=open]:text-foreground"
                    aria-label={`${host.name} actions`}
                  >
                    <Icon name="MoreHorizontal" className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-max min-w-0" onCloseAutoFocus={(event) => {
                  if (openingRemoveDialog.current) event.preventDefault();
                  openingRemoveDialog.current = false;
                }}>
                  <DropdownMenuItem
                    className={MACHINE_MENU_ITEM_CLASS}
                    onSelect={onRename}
                  >
                    <Icon name="Edit" aria-hidden />
                    <span className="min-w-0 truncate">Rename</span>
                  </DropdownMenuItem>
                  {hostCanRetryUpdate(host) ? (
                    <DropdownMenuItem
                      className={MACHINE_MENU_ITEM_CLASS}
                      disabled={retryUpdatePending}
                      onSelect={onRetryUpdate}
                    >
                      <Icon name={RETRY_ACTION_ICON} aria-hidden />
                      <span className="min-w-0 truncate">
                        {retryUpdatePending ? "Retrying update…" : "Retry update"}
                      </span>
                    </DropdownMenuItem>
                  ) : null}
                  <MachineLifecycleActions
                    host={host}
                    machineProvider={machineProvider}
                    pending={lifecycleActionPending}
                    presentation="menu"
                    onSuspend={onSuspend}
                    onResume={onResume}
                    onRetryCleanup={onRetryCleanup}
                  />
                  {isPrimary ? (
                    <Tooltip>
                      <TooltipTrigger asChild>{removeItem}</TooltipTrigger>
                      <TooltipContent side="left">
                        {PRIMARY_REMOVE_DISABLED_REASON}
                      </TooltipContent>
                    </Tooltip>
                  ) : (
                    removeItem
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </TooltipProvider>
          </div>
          <Icon
            name="ChevronRight"
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden
          />
        </div>
      </div>
    </div>
  );
}

export function MachinesSettingsSection() {
  const systemConfig = useSystemConfig();
  const hostsQuery = useHosts({ includeCreating: true });
  const { providers: machineProviders } = useSystemMachineProviders();
  const { localDaemonHostId, platform: localDaemonPlatform } = useHostDaemon();
  const sidebarNavigationQuery = useSidebarNavigation();
  const retryHostUpdate = useRetryHostUpdate();
  const suspendHost = useSuspendHost();
  const resumeHost = useResumeHost();
  const retryHostCleanup = useRetryHostCleanup();
  const [showAllMachines, setShowAllMachines] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Host | null>(null);
  const [removeTargetId, setRemoveTargetId] = useState<string | null>(null);
  const now = useRelativeTimeNow(hostsQuery.dataUpdatedAt);

  const hosts = hostsQuery.data;
  const macs = withoutOldCopies(useYourMacs().data ?? []);
  const vpsConnected = useCloudVps().data?.connected === true;
  const hostIds = new Set(hosts?.map((host) => host.id));
  const macByHostId = new Map(
    macs.flatMap((mac) => (mac.hostId === null ? [] : [[mac.hostId, mac] as const])),
  );
  const otherMacs = macs.filter(
    (mac) => !mac.self && (mac.hostId === null || !hostIds.has(mac.hostId)),
  );
  const serverPrimaryHostId = systemConfig.data?.primaryHostId ?? null;
  const projects = sidebarNavigationQuery.data?.projects;
  const projectCountByHostId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const project of projects ?? []) {
      const hostIds = new Set(project.sources.map((source) => source.hostId));
      for (const hostId of hostIds) {
        counts.set(hostId, (counts.get(hostId) ?? 0) + 1);
      }
    }
    return counts;
  }, [projects]);

  const primaryHostPlatform = systemConfig.data?.primaryHostPlatform ?? null;
  const platformOf = (host: Host) =>
    host.platform ??
    (host.id === localDaemonHostId ? localDaemonPlatform : null) ??
    (host.id === serverPrimaryHostId ? primaryHostPlatform : null);
  const persistentHosts = hosts?.filter((host) => host.type === "persistent");
  const sandboxHosts = hosts?.filter((host) => host.type === "ephemeral");
  const visibleHosts =
    showAllMachines && sandboxHosts !== undefined
      ? [...(persistentHosts ?? []), ...sandboxHosts]
      : (persistentHosts ?? []);
  const showMachineIdentityBadges =
    (persistentHosts?.length ?? 0) > 1 || otherMacs.length > 0;
  const machineProviderById = useMemo(
    () =>
      new Map(
        (machineProviders ?? []).map((provider) => [provider.id, provider]),
      ),
    [machineProviders],
  );
  const renderMachineCards = (rows: readonly Host[]) => (
    <div className={SETTINGS_CARD_CLASS}>
      {rows.map((host) => (
        <MachineRowContent
          key={host.id}
          host={host}
          isPrimary={host.id === serverPrimaryHostId}
          isThisMachine={
            showMachineIdentityBadges && host.id === localDaemonHostId
          }
          showPrimaryBadge={
            showMachineIdentityBadges && host.id === serverPrimaryHostId
          }
          os={host.type === "persistent" ? osFromPlatform(platformOf(host)) : null}
          platformLabel={HOST_PLATFORM_LABELS[platformOf(host) ?? "unknown"]}
          projectCount={projectCountByHostId.get(host.id) ?? 0}
          now={now}
          onRename={() => {
            setRenameTarget(host);
          }}
          onRemove={() => {
            setRemoveTargetId(host.id);
          }}
          onRetryUpdate={() =>
            retryHostUpdate.mutate(host.id, {
              onSuccess: () => {
                appToast.success(`Update retry requested for ${host.name}`);
              },
            })
          }
          retryUpdatePending={
            retryHostUpdate.isPending && retryHostUpdate.variables === host.id
          }
          onSuspend={() =>
            suspendHost.mutate(host.id, {
              onSuccess: () => appToast.success(`${host.name} suspended`),
            })
          }
          onResume={() =>
            resumeHost.mutate(host.id, {
              onSuccess: () => appToast.success(`${host.name} resumed`),
            })
          }
          onRetryCleanup={() =>
            retryHostCleanup.mutate(host.id, {
              onSuccess: () =>
                appToast.success(`Cleanup retried for ${host.name}`),
            })
          }
          lifecycleActionPending={
            (suspendHost.isPending && suspendHost.variables === host.id) ||
            (resumeHost.isPending && resumeHost.variables === host.id) ||
            (retryHostCleanup.isPending &&
              retryHostCleanup.variables === host.id)
          }
          machineProvider={
            host.machineProviderId === null
              ? null
              : (machineProviderById.get(host.machineProviderId) ?? null)
          }
          accessory={
            <>
              {macByHostId.has(host.id) ? (
                <OpenMacButton mac={macByHostId.get(host.id)!} />
              ) : null}
              {host.id === serverPrimaryHostId ? <MacAccessControl /> : null}
            </>
          }
        />
      ))}
      {otherMacs.map((mac) => (
        <YourMacRow key={mac.handle} mac={mac} />
      ))}
      <VpsMachineRow />
      <CloudRow />
      <AddPlaceRow />
    </div>
  );

  return (
    <>
      <ViewingMacCard />
      <SettingsSection
        plain
        title={<span className="text-base">Run threads on</span>}
        description={
          <>
            Computers your agents can use. Pick <PlaceChip place="local" className="mx-0.5" />
            {vpsConnected ? ", " : " or "}
            <PlaceChip place="cloud" className="mx-0.5" />
            {vpsConnected ? (
              <>
                , or <PlaceChip place="vps" className="mx-0.5" />
              </>
            ) : null}{" "}
            when you start a thread.
          </>
        }
        bodyClassName="flex flex-col gap-3"
      >
        {hosts === undefined ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (
          renderMachineCards(visibleHosts)
        )}
        {sandboxHosts !== undefined && sandboxHosts.length > 0 ? (
          <button
            type="button"
            aria-expanded={showAllMachines}
            onClick={() => setShowAllMachines((previous) => !previous)}
            className="-ml-1 inline-flex items-center gap-1.5 self-start rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            <Icon
              name="ChevronDown"
              className={cn(
                "size-3.5 transition-transform",
                showAllMachines && "rotate-180",
              )}
              aria-hidden
            />
            <span>
              {showAllMachines ? "Show fewer machines" : "Show all machines"}
            </span>
          </button>
        ) : null}
      </SettingsSection>

      <MachineRenameDialog
        target={renameTarget}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null);
        }}
      />

      <MachineRemoveDialog
        key={removeTargetId}
        target={hosts?.find(host => host.id === removeTargetId) ?? null}
        onOpenChange={(open) => {
          if (!open) setRemoveTargetId(null);
        }}
      />
    </>
  );
}

const ADD_ROW_CLASS = cn(
  SETTINGS_CARD_ROW_CLASS,
  "w-full text-left text-foreground transition-colors hover:bg-state-hover",
);
const PLUS_TILE = (
  <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-border">
    <Icon name="Plus" className="size-4" aria-hidden />
  </span>
);

function CloudRow() {
  const account = useCloudroomAccount();
  const navigate = useNavigate();
  if (!account.data?.account || account.data.signingIn) return null;
  const ready = account.data.ready === true;
  return (
    <button
      type="button"
      onClick={() =>
        navigate(getSettingsSectionRoutePath(ready ? "cloud-environment" : "account"))
      }
      className={ADD_ROW_CLASS}
    >
      <OsTile os="cloud" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="max-w-full truncate text-sm text-foreground">Cloudroom Cloud</span>
          <PlaceChip place="cloud" />
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-subtle-foreground/75">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <MachineStatusDot connected={ready} />
            <span className={cn(!ready && "text-warning-text")}>
              {ready ? "Connected" : "Unavailable"}
            </span>
          </span>
          <span className="shrink-0">Uses Cloud Credits</span>
        </div>
      </div>
      <Icon name="ChevronRight" className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}

function AddPlaceRow() {
  const account = useCloudroomAccount();
  const vps = useCloudVps();
  const [connectingVps, setConnectingVps] = useState(false);
  const [addingMachine, setAddingMachine] = useState(false);
  const [addingComputer, setAddingComputer] = useState(false);
  if (!account.data?.account || account.data.signingIn) {
    return (
      <>
        <button type="button" className={ADD_ROW_CLASS} onClick={() => setAddingMachine(true)}>
          {PLUS_TILE}
          Add a machine
        </button>
        <AddMachineDialog open={addingMachine} onOpenChange={setAddingMachine} />
      </>
    );
  }
  const canAddVps = vps.isSuccess && !vps.data.connected;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={ADD_ROW_CLASS}>
            {PLUS_TILE}
            Add a machine
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-80 p-1.5">
          <DropdownMenuItem
            className="items-start gap-2.5 px-2.5 py-2"
            onSelect={() => setAddingComputer(true)}
          >
            <Icon name="Laptop" className="mt-0.5" aria-hidden />
            <span className="min-w-0">
              <span className="block text-sm text-foreground">Add a {COMPUTER}</span>
              <span className="block text-xs text-muted-foreground">
                Install Cloudroom on it and sign in with this account.
              </span>
            </span>
          </DropdownMenuItem>
          {canAddVps ? (
            <DropdownMenuItem
              className="items-start gap-2.5 px-2.5 py-2"
              onSelect={() => setConnectingVps(true)}
            >
              <Icon name="Server" className="mt-0.5" aria-hidden />
              <span className="min-w-0">
                <span className="block text-sm text-foreground">Connect a VPS</span>
                <span className="block text-xs text-muted-foreground">
                  Run Cloud threads on your own server.
                </span>
              </span>
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <ConnectVpsDialog open={connectingVps} onOpenChange={setConnectingVps} />
      <AddComputerDialog
        email={account.data.account.email}
        open={addingComputer}
        onOpenChange={setAddingComputer}
      />
    </>
  );
}

// The download is for the other computer, so this explains the steps there instead of downloading here (#1218).
function AddComputerDialog({
  email,
  open,
  onOpenChange,
}: {
  email: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { copied, copy } = useClipboardCopy({ text: DESKTOP_DOWNLOAD_URL });
  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal={false}>
      {/* The "Add a machine" menu takes focus back as it closes. Losing focus must not close this dialog (#1116). */}
      <DialogContent
        className="max-w-md"
        onFocusOutside={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Add a {COMPUTER}</DialogTitle>
          <DialogDescription>On the other {COMPUTER}:</DialogDescription>
        </DialogHeader>
        <ol className="flex flex-col gap-4">
          <Step n={1} title="Download Cloudroom">
            <div>
              <Button size="sm" onClick={() => void copy()}>
                {copied ? "Copied" : "Copy link"}
              </Button>
            </div>
          </Step>
          <Step n={2} title="Sign in with this account" detail={email} />
        </ol>
      </DialogContent>
    </Dialog>
  );
}

export function AdvancedMachineSettings() {
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm text-foreground">Remote hosts</p>
          <p className="text-xs text-subtle-foreground/75">Run Local threads on another computer, through this app.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => setAddDialogOpen(true)}>
          Add a machine
        </Button>
      </div>
      <MachineAccessControls />
      <AddMachineDialog open={addDialogOpen} onOpenChange={setAddDialogOpen} />
    </div>
  );
}
