import { MachineLifecycleNoticeContent } from "@/components/machines/MachineLifecycleNotice";
import {
  useEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import type { Host, PermissionMode, ProviderInfo } from "@cloudroom/domain";
import type { SystemMachineProvider } from "@cloudroom/server-contract";
import type {
  HostPlatform,
  ProviderCliStatusResponse,
} from "@cloudroom/host-daemon-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Pill } from "@cloudroom/shared-ui/pill";
import { ResourceOverflowMenu } from "@cloudroom/shared-ui/resource-list";
import { MachineLifecycleActions } from "@/components/machines/MachineLifecycleActions";
import {
  MachineRemoveDialog,
  machineRemovalConsequences,
  machineRemoveLabel,
} from "@/components/machines/MachineRemoveDialog";
import { MachineStatusDot } from "@/components/machines/MachineStatusDot";
import {
  machineStatusLabel,
  machineStatusTone,
} from "@/components/machines/machine-status";
import { MachineLabel } from "@/components/machines/MachineLabel";
import { PageShell } from "@/components/ui/page-shell.js";
import {
  SettingsBadge,
  SettingsDetailRow,
  SettingsRow,
  SettingsRowList,
  SettingsSection,
} from "@/components/ui/settings-section";
import { appToast } from "@/components/ui/app-toast";
import { MachineRenameDialog } from "@/components/settings/MachineRenameDialog";
import { MacAccessSection } from "@/components/settings/CloudroomAccountSettings";
import {
  useRenameHost,
  useResumeHost,
  useRetryHostCleanup,
  useRetryHostUpdate,
  useSuspendHost,
  useUpdateHostPermissionCeiling,
} from "@/hooks/mutations/host-mutations";
import { useHosts } from "@/hooks/queries/host-queries";
import { useSystemMachineProviders } from "@/hooks/queries/machine-provider-queries";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import {
  useSystemConfig,
  useSystemProviders,
} from "@/hooks/queries/system-queries";
import {
  hasProviderCliAction,
  isProviderCliUpdateIssue,
  useProviderCliInstallRunner,
} from "@/components/provider-cli/provider-cli-install";
import { providerCliJobKey } from "@/components/provider-cli/provider-cli-install-store";
import {
  useUpdateInventory,
  type UpdateInventoryMachine,
} from "@/hooks/useUpdateInventory";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import {
  formatHostUpdateStatus,
  hostCanRetryUpdate,
} from "@/lib/host-update-status";
import {
  getMutationErrorMessage,
  showMutationErrorToast,
} from "@/lib/mutation-errors";
import { PERMISSION_MODE_OPTIONS } from "@/lib/permission-mode-options";
import { formatRelativeTime } from "@/lib/relative-time";
import { ProviderIconMark } from "@/components/settings/ProviderIconMark";
import { getProviderIconInfo } from "@/lib/provider-icon";
import {
  getSettingsProjectRoutePath,
  getSettingsRoutePath,
} from "@/lib/route-paths";

const PRIMARY_REMOVE_DISABLED_REASON =
  "Cloudroom's primary machine can't be removed.";
const PERMISSION_LIMIT_DESCRIPTION =
  "The most a Local thread on this machine may run with. Threads that ask for more resolve down to it, and a provider that supports nothing this low can't run here.";
const WARNING_PILL_CLASS =
  "border-attention/50 bg-surface-attention text-warning-text";
const PLATFORM_LABELS: Record<HostPlatform, string | null> = {
  darwin: "macOS",
  linux: "Linux",
  wsl: "WSL",
  win32: "Windows",
  unknown: null,
};

function useRelativeTimeNow(dataUpdatedAt: number): number {
  const [tickNow, setTickNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setTickNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  return Math.max(tickNow, dataUpdatedAt || 0);
}

function collectInstalledProviders(
  status: ProviderCliStatusResponse | null | undefined,
  roster: readonly ProviderInfo[] | undefined,
) {
  if (!status) return [];
  return Object.entries(status).flatMap(([providerId, entry]) => {
    if (!entry.installed) return [];
    const provider = roster?.find((candidate) => candidate.id === providerId);
    const ProviderIcon = getProviderIconInfo(
      "agent",
      providerId,
      provider ?? null,
    )?.icon;
    return [{ ...entry, providerId, provider, ProviderIcon }];
  });
}

function MachinePageFrame({
  className,
  after,
  children,
}: {
  className?: string;
  after?: ReactNode;
  children: ReactNode;
}) {
  return (
    <PageShell contentClassName="pt-4 md:pt-5">
      <div className={cn("mx-auto w-full max-w-3xl", className)}>
        {children}
      </div>
      {after}
    </PageShell>
  );
}

function MachinesBackLink() {
  return (
    <Link
      to={getSettingsRoutePath("machines")}
      className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <Icon name="ChevronLeft" className="size-3.5" />
      Machines
    </Link>
  );
}

function PermissionLimitCards({
  disabled,
  onSelect,
  value,
}: {
  disabled: boolean;
  onSelect: (permissionMode: PermissionMode) => void;
  value: PermissionMode;
}) {
  return (
    <div role="radiogroup" aria-label="Permission limit">
      <SettingsRowList>
        {PERMISSION_MODE_OPTIONS.map((option) => {
          const selected = option.value === value;
          return (
            <SettingsRow key={option.value} className="items-start">
              <button
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => {
                  if (!selected) onSelect(option.value);
                }}
                className={cn(
                  "flex w-full items-start gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  disabled && "opacity-70",
                )}
              >
                <span
                  className={cn(
                    "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                    selected ? "border-foreground" : "border-input",
                  )}
                >
                  {selected ? (
                    <span className="size-2 rounded-full bg-foreground" />
                  ) : null}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm text-foreground">
                    {option.label}
                  </span>
                  {option.description ? (
                    <span className="mt-0.5 block text-xs leading-snug text-subtle-foreground/75">
                      {option.description}
                    </span>
                  ) : null}
                </span>
              </button>
            </SettingsRow>
          );
        })}
      </SettingsRowList>
    </div>
  );
}

function InstalledProviderClis({
  host,
  machine,
  isLocalDaemon,
  providerRoster,
}: {
  host: Host;
  machine: UpdateInventoryMachine | undefined;
  isLocalDaemon: boolean;
  providerRoster: readonly ProviderInfo[] | undefined;
}) {
  const { busyJobKeys, startInstall } = useProviderCliInstallRunner();

  if (host.status !== "connected")
    return <span>Unavailable while offline</span>;
  if (machine?.statusPending) return <span>Checking…</span>;
  if (machine?.statusError) return <span>Status unavailable</span>;

  const installedProviders = collectInstalledProviders(
    machine?.providerStatus,
    providerRoster,
  );
  const updateIssues = (machine?.issues ?? []).filter(isProviderCliUpdateIssue);
  const actionableUpdateIssues = updateIssues.filter(hasProviderCliAction);
  const updatingRemoteClis = actionableUpdateIssues.some((issue) => {
    return busyJobKeys.has(providerCliJobKey(host.id, issue.provider));
  });

  return (
    <>
      {installedProviders.length > 0 ? (
        <span className="flex min-w-0 flex-wrap items-center justify-start gap-x-3 gap-y-1 sm:justify-end">
          {installedProviders.map((entry) => (
            <span
              key={entry.providerId}
              className="inline-flex min-w-0 items-center gap-1.5"
            >
              {entry.ProviderIcon ? (
                <span
                  data-provider-icon={entry.providerId}
                  aria-hidden
                  className="flex size-3.5 shrink-0 items-center justify-center"
                >
                  {entry.provider === undefined ? (
                    <entry.ProviderIcon className="size-3.5" />
                  ) : (
                    <ProviderIconMark
                      provider={entry.provider}
                      icon={entry.ProviderIcon}
                      className="size-3.5"
                    />
                  )}
                </span>
              ) : null}
              <span>{entry.displayName}</span>
              {entry.currentVersion ? (
                <span>{entry.currentVersion}</span>
              ) : null}
            </span>
          ))}
        </span>
      ) : (
        <span>None installed</span>
      )}
      {updateIssues.length > 0 ? (
        isLocalDaemon ? (
          <Link
            to={getSettingsRoutePath("providers")}
            className="shrink-0 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            <Pill
              variant="outline"
              size="sm"
              className={cn(
                WARNING_PILL_CLASS,
                "transition-colors hover:border-attention hover:text-foreground",
              )}
            >
              {updateIssues.length} to fix
            </Pill>
          </Link>
        ) : actionableUpdateIssues.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
            disabled={updatingRemoteClis}
            onClick={() => {
              for (const issue of actionableUpdateIssues) {
                startInstall({ hostId: host.id, issue });
              }
            }}
          >
            {updatingRemoteClis
              ? "Updating…"
              : actionableUpdateIssues.length === 1
                ? "Update"
                : `Update all (${actionableUpdateIssues.length})`}
          </Button>
        ) : (
          <Pill variant="outline" size="sm" className={WARNING_PILL_CLASS}>
            {updateIssues.length} to update manually
          </Pill>
        )
      ) : null}
    </>
  );
}

export function MachineSettingsHeader({
  host,
  machineProvider,
  platformLabel,
  now,
  isThisMachine,
  showPrimaryBadge,
  lifecycleNotice,
  lifecycleActionPending,
  onSuspend,
  onResume,
  onRetryCleanup,
  onRename,
}: {
  host: Host;
  machineProvider: SystemMachineProvider | null;
  platformLabel: string | null;
  now: number;
  isPrimary: boolean;
  isThisMachine: boolean;
  showPrimaryBadge: boolean;
  lifecycleNotice: ComponentProps<
    typeof MachineLifecycleNoticeContent
  >["notice"];
  lifecycleActionPending: boolean;
  onSuspend: () => void;
  onResume: () => void;
  onRetryCleanup: () => void;
  onRename: () => void;
}) {
  const parts = [machineStatusLabel({ host, now })];
  if (platformLabel !== null) parts.push(platformLabel);
  parts.push(
    `paired ${formatRelativeTime({ timestamp: host.createdAt, now })}`,
  );

  return (
    <div className="space-y-3">
      <MachinesBackLink />
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="min-w-0 text-sm font-semibold text-foreground">
              <MachineLabel host={host} machineProvider={machineProvider} />
            </h1>
            {isThisMachine ? <SettingsBadge>This machine</SettingsBadge> : null}
            {showPrimaryBadge ? <SettingsBadge>Primary</SettingsBadge> : null}
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <MachineStatusDot tone={machineStatusTone(host)} />
            <p className="min-w-0 text-xs text-subtle-foreground/75">
              {parts.join(" · ")}
            </p>
          </div>
          <MachineLifecycleNoticeContent notice={lifecycleNotice} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <MachineLifecycleActions
            host={host}
            machineProvider={machineProvider}
            pending={lifecycleActionPending}
            presentation="buttons"
            onSuspend={onSuspend}
            onResume={onResume}
            onRetryCleanup={onRetryCleanup}
          />
          <ResourceOverflowMenu
            label={`${host.name} actions`}
            items={[{ label: "Rename", icon: "Edit", onSelect: onRename }]}
          />
        </div>
      </div>
    </div>
  );
}

function MachineSettingsContent({ hostId }: { hostId: string | undefined }) {
  const navigate = useNavigate();
  const hostsQuery = useHosts({ includeCreating: true });
  const { providers: machineProviders } = useSystemMachineProviders();
  const systemConfig = useSystemConfig();
  const { localDaemonHostId, platform: localDaemonPlatform } = useHostDaemon();
  const sidebarNavigationQuery = useSidebarNavigation();
  const updateInventory = useUpdateInventory({ includeCreating: true });
  const providerRoster = useSystemProviders().data;
  const renameHost = useRenameHost();
  const retryHostUpdate = useRetryHostUpdate();
  const suspendHost = useSuspendHost();
  const resumeHost = useResumeHost();
  const retryHostCleanup = useRetryHostCleanup();
  const updatePermissionCeiling = useUpdateHostPermissionCeiling();
  const [renameOpen, setRenameOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const now = useRelativeTimeNow(hostsQuery.dataUpdatedAt);
  const hosts = hostsQuery.data;

  if (hosts === undefined) {
    return (
      <MachinePageFrame>
        <p className="text-sm text-muted-foreground">Loading…</p>
      </MachinePageFrame>
    );
  }

  const host = hosts.find((candidate) => candidate.id === hostId) ?? null;
  if (host === null) {
    if (removeOpen) return <Navigate to={getSettingsRoutePath("machines")} replace />;
    return (
      <MachinePageFrame className="space-y-3">
        <MachinesBackLink />
        <p className="text-sm text-muted-foreground">
          Machine is no longer paired.
        </p>
      </MachinePageFrame>
    );
  }

  const primaryHostId = systemConfig.data?.primaryHostId ?? null;
  const isPrimary = host.id === primaryHostId;
  const showMachineIdentityBadges = hosts.length > 1;
  const machineProvider =
    host.machineProviderId === null
      ? null
      : (machineProviders?.find(
          (provider) => provider.id === host.machineProviderId,
        ) ?? null);
  const platformLabel =
    host.id === localDaemonHostId && localDaemonPlatform !== null
      ? PLATFORM_LABELS[localDaemonPlatform]
      : isPrimary && systemConfig.data?.primaryHostPlatform
        ? PLATFORM_LABELS[systemConfig.data.primaryHostPlatform]
        : null;
  const projects = (sidebarNavigationQuery.data?.projects ?? []).filter(
    (project) => project.sources.some((source) => source.hostId === host.id),
  );
  const machine = updateInventory.machines.find(
    (candidate) => candidate.host.id === host.id,
  );
  const updateStatus = formatHostUpdateStatus(host);

  return (
    <MachinePageFrame
      className="space-y-6 pb-10"
      after={
        <>
          <MachineRenameDialog
            target={renameOpen ? host : null}
            pending={renameHost.isPending}
            errorMessage={
              renameHost.isError
                ? getMutationErrorMessage({
                    error: renameHost.error,
                    fallbackMessage: "Couldn't rename the machine.",
                  })
                : null
            }
            onOpenChange={(open) => {
              if (!open && !renameHost.isPending) setRenameOpen(false);
            }}
            onRename={(target, name) =>
              renameHost.mutate(
                { hostId: target.id, name },
                { onSuccess: () => setRenameOpen(false) },
              )
            }
          />
          <MachineRemoveDialog
            key={removeOpen ? host.id : null}
            target={removeOpen ? host : null}
            onOpenChange={setRemoveOpen}
            onRemoved={() => navigate(getSettingsRoutePath("machines"))}
          />
        </>
      }
    >
      <MachineSettingsHeader
        host={host}
        machineProvider={machineProvider}
        platformLabel={platformLabel}
        now={now}
        isPrimary={isPrimary}
        isThisMachine={
          showMachineIdentityBadges && host.id === localDaemonHostId
        }
        showPrimaryBadge={showMachineIdentityBadges && isPrimary}
        lifecycleNotice={{
          phase: host.lifecycle.phase,
          message: host.lifecycle.message ?? null,
        }}
        lifecycleActionPending={
          suspendHost.isPending ||
          resumeHost.isPending ||
          retryHostCleanup.isPending
        }
        onSuspend={() => suspendHost.mutate(host.id)}
        onResume={() => resumeHost.mutate(host.id)}
        onRetryCleanup={() => retryHostCleanup.mutate(host.id)}
        onRename={() => {
          renameHost.reset();
          setRenameOpen(true);
        }}
      />

      {isPrimary ? <MacAccessSection /> : null}

      <SettingsSection
        title="Permission limit"
        description={PERMISSION_LIMIT_DESCRIPTION}
      >
        <PermissionLimitCards
          value={host.maxPermissionMode}
          disabled={updatePermissionCeiling.isPending}
          onSelect={(maxPermissionMode) =>
            updatePermissionCeiling.mutate(
              { hostId: host.id, maxPermissionMode },
              {
                onError: (error) => {
                  showMutationErrorToast({
                    error,
                    fallbackMessage: `Couldn't change the permission limit for ${host.name}.`,
                  });
                },
              },
            )
          }
        />
      </SettingsSection>

      <SettingsSection title="Provider CLIs">
        <SettingsRowList>
          <SettingsDetailRow label="Installed">
            <InstalledProviderClis
              host={host}
              machine={machine}
              isLocalDaemon={host.id === localDaemonHostId}
              providerRoster={providerRoster}
            />
          </SettingsDetailRow>
        </SettingsRowList>
      </SettingsSection>

      <SettingsSection title="Machine information">
        <SettingsRowList>
          <SettingsDetailRow label="Projects">
            {projects.length === 0 ? (
              <span>None</span>
            ) : (
              <span className="min-w-0 truncate">
                {projects.map((project, index) => (
                  <span key={project.id}>
                    {index > 0 ? " · " : ""}
                    <Link
                      to={getSettingsProjectRoutePath(project.id)}
                      className="hover:text-foreground"
                    >
                      {project.name}
                    </Link>
                  </span>
                ))}
              </span>
            )}
          </SettingsDetailRow>
          <SettingsDetailRow label="Updates">
            <span>{updateStatus ?? "Up to date"}</span>
            {hostCanRetryUpdate(host) ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-xs"
                disabled={retryHostUpdate.isPending}
                onClick={() =>
                  retryHostUpdate.mutate(host.id, {
                    onSuccess: () => {
                      appToast.success(
                        `Update retry requested for ${host.name}`,
                      );
                    },
                  })
                }
              >
                {retryHostUpdate.isPending ? "Retrying…" : "Retry update"}
              </Button>
            ) : null}
          </SettingsDetailRow>
        </SettingsRowList>
      </SettingsSection>

      <SettingsSection
        title="Danger zone"
        description={
          isPrimary
            ? PRIMARY_REMOVE_DISABLED_REASON
            : `Revokes ${host.name}'s access to this server. ${machineRemovalConsequences(host)}`
        }
      >
        <SettingsRowList>
          <SettingsRow>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={isPrimary}
              onClick={() => setRemoveOpen(true)}
            >
              {machineRemoveLabel(host)}
            </Button>
          </SettingsRow>
        </SettingsRowList>
      </SettingsSection>
    </MachinePageFrame>
  );
}

export function MachineSettingsView() {
  const { hostId } = useParams<{ hostId: string }>();
  return <MachineSettingsContent key={hostId ?? ""} hostId={hostId} />;
}
