import { useState, type ComponentProps } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { getSettingsProjectRoutePath, getSettingsRoutePath } from "@cloudroom/client-core";
import type { Host, PermissionMode, ProviderInfo } from "@cloudroom/domain";
import type { ProviderCliStatusResponse } from "@cloudroom/host-daemon-contract";
import type { SystemMachineProvider } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Pill } from "@cloudroom/shared-ui/pill";
import { ResourceOverflowMenu } from "@cloudroom/shared-ui/resource-list";
import { MachineLabel } from "@/components/machines/MachineLabel";
import { MachineLifecycleActions } from "@/components/machines/MachineLifecycleActions";
import { MachineLifecycleNoticeContent } from "@/components/machines/MachineLifecycleNotice";
import { MachineRemoveDialog, machineRemovalConsequences, machineRemoveLabel } from "@/components/machines/MachineRemoveDialog";
import { MachineStatusDot } from "@/components/machines/MachineStatusDot";
import { HOST_PLATFORM_LABELS, PRIMARY_REMOVE_DISABLED_REASON, machineStatusLabel, machineStatusTone, useRelativeTimeNow } from "@/components/machines/machine-status";
import { hasProviderCliAction, isProviderCliUpdateIssue, useProviderCliInstallRunner } from "@/components/provider-cli/provider-cli-install";
import { providerCliJobKey } from "@/components/provider-cli/provider-cli-install-store";
import { MacAccessSection } from "@/components/settings/CloudroomAccountSettings";
import { MachineRenameDialog } from "@/components/settings/MachineRenameDialog";
import { ProviderIconMark } from "@/components/settings/ProviderIconMark";
import { appToast } from "@/components/ui/app-toast";
import { CopyButton } from "@/components/ui/copy-button";
import { SettingsBadge, SettingsDetailRow, SettingsRow, SettingsRowList, SettingsSection } from "@/components/ui/settings-section";
import { useResumeHost, useRetryHostCleanup, useRetryHostUpdate, useSuspendHost, useUpdateHostPermissionCeiling } from "@/hooks/mutations/host-mutations";
import { useHosts } from "@/hooks/queries/host-queries";
import { useSystemMachineProviders } from "@/hooks/queries/machine-provider-queries";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { useSystemConfig, useSystemProviders } from "@/hooks/queries/system-queries";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { useUpdateInventory, type UpdateInventoryMachine } from "@/hooks/useUpdateInventory";
import { PERMISSION_MODE_OPTIONS } from "@/lib/composer/labels";
import { showMutationErrorToast } from "@/lib/display/errors";
import { formatHostUpdateStatus, hostCanRetryUpdate, hostRepairCommand, hostUpdateIsStalled } from "@/lib/display/machines";
import { getProviderIconInfo } from "@/lib/display/provider-icons";
import { formatRelativeTime } from "@/lib/threads/time";
import { DangerZoneSection, SettingsDetailFrame } from "./settings-detail-layout";

const LIMIT_COPY =
  "The most a Local thread on this machine may run with. Threads that ask for more resolve down to it, and a provider that supports nothing this low can't run here.";
const WARN_PILL = "border-attention/50 bg-surface-attention text-warning-text";

function installedCliRows(status: ProviderCliStatusResponse | null | undefined, roster: readonly ProviderInfo[] | undefined) {
  if (!status) return [];
  return Object.entries(status).flatMap(([id, entry]) => {
    if (!entry.installed) return [];
    const provider = roster?.find((p) => p.id === id);
    const Glyph = getProviderIconInfo("agent", id, provider ?? null)?.icon;
    return [{ ...entry, id, provider, Glyph }];
  });
}

function PermissionLimitList({ disabled, onSelect, value }: { disabled: boolean; onSelect: (mode: PermissionMode) => void; value: PermissionMode }) {
  return (
    <div role="radiogroup" aria-label="Permission limit">
      <SettingsRowList>
        {PERMISSION_MODE_OPTIONS.map((opt) => {
          const active = opt.value === value;
          return (
            <SettingsRow key={opt.value} className="items-start">
              <button
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                onClick={() => !active && onSelect(opt.value)}
                className={cn("flex w-full items-start gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring", disabled && "opacity-70")}
              >
                <span className={cn("mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border", active ? "border-foreground" : "border-input")}>
                  {active ? <span className="size-2 rounded-full bg-foreground" /> : null}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm text-foreground">{opt.label}</span>
                  {opt.description ? <span className="mt-0.5 block text-xs leading-snug text-subtle-foreground/75">{opt.description}</span> : null}
                </span>
              </button>
            </SettingsRow>
          );
        })}
      </SettingsRowList>
    </div>
  );
}

function ProviderClisRow({
  host,
  inventory,
  isLocalDaemon,
  roster,
}: {
  host: Host;
  inventory: UpdateInventoryMachine | undefined;
  isLocalDaemon: boolean;
  roster: readonly ProviderInfo[] | undefined;
}) {
  const { busyJobKeys, startInstall } = useProviderCliInstallRunner();
  if (host.status !== "connected") return <span>Unavailable while offline</span>;
  if (inventory?.statusPending) return <span>Checking…</span>;
  if (inventory?.statusError) return <span>Status unavailable</span>;

  const installed = installedCliRows(inventory?.providerStatus, roster);
  const issues = (inventory?.issues ?? []).filter(isProviderCliUpdateIssue);
  const actionable = issues.filter(hasProviderCliAction);
  const updating = actionable.some((issue) => busyJobKeys.has(providerCliJobKey(host.id, issue.provider)));

  return (
    <>
      {installed.length > 0 ? (
        <span className="flex min-w-0 flex-wrap items-center justify-start gap-x-3 gap-y-1 sm:justify-end">
          {installed.map((entry) => (
            <span key={entry.id} className="inline-flex min-w-0 items-center gap-1.5">
              {entry.Glyph ? (
                <span data-provider-icon={entry.id} aria-hidden className="flex size-3.5 shrink-0 items-center justify-center">
                  {entry.provider ? <ProviderIconMark provider={entry.provider} icon={entry.Glyph} className="size-3.5" /> : <entry.Glyph className="size-3.5" />}
                </span>
              ) : null}
              <span>{entry.displayName}</span>
              {entry.currentVersion ? <span>{entry.currentVersion}</span> : null}
            </span>
          ))}
        </span>
      ) : (
        <span>None installed</span>
      )}

      {issues.length > 0 ? (
        isLocalDaemon ? (
          <Link to={getSettingsRoutePath("providers")} className="shrink-0 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2">
            <Pill variant="outline" size="sm" className={cn(WARN_PILL, "transition-colors hover:border-attention hover:text-foreground")}>
              {issues.length} to fix
            </Pill>
          </Link>
        ) : actionable.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
            disabled={updating}
            onClick={() => actionable.forEach((issue) => startInstall({ hostId: host.id, issue }))}
          >
            {updating ? "Updating…" : actionable.length === 1 ? "Update" : `Update all (${actionable.length})`}
          </Button>
        ) : (
          <Pill variant="outline" size="sm" className={WARN_PILL}>
            {issues.length} to update manually
          </Pill>
        )
      ) : null}
    </>
  );
}

export interface MachineSettingsHeaderProps {
  host: Host;
  machineProvider: SystemMachineProvider | null;
  platformLabel: string | null;
  now: number;
  isPrimary: boolean;
  isThisMachine: boolean;
  showPrimaryBadge: boolean;
  lifecycleNotice: ComponentProps<typeof MachineLifecycleNoticeContent>["notice"];
  lifecycleActionPending: boolean;
  onSuspend: () => void;
  onResume: () => void;
  onRetryCleanup: () => void;
  onRename: () => void;
}

export function MachineSettingsHeader(props: MachineSettingsHeaderProps) {
  const { host, machineProvider, platformLabel, now } = props;
  const meta = [machineStatusLabel({ host, now }), platformLabel, `paired ${formatRelativeTime({ timestamp: host.createdAt, now })}`]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="flex min-w-0 items-start justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="min-w-0 text-sm font-semibold text-foreground"><MachineLabel host={host} machineProvider={machineProvider} /></h1>
          {props.isThisMachine ? <SettingsBadge>This machine</SettingsBadge> : null}
          {props.showPrimaryBadge ? <SettingsBadge>Primary</SettingsBadge> : null}
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <MachineStatusDot tone={machineStatusTone(host)} />
          <p className="min-w-0 text-xs text-subtle-foreground/75">{meta}</p>
        </div>
        <MachineLifecycleNoticeContent notice={props.lifecycleNotice} />
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <MachineLifecycleActions
          host={host}
          machineProvider={machineProvider}
          pending={props.lifecycleActionPending}
          presentation="buttons"
          onSuspend={props.onSuspend}
          onResume={props.onResume}
          onRetryCleanup={props.onRetryCleanup}
        />
        <ResourceOverflowMenu label={`${host.name} actions`} items={[{ label: "Rename", icon: "Edit", onSelect: props.onRename }]} />
      </div>
    </div>
  );
}

function MachineDetailContent({ hostId }: { hostId: string | undefined }) {
  const navigate = useNavigate();
  const hostsQuery = useHosts({ includeCreating: true });
  const { providers: machineProviders } = useSystemMachineProviders();
  const configQuery = useSystemConfig();
  const { localDaemonHostId, platform: localPlatform } = useHostDaemon();
  const sidebarQuery = useSidebarNavigation();
  const inventory = useUpdateInventory({ includeCreating: true });
  const roster = useSystemProviders().data;

  const retryUpdate = useRetryHostUpdate();
  const suspend = useSuspendHost();
  const resume = useResumeHost();
  const retryCleanup = useRetryHostCleanup();
  const updateCeiling = useUpdateHostPermissionCeiling();

  const [renameOpen, setRenameOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);

  const now = useRelativeTimeNow(hostsQuery.dataUpdatedAt);
  const hosts = hostsQuery.data;
  const machinesPath = getSettingsRoutePath("machines");

  if (!hosts) {
    return (
      <SettingsDetailFrame>
        <p className="text-sm text-muted-foreground">Loading…</p>
      </SettingsDetailFrame>
    );
  }

  const host = hosts.find((h) => h.id === hostId) ?? null;
  if (!host) {
    if (removeOpen) return <Navigate to={machinesPath} replace />;
    return (
      <SettingsDetailFrame backLabel="Machines" backTo={machinesPath} className="space-y-3">
        <p className="text-sm text-muted-foreground">Machine is no longer paired.</p>
      </SettingsDetailFrame>
    );
  }

  const primaryId = configQuery.data?.primaryHostId ?? null;
  const isPrimary = host.id === primaryId;
  const multi = hosts.length > 1;
  const machineProvider = host.machineProviderId ? (machineProviders?.find((p) => p.id === host.machineProviderId) ?? null) : null;
  const platformLabel =
    host.id === localDaemonHostId && localPlatform
      ? HOST_PLATFORM_LABELS[localPlatform]
      : isPrimary && configQuery.data?.primaryHostPlatform
        ? HOST_PLATFORM_LABELS[configQuery.data.primaryHostPlatform]
        : null;
  const attachedProjects = (sidebarQuery.data?.projects ?? []).filter((p) => p.sources.some((s) => s.hostId === host.id));
  const machineInv = inventory.machines.find((m) => m.host.id === host.id);
  const updateStatus = formatHostUpdateStatus(host);
  // Only remote installer daemons get a manual repair command (#3421).
  const repairCmd =
    !isPrimary && host.id !== localDaemonHostId && hostUpdateIsStalled(host, now)
      ? hostRepairCommand(host, configQuery.data?.serverAccess)
      : null;

  return (
    <SettingsDetailFrame
      backLabel="Machines"
      backTo={machinesPath}
      className="space-y-6 pb-10"
      header={
        <MachineSettingsHeader
          host={host}
          machineProvider={machineProvider}
          platformLabel={platformLabel}
          now={now}
          isPrimary={isPrimary}
          isThisMachine={multi && host.id === localDaemonHostId}
          showPrimaryBadge={multi && isPrimary}
          lifecycleNotice={{ phase: host.lifecycle.phase, message: host.lifecycle.message ?? null }}
          lifecycleActionPending={suspend.isPending || resume.isPending || retryCleanup.isPending}
          onSuspend={() => suspend.mutate(host.id)}
          onResume={() => resume.mutate(host.id)}
          onRetryCleanup={() => retryCleanup.mutate(host.id)}
          onRename={() => setRenameOpen(true)}
        />
      }
      after={
        <>
          <MachineRenameDialog target={renameOpen ? host : null} onOpenChange={setRenameOpen} />
          <MachineRemoveDialog key={removeOpen ? host.id : null} target={removeOpen ? host : null} onOpenChange={setRemoveOpen} onRemoved={() => navigate(machinesPath)} />
        </>
      }
    >
      {isPrimary ? <MacAccessSection /> : null}

      <SettingsSection title="Permission limit" description={LIMIT_COPY}>
        <PermissionLimitList
          value={host.maxPermissionMode}
          disabled={updateCeiling.isPending}
          onSelect={(maxPermissionMode) =>
            updateCeiling.mutate(
              { hostId: host.id, maxPermissionMode },
              { onError: (error) => showMutationErrorToast({ error, fallbackMessage: `Couldn't change the permission limit for ${host.name}.` }) },
            )
          }
        />
      </SettingsSection>

      <SettingsSection title="Provider CLIs">
        <SettingsRowList>
          <SettingsDetailRow label="Installed">
            <ProviderClisRow host={host} inventory={machineInv} isLocalDaemon={host.id === localDaemonHostId} roster={roster} />
          </SettingsDetailRow>
        </SettingsRowList>
      </SettingsSection>

      <SettingsSection title="Machine information">
        <SettingsRowList>
          <SettingsDetailRow label="Projects">
            {attachedProjects.length === 0 ? (
              <span>None</span>
            ) : (
              <span className="min-w-0 truncate">
                {attachedProjects.map((project, idx) => (
                  <span key={project.id}>
                    {idx > 0 ? " · " : ""}
                    <Link to={getSettingsProjectRoutePath(project.id)} className="hover:text-foreground">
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
                disabled={retryUpdate.isPending}
                onClick={() => retryUpdate.mutate(host.id, { onSuccess: () => appToast.success(`Update retry requested for ${host.name}`) })}
              >
                {retryUpdate.isPending ? "Retrying…" : "Retry update"}
              </Button>
            ) : null}
          </SettingsDetailRow>
          {repairCmd ? (
            <SettingsRow className="flex-col items-stretch gap-2">
              <span className="text-subtle-foreground">If this machine doesn't update in a few minutes, run this on it:</span>
              <div className="flex items-start gap-2 rounded-md border border-border bg-muted/30 p-3">
                <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{repairCmd}</code>
                <CopyButton text={repairCmd} label="Copy repair command" />
              </div>
            </SettingsRow>
          ) : null}
        </SettingsRowList>
      </SettingsSection>

      <DangerZoneSection
        description={isPrimary ? PRIMARY_REMOVE_DISABLED_REASON : `Revokes ${host.name}'s access to this server. ${machineRemovalConsequences(host)}`}
        actionLabel={machineRemoveLabel(host)}
        disabled={isPrimary}
        onAction={() => setRemoveOpen(true)}
      />
    </SettingsDetailFrame>
  );
}

export function MachineSettingsView() {
  const { hostId } = useParams<{ hostId: string }>();
  return <MachineDetailContent key={hostId ?? ""} hostId={hostId} />;
}
