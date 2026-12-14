import {
  AntigravityCloudDialog,
  useDisconnectAntigravityCloud,
  type AntigravityCloudDialogMode,
} from "@/components/AntigravityCloudLogin";
import { useAntigravityCloud } from "@/lib/antigravity-cloud";
import {
  ClaudeConnectionButton,
  useClaudeConnection,
  useTicking,
} from "@/components/ClaudeConnection";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { arrayMove } from "@/lib/sortable";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { invalidateHostProviderCliStatus } from "@/hooks/cache-owners/provider-cli-status-cache-owner";
import { COMPUTER, COMPUTER_TITLE, type AppSettings, type CompletedTurnDisplay, type ProviderInfo } from "@cloudroom/domain";
import {
  UPDATE_STATE_PRESENTATION,
  type UpdateState,
} from "@cloudroom/domain/update-state";
import type { ProviderCliStatus } from "@cloudroom/host-daemon-contract";
import type { SystemProviderState } from "@cloudroom/server-contract";
import { LocalModelInstaller } from "@/components/pickers/LocalModelInstaller";
import { PersistentResponsiveDrawerShell } from "@cloudroom/shared-ui/responsive-overlay";
import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import {
  ConfirmDeleteDialog,
  ConfirmDeleteDialogContent,
} from "@/components/dialogs/ConfirmDeleteDialog";
import { getPluginConfigurationRoutePath } from "@/lib/route-paths";
import { sdk } from "@/lib/sdk";
import { allSystemExecutionOptionsQueryKeyPrefix, systemConfigQueryKey } from "@/hooks/queries/query-keys";
import {
  ResourceDetailConfigurationSection,
  ResourceDetailPanel,
} from "@cloudroom/shared-ui/resource-list";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Switch } from "@cloudroom/shared-ui/switch";
import {
  SettingsBadge,
  SettingsRow,
  SettingsRowList,
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import {
  autoUpdateProgress,
  withAutoUpdateSetting,
  buildProviderCliIssue,
  canAutoUpdateProviderCli,
  hasProviderCliAction,
  useProviderCliInstallRunner,
  type ProviderCliInstallTarget,
} from "@/components/provider-cli/provider-cli-install";
import {
  openProviderCliInstallLog,
  providerCliJobKey,
} from "@/components/provider-cli/provider-cli-install-store";
import {
  openCodexConnection,
  useCloudLogin,
} from "@/components/CodexConnectionPanel";
import {
  cloudCanRunHarness,
  useCloudroomAccount,
  useMacAgentWarnings,
} from "@/hooks/queries/cloudroom-queries";
import {
  refreshPiHealth,
  useHostProviderCliStatus,
  useInstallableProviders,
  useSystemConfig,
  useSystemProviderStates,
  useSystemProviders,
} from "@/hooks/queries/system-queries";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { getProviderIconInfo } from "@/lib/provider-icon";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";
import { ProviderIconMark } from "./ProviderIconMark";
import { ProviderLoginButton, type LoginRefresh } from "./ProviderLoginButton";
import { SettingsDropdown } from "./settings-dropdown";
import {
  SortableSettingsRowList,
  useSortableSettingsRow,
} from "./sortable-settings-rows";

interface ProvidersSettingsSectionProps {
  disabled: boolean;
  generalSettings: AppSettings;
  onGeneralSettingsChange: (next: AppSettings) => Promise<unknown> | void;
}

const CELL = {
  mac: "sm:w-20",
  cloud: "sm:w-24",
  auto: "sm:w-24",
  status: "sm:w-20",
  menu: "sm:w-7",
} as const;

const TABLE_BUTTON = "h-7 px-2.5 text-xs";

/** Shows a just-dragged order at once, before the server's list catches up. */
function inOrder(
  providers: readonly ProviderInfo[],
  ids: readonly string[] | null,
): readonly ProviderInfo[] {
  if (ids === null) return providers;
  const at = (id: string) => {
    const index = ids.indexOf(id);
    return index === -1 ? ids.length : index;
  };
  return [...providers].sort((a, b) => at(a.id) - at(b.id));
}

function withProviderCompletedTurnDisplay(
  settings: AppSettings,
  provider: ProviderInfo,
  display: CompletedTurnDisplay,
): AppSettings {
  const overrides = Object.fromEntries(
    Object.entries(settings.providerCompletedTurnDisplay).filter(
      ([providerId]) => providerId !== provider.id,
    ),
  );
  return {
    ...settings,
    providerCompletedTurnDisplay:
      display === provider.completedTurnDisplay
        ? overrides
        : { ...overrides, [provider.id]: display },
  };
}

function ProviderRowIcon({ provider }: { provider: ProviderInfo }) {
  const ProviderIcon = getProviderIconInfo(
    "agent",
    provider.id,
    provider,
  )?.icon;
  return (
    <span className="flex size-5 shrink-0 items-center justify-center">
      {ProviderIcon ? (
        <ProviderIconMark
          provider={provider}
          icon={ProviderIcon}
          className={COARSE_POINTER_ICON_SIZE_CLASS}
        />
      ) : (
        <Icon name="Zap" className="text-muted-foreground" />
      )}
    </span>
  );
}

function Cell({
  label,
  className,
  children,
}: {
  label?: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1.5 sm:justify-center",
        className,
      )}
    >
      {label === undefined ? null : (
        <span className="text-xs text-muted-foreground sm:hidden">{label}</span>
      )}
      {children}
    </span>
  );
}

function Cells({
  showCloud,
  mac,
  cloud,
  auto,
  status,
  menu,
}: {
  showCloud: boolean;
  mac: ReactNode;
  cloud: ReactNode;
  auto: ReactNode;
  status: ReactNode;
  menu: ReactNode;
}) {
  return (
    <span className="flex w-full flex-wrap items-center gap-x-3 gap-y-2 pl-8 sm:contents">
      <Cell label={COMPUTER_TITLE} className={CELL.mac}>
        {mac}
      </Cell>
      {showCloud ? (
        <Cell label="Cloud" className={CELL.cloud}>
          {cloud}
        </Cell>
      ) : null}
      <Cell label="Auto-update" className={CELL.auto}>
        {auto}
      </Cell>
      <Cell className={cn("max-sm:ml-auto", CELL.status)}>{status}</Cell>
      <Cell className={CELL.menu}>{menu}</Cell>
    </span>
  );
}

const DASH = <span className="text-muted-foreground/50">–</span>;
const MAC_ONLY = (
  <span className="text-xs text-muted-foreground">{COMPUTER_TITLE} only</span>
);

function Check({ label }: { label: string }) {
  return (
    <span className="flex items-center text-primary">
      <Icon name="Check" aria-hidden className="size-4" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

function TableButton({
  children,
  label,
  primary = false,
  onClick,
}: {
  children: ReactNode;
  label: string;
  primary?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant={primary ? "default" : "outline"}
      size="sm"
      aria-label={label}
      className={TABLE_BUTTON}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function MacLogin({
  hostId,
  onChange,
  provider,
  state,
}: {
  hostId: string | null;
  onChange: LoginRefresh;
  provider: ProviderInfo;
  state: SystemProviderState | undefined;
}) {
  if (state === undefined) return null;
  if (state.status !== "unauthenticated" && state.status !== "expired") {
    return state.status === "ready" ? (
      <Check label={state.localOnly ? "Local models available" : `Signed in to ${provider.displayName} on this ${COMPUTER}`} />
    ) : (
      DASH
    );
  }
  if (hostId === null) return DASH;
  if (provider.id === "claude-code")
    return (
      <ClaudeConnectionButton
        target="local"
        hostId={hostId}
        className={TABLE_BUTTON}
        text="Log in"
        onConnected={onChange}
      />
    );
  return state.loginCommand ? (
    <ProviderLoginButton
      providerId={provider.id}
      className={TABLE_BUTTON}
      command={state.loginCommand}
      options={state.loginOptions}
      displayName={provider.displayName}
      hostId={hostId}
      onDone={onChange}
    />
  ) : (
    DASH
  );
}

function ClaudeCloudLogin() {
  const auth = useClaudeConnection({ target: "cloud" });
  if (auth.data?.state === "connected")
    return <Check label="Claude Code is connected in the Cloud" />;
  return (
    <ClaudeConnectionButton
      target="cloud"
      className={TABLE_BUTTON}
      text="Connect"
    />
  );
}

function CodexCloudLogin() {
  const auth = useCloudLogin("codex");
  if (auth.isPending) return null;
  if (auth.data?.state === "connected")
    return (
      <button
        type="button"
        aria-label="Manage Codex Cloud login"
        className="flex items-center rounded-sm text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onClick={() => openCodexConnection()}
      >
        <Icon name="Check" aria-hidden className="size-4" />
      </button>
    );
  return (
    <TableButton
      label="Connect Codex in the Cloud"
      onClick={() => openCodexConnection()}
    >
      Connect
    </TableButton>
  );
}

function AntigravityCloudCell({
  onConnect,
}: {
  onConnect: () => void;
}) {
  const auth = useAntigravityCloud(true);
  if (auth.isPending) return null;
  if (auth.data?.connected)
    return <Check label="Antigravity is connected in the Cloud" />;
  return (
    <TableButton
      label="Connect Antigravity in the Cloud"
      onClick={onConnect}
    >
      Connect
    </TableButton>
  );
}

function CloudLogin({
  provider,
  onOpenAntigravityCloud,
  warning,
}: {
  provider: ProviderInfo;
  onOpenAntigravityCloud: (mode: AntigravityCloudDialogMode) => void;
  warning?: string;
}) {
  if (provider.id === "acp-antigravity")
    return (
      <AntigravityCloudCell
        onConnect={() => onOpenAntigravityCloud("google")}
      />
    );
  if (provider.id === "claude-code") return <ClaudeCloudLogin />;
  if (provider.id === "codex") return <CodexCloudLogin />;
  // Pi, opencode, Hermes, fx, and Devin have no Cloud sign-in: the Cloud reuses this Mac's login (ADR 0130).
  // Cursor (ADR 0161) and the rest can't run in Cloud.
  if (!cloudCanRunHarness(provider.id)) return MAC_ONLY;
  if (warning) {
    return (
      <TooltipProvider delayDuration={250}>
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              role="img"
              aria-label={warning}
              className="flex items-center text-warning-text"
            >
              <Icon name="AlertTriangle" aria-hidden className="size-4" />
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs">{warning}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }
  return (
    <Check
      label={`${provider.displayName} runs in the Cloud with this ${COMPUTER}'s login`}
    />
  );
}

function AutoUpdateSwitch({
  inMenu,
  disabled,
  generalSettings,
  onGeneralSettingsChange,
  provider,
  status,
}: {
  inMenu: boolean;
  disabled: boolean;
  generalSettings: AppSettings;
  onGeneralSettingsChange: ProvidersSettingsSectionProps["onGeneralSettingsChange"];
  provider: ProviderInfo;
  status: ProviderCliStatus | undefined;
}) {
  if (status === undefined || !canAutoUpdateProviderCli(status)) return inMenu ? null : DASH;
  const autoUpdate = generalSettings.providerAutoUpdate ?? [];
  const props = {
    checked: autoUpdate.includes(provider.id),
    disabled,
    onCheckedChange: (checked: boolean) =>
      onGeneralSettingsChange({
        ...generalSettings,
        providerAutoUpdate: checked
          ? [...autoUpdate, provider.id]
          : autoUpdate.filter((id) => id !== provider.id),
      }),
  };
  if (inMenu) {
    return <DropdownMenuCheckboxItem {...props}>Auto-update {provider.displayName}</DropdownMenuCheckboxItem>;
  }
  return <Switch {...props} aria-label={`Auto-update ${provider.displayName}`} />;
}

function useCliJob(hostId: string | null, providerId: string) {
  const {
    busyJobKeys,
    failuresByJobKey,
    queuedJobKeys,
    runningJob,
    runningJobKey,
    startInstall,
  } = useProviderCliInstallRunner();
  const jobKey = hostId === null ? null : providerCliJobKey(hostId, providerId);
  return {
    // Also while the status refetches after a successful install.
    busy: jobKey !== null && busyJobKeys.has(jobKey),
    queued: jobKey !== null && queuedJobKeys.has(jobKey),
    runningJob: jobKey !== null && runningJobKey === jobKey ? runningJob : null,
    failure: jobKey === null ? null : (failuresByJobKey.get(jobKey) ?? null),
    startInstall,
  };
}

const JOB_VERB = { install: "Installing", update: "Updating" } as const;

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** A slow download behind a bare spinner looks frozen: say what runs and for how long. */
function CliJobNote({
  hostId,
  provider,
}: {
  hostId: string | null;
  provider: ProviderInfo;
}) {
  const { queued, runningJob } = useCliJob(hostId, provider.id);
  const now = useTicking(runningJob?.startedAt);
  if (runningJob === null && !queued) return null;
  const name = provider.displayName;
  const verb = runningJob && JOB_VERB[runningJob.action];
  return (
    <span
      title={
        verb
          ? `${verb} ${name}. On a slow connection this can take several minutes. Keep Cloudroom open until it finishes.`
          : `${name} starts when the install before it finishes.`
      }
      className="shrink-0 text-xs tabular-nums text-muted-foreground"
    >
      {runningJob
        ? `${verb}… ${formatElapsed(now - runningJob.startedAt)}`
        : "Queued"}
    </span>
  );
}

function shortVersion(version: string): string {
  return /^v?\d+(?:\.\d+)*/.exec(version)?.[0] ?? version;
}

function RowVersions({
  current,
  latest,
}: {
  current: string | null;
  latest: string | null;
}) {
  if (current === null) return null;
  const shown = shortVersion(current);
  const next = latest === null ? null : shortVersion(latest);
  const upgrade = next !== null && next !== shown;
  return (
    <span
      data-version-metadata
      title={upgrade ? `${current} → ${latest}` : current}
      className="min-w-0 shrink truncate text-2xs text-muted-foreground"
    >
      {shown}
      {upgrade ? (
        <>
          <span className="px-1">→</span>
          <span className="font-semibold text-version-upgrade">{next}</span>
        </>
      ) : null}
    </span>
  );
}

function RowStateControl({
  state,
  live = false,
}: {
  state: UpdateState;
  live?: boolean;
}) {
  const presentation = UPDATE_STATE_PRESENTATION[state];
  const icon = presentation.icon as IconName | null;
  if (icon === null) {
    return <span className="flex h-7 shrink-0 items-center" />;
  }
  const spin = presentation.inFlight === true;
  const mark = (
    <span
      role={live ? "status" : undefined}
      aria-live={live ? "polite" : undefined}
      data-update-state={state}
      className="flex size-7 shrink-0 items-center justify-center"
    >
      <Icon
        aria-hidden
        name={icon}
        className={cn(
          "size-4",
          spin && "animate-spin",
          presentation.tone === "muted" &&
            (state === "up-to-date" ? "text-input" : "text-subtle-foreground"),
          presentation.tone === "error" && "text-destructive",
        )}
      />
      <span className="sr-only">{presentation.label}</span>
    </span>
  );
  if (presentation.inFlight === true) {
    return <span className="flex min-w-0 items-center gap-1.5">{mark}</span>;
  }
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <TooltipProvider delayDuration={250}>
        <Tooltip>
          <TooltipTrigger asChild>{mark}</TooltipTrigger>
          <TooltipContent>{presentation.label}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </span>
  );
}

function UpdateStatus({
  inMenu = false,
  hostId,
  provider,
  status,
}: {
  inMenu?: boolean;
  hostId: string | null;
  provider: ProviderInfo;
  status: ProviderCliStatus | undefined;
}) {
  const { busy, failure, startInstall } = useCliJob(hostId, provider.id);
  if (status === undefined) return null;
  const issue = buildProviderCliIssue({ provider: provider.id, status });
  const progress = autoUpdateProgress(status);
  if (inMenu && (busy || progress))
    return <DropdownMenuItem disabled><Icon name="Spinner" className="animate-spin" /> {progress ?? "Updating Pi…"}</DropdownMenuItem>;
  if (busy) return <RowStateControl live state="in-progress" />;
  if (progress) return (
    <span role="status" className="text-xs text-muted-foreground">{progress}</span>
  );
  if (issue === null) return <RowStateControl state="up-to-date" />;
  if (hostId === null || !hasProviderCliAction(issue))
    return <RowStateControl state="update-manually" />;
  const failed = status.autoUpdateState === "failed" ||
    failure?.issueFingerprint === issue.fingerprint;
  if (inMenu) {
    return (
      <DropdownMenuItem onSelect={() => startInstall({ hostId, issue })}>
        <Icon name="ArrowUp" /> {failed ? "Retry Pi update" : "Update Pi"}
      </DropdownMenuItem>
    );
  }
  return (
    <TableButton
      label={`${failed ? "Retry" : "Update"} ${provider.displayName}`}
      primary={status.versionUnsupported && !failed}
      onClick={() => startInstall({ hostId, issue })}
    >
      {failed ? "Retry" : provider.id === "pi" && status.versionUnsupported ? "Update Pi" : "Update"}
    </TableButton>
  );
}

function FailedNote({
  hostId,
  provider,
  status,
}: {
  hostId: string | null;
  provider: ProviderInfo;
  status: ProviderCliStatus | undefined;
}) {
  const { busy, failure } = useCliJob(hostId, provider.id);
  const issue =
    status === undefined
      ? null
      : buildProviderCliIssue({ provider: provider.id, status });
  if (busy || failure === null || failure.issueFingerprint !== issue?.fingerprint)
    return null;
  return (
    <button
      type="button"
      aria-label={`View ${provider.displayName} update log`}
      className="shrink-0 text-xs font-semibold text-destructive hover:underline"
      onClick={() => openProviderCliInstallLog(failure.logDialogState)}
    >
      Failed
    </button>
  );
}

const SIGNS_OUT = new Set(["claude-code", "codex", "acp-cursor"]);
/** Agents with several accounts, on Settings → Agents → Accounts (the Accounts plugin). */
const HAS_ACCOUNTS = new Set([
  "claude-code",
  "codex",
  "acp-cursor",
  "acp-antigravity",
]);

function useAgentAction(onDone: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      provider,
      action,
    }: {
      provider: ProviderInfo;
      action: "disconnect" | "remove" | "restore";
    }) => {
      if (action === "restore") return sdk.cloudroom.restoreAgent(provider.id);
      await sdk.cloudroom.disconnectAgent(provider.id, {
        remove: action === "remove",
      });
    },
    onSettled: async () => {
      onDone();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: systemConfigQueryKey() }),
        queryClient.invalidateQueries({ queryKey: ["claude-connection"] }),
        queryClient.invalidateQueries({ queryKey: ["cloudroom-codex-auth"] }),
        queryClient.invalidateQueries({ queryKey: ["cloudroom-cursor-auth"] }),
        queryClient.invalidateQueries({
          queryKey: ["cloudroom-antigravity-login"],
        }),
      ]);
    },
  });
}

function ProviderMenu({
  canRemove,
  children,
  isDefault,
  onDone,
  onMakeDefault,
  onOpenAntigravityCloud,
  provider,
  showCloud,
}: {
  canRemove: boolean;
  children?: ReactNode;
  isDefault: boolean;
  onDone: () => void;
  onMakeDefault: (() => void) | null;
  onOpenAntigravityCloud: (mode: AntigravityCloudDialogMode) => void;
  provider: ProviderInfo;
  showCloud: boolean;
}) {
  const navigate = useNavigate();
  const action = useAgentAction(onDone);
  const [confirm, setConfirm] = useState<"disconnect" | "remove" | null>(null);
  const isAntigravityCloud = provider.id === "acp-antigravity" && showCloud;
  const agyCloud = useAntigravityCloud(isAntigravityCloud);
  const disconnectAgyCloud = useDisconnectAntigravityCloud();
  const agyConnected = agyCloud.data?.connected === true;
  const signsOut = SIGNS_OUT.has(provider.id);
  const hasAccounts = HAS_ACCOUNTS.has(provider.id);
  const name = provider.displayName;
  const run = (kind: "disconnect" | "remove") =>
    action.mutate(
      { provider, action: kind },
      { onSettled: () => setConfirm(null) },
    );
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-7 text-muted-foreground"
            aria-label={`${name} actions`}
            disabled={action.isPending || disconnectAgyCloud.isPending}
          >
            <Icon name="MoreHorizontal" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72">
          {children}
          {onMakeDefault ? (
            <DropdownMenuItem
              disabled={isDefault || !provider.available}
              onSelect={onMakeDefault}
            >
              <Icon name="Star" /> {isDefault ? "Default agent" : "Make default"}
            </DropdownMenuItem>
          ) : null}
          {hasAccounts ? (
            <DropdownMenuItem
              onSelect={() =>
                navigate(
                  `${getPluginConfigurationRoutePath({ pluginId: "accounts" })}?agent=${encodeURIComponent(provider.id)}`,
                )
              }
            >
              <Icon name="UserRound" /> Accounts…
            </DropdownMenuItem>
          ) : null}
          {provider.pluginId ? (
            <DropdownMenuItem
              onSelect={() =>
                navigate(
                  getPluginConfigurationRoutePath({
                    pluginId: provider.pluginId,
                  }),
                )
              }
            >
              <Icon name="Settings" /> Settings…
            </DropdownMenuItem>
          ) : null}
          {onMakeDefault || hasAccounts || provider.pluginId ? (
            <DropdownMenuSeparator />
          ) : null}
          {isAntigravityCloud ? (
            <>
              <DropdownMenuItem
                onSelect={() => onOpenAntigravityCloud("google")}
              >
                <Icon name="Cloud" />
                <span className="flex min-w-0 flex-col">
                  <span>
                    {agyConnected
                      ? "Switch Google account"
                      : "Sign in with Google"}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    Cloud login
                  </span>
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onOpenAntigravityCloud("key")}>
                <Icon name="Lock" />
                <span className="flex min-w-0 flex-col">
                  <span>Use Gemini API key</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {agyConnected
                      ? "Replace Cloud login with a key"
                      : "Connect Cloud with a key"}
                  </span>
                </span>
              </DropdownMenuItem>
              {agyConnected ? (
                <DropdownMenuItem
                  disabled={disconnectAgyCloud.isPending}
                  onSelect={() => disconnectAgyCloud.mutate()}
                >
                  <Icon name="LogOut" />
                  <span className="flex min-w-0 flex-col">
                    <span>Disconnect Cloud</span>
                    <span className="truncate text-xs text-muted-foreground">
                      Removes Antigravity Cloud login
                    </span>
                  </span>
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
            </>
          ) : null}
          {signsOut ? (
            <DropdownMenuItem onSelect={() => setConfirm("disconnect")}>
              <Icon name="LogOut" />
              <span className="flex min-w-0 flex-col">
                <span>Disconnect</span>
                <span className="truncate text-xs text-muted-foreground">
                  Signs out on this {COMPUTER} and in Cloud
                </span>
              </span>
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            variant="destructive"
            disabled={!canRemove}
            onSelect={() => (signsOut ? setConfirm("remove") : run("remove"))}
          >
            <Icon name="Trash2" />
            <span className="flex min-w-0 flex-col">
              <span>Remove from Cloudroom</span>
              <span className="truncate text-xs text-muted-foreground">
                {signsOut ? "Signs out and hides it" : "Hides it from new threads"}
              </span>
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDeleteDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !action.isPending) setConfirm(null);
        }}
      >
        <ConfirmDeleteDialogContent
          title={
            confirm === "remove"
              ? `Remove ${name} from Cloudroom?`
              : `Disconnect ${name}?`
          }
          description={`Signs ${name} out on this ${COMPUTER}, including in Terminal, removes its Cloud login, and removes any accounts you added.${
            confirm === "remove"
              ? " It also disappears from new threads. Add it back from this list anytime."
              : " Connect again anytime."
          }`}
          confirmLabel={
            action.isPending
              ? "Working…"
              : confirm === "remove"
                ? "Remove"
                : "Disconnect"
          }
          pending={action.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => confirm && run(confirm)}
        />
      </ConfirmDeleteDialog>
    </>
  );
}

interface ProviderRowProps {
  canRemove: boolean;
  checking: boolean;
  disabled: boolean;
  generalSettings: AppSettings;
  hostId: string | null;
  isDefault: boolean;
  onGeneralSettingsChange: ProvidersSettingsSectionProps["onGeneralSettingsChange"];
  onLoginChange: LoginRefresh;
  onOpenAntigravityCloud: (mode: AntigravityCloudDialogMode) => void;
  provider: ProviderInfo;
  showCloud: boolean;
  state: SystemProviderState | undefined;
  status: ProviderCliStatus | undefined;
  cloudWarning?: string;
}

function PiLocalModels({ hostId }: { hostId: string }) {
  const [open, setOpen] = useState(false);
  const primaryHostId = useSystemConfig().data?.primaryHostId;
  if (hostId !== primaryHostId) return null;
  return (
    <>
      <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => setOpen(true)}>
        Download a local model
      </button>
      {open && (
        <PersistentResponsiveDrawerShell open onOpenChange={setOpen} srLabel="Download a local model"
          contentClassName="inset-0 m-auto h-fit w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl p-3 shadow-2xl">
          <LocalModelInstaller providerId="pi" providerLabel="Pi" routing={{ hostId }}
            onDownloaded={() => setOpen(false)} />
          <Button className="w-full" variant="ghost" onClick={() => setOpen(false)}>Close</Button>
        </PersistentResponsiveDrawerShell>
      )}
    </>
  );
}

function piHealthOutcome(state: SystemProviderState | undefined) {
  switch (state?.status) {
    case "ready": return state.modelCount === 0 ? "empty" : "ready";
    case "unsupported_version": return "unsupported_version";
    case "not_installed": return "missing_executable";
    case "unauthenticated": return state.modelCount === 0 ? "empty" : "auth_required";
    case "expired": return "auth_required";
    default: return "check_failed";
  }
}

function piSetup(
  state: SystemProviderState | undefined,
  status: ProviderCliStatus | undefined,
  checking: boolean,
) {
  const outcome = piHealthOutcome(state);
  if (status?.versionUnsupported || outcome === "unsupported_version") {
    return {
      step: "update",
      detail: status?.versionUnsupported && status.installAction
        ? "Update Pi before you can connect a model."
        : "Update Pi with your package manager to continue.",
    };
  }
  if (outcome === "ready") {
    const count = state?.modelCount;
    return {
      step: "ready",
      detail: count === undefined ? "Models available" : `${count} ${state?.localOnly ? "local " : ""}${count === 1 ? "model" : "models"} available`,
    };
  }
  if ((outcome === "auth_required" || outcome === "empty") && state?.loginCommand) {
    return { step: "login", detail: "Sign in to load provider models." };
  }
  if (checking) return { step: "checking", detail: "Checking Pi models…" };
  return { step: "retry", detail: "Couldn’t check Pi’s models." };
}

function ProviderRow({
  canRemove,
  checking,
  cloudWarning,
  disabled,
  generalSettings,
  hostId,
  isDefault,
  onGeneralSettingsChange,
  onLoginChange,
  onOpenAntigravityCloud,
  provider,
  showCloud,
  state,
  status: hostStatus,
}: ProviderRowProps) {
  const status = hostStatus && withAutoUpdateSetting(
    hostStatus, generalSettings.providerAutoUpdate?.includes(provider.id) ?? false,
  );
  const { setNodeRef, style, isDragging, handle } = useSortableSettingsRow({
    id: provider.id,
    disabled,
    label: provider.displayName,
  });
  const notInstalled = state?.status === "not_installed";

  const pi = provider.id === "pi" && provider.available && !notInstalled
    ? piSetup(state, status, checking)
    : null;
  const login = <MacLogin hostId={hostId} onChange={onLoginChange} provider={provider} state={state} />;
  function statusCell() {
    if (notInstalled && state && hostId)
      return <ProviderSetupButton hostId={hostId} provider={provider} state={state} />;
    switch (pi?.step) {
      case "login": return <span className="text-xs text-muted-foreground">Installed</span>;
      case "ready": return <span className="text-xs font-medium text-primary">Ready</span>;
      case "checking": return <Icon name="Spinner" className="size-4 animate-spin" />;
      case "retry": return <TableButton label="Check Pi again" onClick={() => void onLoginChange()}>Retry</TableButton>;
      case "update":
        if (!status?.versionUnsupported) return <RowStateControl state="update-manually" />;
    }
    return <UpdateStatus hostId={hostId} provider={provider} status={status} />;
  }
  const auto = (
    <AutoUpdateSwitch
      inMenu={pi !== null}
      disabled={disabled}
      generalSettings={generalSettings}
      onGeneralSettingsChange={onGeneralSettingsChange}
      provider={provider}
      status={status}
    />
  );
  const menu = (
    <ProviderMenu
      canRemove={canRemove && !disabled}
      isDefault={isDefault}
      onDone={onLoginChange}
      onMakeDefault={disabled ? null : () =>
        onGeneralSettingsChange({ ...generalSettings, defaultProviderId: provider.id })
      }
      onOpenAntigravityCloud={onOpenAntigravityCloud}
      provider={provider}
      showCloud={showCloud}
    >
      {pi && auto}
      {pi && pi.step !== "update" && status?.needsUpdate && status.installAction && (
        <UpdateStatus hostId={hostId} provider={provider} status={status} inMenu />
      )}
    </ProviderMenu>
  );

  return (
    <SettingsRow
      ref={setNodeRef}
      style={style}
      className={cn(
        "group/provider-row flex-wrap sm:flex-nowrap",
        isDragging && "relative z-10 rounded-md bg-card opacity-90 shadow-lift",
      )}
    >
      {handle}
      <ProviderRowIcon provider={provider} />
      <span className={cn("flex min-w-0 flex-1 items-center gap-2", pi && "flex-wrap gap-y-1")}>
        <span className="max-w-[60%] shrink-0 truncate font-medium">
          {provider.displayName}
        </span>
        <RowVersions
          current={status?.currentVersion ?? null}
          latest={status?.latestVersion ?? null}
        />
        <FailedNote hostId={hostId} provider={provider} status={status} />
        <CliJobNote hostId={hostId} provider={provider} />
        {!provider.available ? <SettingsBadge>Unavailable</SettingsBadge> : null}
        {isDefault ? <SettingsBadge>Default</SettingsBadge> : null}
        {pi && (
          <span className={cn("flex w-full items-center gap-1 text-xs", pi.step === "ready" ? "text-primary" : "text-muted-foreground")}>
            {pi.step === "ready" && <Icon name="Check" className="size-3" />}
            {pi.detail}
          </span>
        )}
        {pi?.step === "login" && hostId && <PiLocalModels hostId={hostId} />}
      </span>
      <Cells
        showCloud={showCloud}
        menu={menu}
        mac={notInstalled || (pi && pi.step !== "login" && pi.step !== "ready") ? DASH : login}
        cloud={pi && !cloudWarning && (pi.step !== "ready" || state?.localOnly) ? DASH :
          <CloudLogin provider={provider} onOpenAntigravityCloud={onOpenAntigravityCloud} warning={cloudWarning} />}
        auto={!pi ? auto : status && canAutoUpdateProviderCli(status) ? (
          <span className="text-xs text-muted-foreground">{generalSettings.providerAutoUpdate?.includes("pi") ? "On" : "Off"}</span>
        ) : DASH}
        status={statusCell()}
      />
    </SettingsRow>
  );
}

function ProviderSetupButton({
  hostId,
  provider,
  state,
}: {
  hostId: string;
  provider: ProviderInfo;
  state: SystemProviderState;
}) {
  const { busy, startInstall } = useCliJob(hostId, provider.id);
  const installUrl = provider.strings?.installUrl;
  if (!state.canInstall && !installUrl) return null;
  if (busy) return <RowStateControl live state="in-progress" />;
  return (
    <TableButton
      label={`Install ${provider.displayName}`}
      onClick={() => {
        if (state.canInstall)
          startInstall({ hostId, issue: hiddenProviderTarget(provider) });
        else if (installUrl) openUrlInExternalBrowser(installUrl);
      }}
    >
      Install
    </TableButton>
  );
}

interface InstallableProvider {
  provider: ProviderInfo;
  target: ProviderCliInstallTarget;
}

function hiddenProviderTarget(
  provider: ProviderInfo,
): ProviderCliInstallTarget {
  return {
    provider: provider.id,
    status: { displayName: provider.displayName },
    action: {
      kind: "install",
      label: "Install",
      command: `install ${provider.displayName}`,
    },
    fingerprint: `${provider.id}:missing`,
  };
}

function NotInstalledRow({
  hostId,
  installable: { provider, target },
  onDone,
  onOpenAntigravityCloud,
  showCloud,
}: {
  hostId: string;
  installable: InstallableProvider;
  onDone: () => void;
  onOpenAntigravityCloud: (mode: AntigravityCloudDialogMode) => void;
  showCloud: boolean;
}) {
  const { busy, startInstall } = useCliJob(hostId, provider.id);
  return (
    <SettingsRow className="flex-wrap sm:flex-nowrap">
      <span className="-ml-2 w-7 shrink-0" />
      <span className="opacity-50">
        <ProviderRowIcon provider={provider} />
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="min-w-0 truncate font-medium text-muted-foreground">
          {provider.displayName}
        </span>
        <CliJobNote hostId={hostId} provider={provider} />
      </span>
      <Cells
        showCloud={showCloud}
        mac={DASH}
        cloud={
          <CloudLogin
            provider={provider}
            onOpenAntigravityCloud={onOpenAntigravityCloud}
          />
        }
        auto={DASH}
        menu={
          <ProviderMenu
            canRemove
            isDefault={false}
            onDone={onDone}
            onMakeDefault={null}
            onOpenAntigravityCloud={onOpenAntigravityCloud}
            provider={provider}
            showCloud={showCloud}
          />
        }
        status={
          busy ? (
            <RowStateControl live state="in-progress" />
          ) : (
            <TableButton
              label={`Install ${provider.displayName}`}
              onClick={() => startInstall({ hostId, issue: target })}
            >
              Install
            </TableButton>
          )
        }
      />
    </SettingsRow>
  );
}

const PICKER_ORDER_OPTIONS = [
  { label: "Most used", value: "most-used" },
  { label: "Custom", value: "custom" },
] as const;

/** Most used (the default first, then usage) or the order the user dragged. */
function PickerOrderSetting({
  custom,
  disabled,
  onChange,
}: {
  custom: boolean;
  disabled: boolean;
  onChange: (custom: boolean) => void;
}) {
  return (
    <SettingsWithControl
      label="Picker order"
      description={
        custom
          ? "Your own order in the model picker."
          : "Default first, then the harnesses you started the most threads with in the last 72 hours. Drag to set your own."
      }
    >
      <div className="flex items-center gap-1.5">
        {custom ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground"
            disabled={disabled}
            onClick={() => onChange(false)}
          >
            Reset
          </Button>
        ) : null}
        <SettingsDropdown
          label="Picker order"
          options={PICKER_ORDER_OPTIONS}
          selected={custom ? "custom" : "most-used"}
          disabled={disabled}
          onSelect={(value) => {
            const next = value === "custom";
            if (next !== custom) onChange(next);
          }}
        />
      </div>
    </SettingsWithControl>
  );
}

function TableHeader({ showCloud }: { showCloud: boolean }) {
  return (
    <div className="mb-2.5 hidden items-center gap-3 border-b border-border pb-2 text-2xs font-medium uppercase tracking-wide text-muted-foreground sm:flex">
      <span className="flex-1 pl-16">Agent</span>
      <span className={cn("text-center", CELL.mac)}>{COMPUTER_TITLE}</span>
      {showCloud ? (
        <span className={cn("text-center", CELL.cloud)}>Cloud</span>
      ) : null}
      <span className={cn("text-center", CELL.auto)}>Auto-update</span>
      <span className={cn("text-center", CELL.status)}>Status</span>
      <span className={CELL.menu} />
    </div>
  );
}

function useInstalledProviderCheck() {
  const { localDaemonHostId } = useHostDaemon();
  const primaryHostId = useSystemConfig().data?.primaryHostId ?? null;
  const hostId = localDaemonHostId ?? primaryHostId;
  const cliStatusQuery = useHostProviderCliStatus({ hostId });
  const cliStatus = cliStatusQuery.data;
  return {
    cliStatus,
    cliStatusQuery,
    hostId,
    isInstalled: (provider: ProviderInfo) =>
      cliStatus?.[provider.id]?.installed !== false,
  };
}

interface CompletedTurnDisplayRowProps {
  disabled: boolean;
  generalSettings: AppSettings;
  onGeneralSettingsChange: ProvidersSettingsSectionProps["onGeneralSettingsChange"];
  provider: ProviderInfo;
}

function CompletedTurnDisplayRow({
  disabled,
  generalSettings,
  onGeneralSettingsChange,
  provider,
}: CompletedTurnDisplayRowProps) {
  const display =
    generalSettings.providerCompletedTurnDisplay[provider.id] ??
    provider.completedTurnDisplay;
  return (
    <SettingsRow>
      <ProviderRowIcon provider={provider} />
      <span className="min-w-0 flex-1 truncate font-medium">
        {provider.displayName}
      </span>
      <Switch
        checked={display === "collapse"}
        disabled={disabled}
        aria-label={`Collapse finished ${provider.displayName} turns`}
        onCheckedChange={(checked) =>
          onGeneralSettingsChange(
            withProviderCompletedTurnDisplay(
              generalSettings,
              provider,
              checked ? "collapse" : "flat",
            ),
          )
        }
      />
    </SettingsRow>
  );
}

export function ProvidersSettingsSection({
  disabled,
  generalSettings,
  onGeneralSettingsChange,
}: ProvidersSettingsSectionProps) {
  const providersQuery = useSystemProviders();
  const { cliStatus, cliStatusQuery, hostId, isInstalled } =
    useInstalledProviderCheck();
  const queryClient = useQueryClient();
  useEffect(() => {
    if (hostId !== null)
      void invalidateHostProviderCliStatus({ queryClient, hostId });
  }, [hostId, queryClient]);
  const hiddenInstallable = useInstallableProviders({ hostId }).data ?? [];
  const showCloud = useCloudroomAccount().data?.ready === true;
  const macAgentWarnings = useMacAgentWarnings(showCloud).data ?? {};
  const [antigravityDialog, setAntigravityDialog] =
    useState<AntigravityCloudDialogMode | null>(null);
  const serverProviders: ProviderInfo[] = providersQuery.data ?? [];
  // The server lists the user's own order, or the default first, then the most used.
  const [optimisticOrder, setOptimisticOrder] = useState<string[] | null>(null);
  const allProviders = inOrder(serverProviders, optimisticOrder);
  const hidden = new Set(generalSettings.hiddenProviderIds);
  const providers = allProviders.filter(
    (provider) => isInstalled(provider) && !hidden.has(provider.id),
  );
  const defaultProviderId =
    generalSettings.defaultProviderId ?? allProviders[0]?.id ?? null;
  const statesQuery = useSystemProviderStates({
    hostId: hostId ?? undefined,
    enabled: hostId !== null,
    poll: false,
  });
  const { refetch: refetchStates } = statesQuery;
  const refreshStates = useCallback(() => { void refetchStates(); }, [refetchStates]);
  const refreshPi = useCallback<LoginRefresh>(async () => {
    if (!hostId) return "host_unavailable";
    const pi = await refreshPiHealth(queryClient, hostId);
    if (pi?.status === "not_installed" || pi?.status === "unsupported_version")
      void invalidateHostProviderCliStatus({ queryClient, hostId });
    void queryClient.invalidateQueries({
      queryKey: allSystemExecutionOptionsQueryKeyPrefix(),
      predicate: ({ queryKey }) => queryKey[3] === "pi" && (queryKey[2] === null || queryKey[2] === hostId),
    });
    return piHealthOutcome(pi);
  }, [hostId, queryClient]);
  const states = new Map(
    (statesQuery.data?.providers ?? []).map((state) => [
      state.providerId,
      state.status === "not_installed" &&
      cliStatus?.[state.providerId]?.installed === true
        ? undefined
        : state,
    ]),
  );
  const stale = (statesQuery.data?.providers ?? []).filter((state) =>
    cliStatus?.[state.providerId]?.installed &&
    (state.status === "not_installed" ||
      (state.providerId === "pi" && state.status === "unsupported_version" && !cliStatus.pi.versionUnsupported)),
  );
  const stalePi = stale.some((state) => state.providerId === "pi");
  const staleOthers = stale.some((state) => state.providerId !== "pi");
  useEffect(() => {
    if (staleOthers) refreshStates();
    else if (stalePi) void refreshPi();
  }, [staleOthers, stalePi, refreshStates, refreshPi]);
  const installable: InstallableProvider[] = [
    ...allProviders.flatMap((provider) => {
      const status = cliStatus?.[provider.id];
      if (status === undefined || status.installed) return [];
      const issue = buildProviderCliIssue({ provider: provider.id, status });
      return issue !== null && hasProviderCliAction(issue)
        ? [{ provider, target: issue }]
        : [];
    }),
    ...hiddenInstallable.map((provider) => ({
      provider,
      target: hiddenProviderTarget(provider),
    })),
  ].filter(({ provider }) => !hidden.has(provider.id));
  const removed = [...allProviders, ...hiddenInstallable].filter(
    (provider, index, list) =>
      hidden.has(provider.id) &&
      list.findIndex((entry) => entry.id === provider.id) === index,
  );
  // An older server may not send the field yet.
  const customOrder = (generalSettings.customProviderOrder ?? []).length > 0;
  const saveOrder = (order: string[]): void => {
    setOptimisticOrder(order.length > 0 ? order : null);
    Promise.resolve(
      onGeneralSettingsChange({ ...generalSettings, customProviderOrder: order }),
    ).catch(() => setOptimisticOrder(null));
  };
  const handleReorder = (activeId: string, overId: string): void => {
    const ids = providers.map((provider) => provider.id);
    const from = ids.indexOf(activeId);
    const to = ids.indexOf(overId);
    if (from === -1 || to === -1 || from === to) return;
    const moved = arrayMove(ids, from, to);
    // Keep not-installed and removed harnesses in the saved order too.
    saveOrder([
      ...moved,
      ...allProviders.map((p) => p.id).filter((id) => !moved.includes(id)),
    ]);
  };

  return (
    <SettingsSection
      title="Harness"
      description="Your agents: logins, versions, updates, the default, and their order in the model picker."
    >
      {providersQuery.isPending ? (
        <p className="text-sm text-muted-foreground">Loading providers…</p>
      ) : (
        <>
          {providers.length > 1 || customOrder ? (
            <div className="mb-5">
              <PickerOrderSetting
                custom={customOrder}
                disabled={disabled}
                onChange={(custom) =>
                  saveOrder(custom ? allProviders.map((p) => p.id) : [])
                }
              />
            </div>
          ) : null}
          <TableHeader showCloud={showCloud} />
          {cliStatusQuery.isError ? (
            <p className="flex items-center gap-2 pb-2.5 text-xs text-destructive">
              Couldn&apos;t check agent versions.
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs"
                disabled={cliStatusQuery.isFetching}
                onClick={() => void cliStatusQuery.refetch()}
              >
                Retry
              </Button>
            </p>
          ) : null}
          {providers.length === 0 ? (
            <p className="py-2.5 text-sm text-muted-foreground">
              No agent is installed yet. Install one below.
            </p>
          ) : (
            <SortableSettingsRowList
              ids={providers.map((provider) => provider.id)}
              disabled={disabled}
              onReorder={handleReorder}
            >
              {providers.map((provider) => (
                <ProviderRow
                  key={provider.id}
                  canRemove={providers.length > 1}
                  checking={statesQuery.isFetching || cliStatusQuery.isFetching}
                  cloudWarning={showCloud ? macAgentWarnings[provider.id] : undefined}
                  disabled={disabled}
                  generalSettings={generalSettings}
                  hostId={hostId}
                  isDefault={provider.id === defaultProviderId}
                  onGeneralSettingsChange={onGeneralSettingsChange}
                  onLoginChange={provider.id === "pi" ? refreshPi : refreshStates}
                  onOpenAntigravityCloud={setAntigravityDialog}
                  provider={provider}
                  showCloud={showCloud}
                  state={states.get(provider.id)}
                  status={cliStatus?.[provider.id]}
                />
              ))}
            </SortableSettingsRowList>
          )}
          {showCloud
            ? providers
                .filter((provider) => Boolean(macAgentWarnings[provider.id]))
                .map((provider) => (
                  <p
                    key={`${provider.id}-cloud-warning`}
                    role="status"
                    className="mt-2 flex items-start gap-1.5 text-xs text-warning-text"
                  >
                    <Icon
                      name="AlertTriangle"
                      className="mt-px size-3.5 shrink-0"
                      aria-hidden
                    />
                    <span>{macAgentWarnings[provider.id]}</span>
                  </p>
                ))
            : null}
          {hostId === null || installable.length === 0 ? null : (
            <>
              <div className="mt-2.5 border-t border-border pb-2.5 pt-3 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                Not installed
              </div>
              <SettingsRowList>
                {installable.map((entry) => (
                  <NotInstalledRow
                    key={entry.provider.id}
                    hostId={hostId}
                    installable={entry}
                    onDone={refreshStates}
                    onOpenAntigravityCloud={setAntigravityDialog}
                    showCloud={showCloud}
                  />
                ))}
              </SettingsRowList>
            </>
          )}
          {removed.length === 0 ? null : (
            <>
              <div className="mt-2.5 border-t border-border pb-2.5 pt-3 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                Removed
              </div>
              <SettingsRowList>
                {removed.map((provider) => (
                  <RemovedRow
                    key={provider.id}
                    hostId={hostId}
                    onDone={refreshStates}
                    provider={provider}
                  />
                ))}
              </SettingsRowList>
            </>
          )}
        </>
      )}
      {showCloud ? (
        <AntigravityCloudDialog
          mode={antigravityDialog}
          onClose={() => setAntigravityDialog(null)}
        />
      ) : null}
    </SettingsSection>
  );
}

function RemovedRow({
  hostId,
  onDone,
  provider,
}: {
  hostId: string | null;
  onDone: () => void;
  provider: ProviderInfo;
}) {
  const action = useAgentAction(onDone);
  return (
    <SettingsRow>
      <span className="-ml-2 w-7 shrink-0" />
      <span className="opacity-50">
        <ProviderRowIcon provider={provider} />
      </span>
      {/* Removing hides a harness but never stops its install: keep showing it. */}
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="min-w-0 truncate font-medium text-muted-foreground">
          {provider.displayName}
        </span>
        <CliJobNote hostId={hostId} provider={provider} />
      </span>
      <span className="text-xs text-muted-foreground max-sm:hidden">
        Hidden from new threads
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={TABLE_BUTTON}
        aria-label={`Add ${provider.displayName} back`}
        disabled={action.isPending}
        onClick={() => action.mutate({ provider, action: "restore" })}
      >
        Add back
      </Button>
    </SettingsRow>
  );
}

export function ProviderTurnDisplaySection({
  disabled,
  generalSettings,
  onGeneralSettingsChange,
  pluginId,
}: ProvidersSettingsSectionProps & { pluginId: string }) {
  const { isInstalled } = useInstalledProviderCheck();
  const providers = (useSystemProviders().data ?? []).filter(
    (provider) => provider.pluginId === pluginId && isInstalled(provider),
  );
  if (providers.length === 0) return null;
  return (
    <ResourceDetailConfigurationSection label="Collapse finished turns">
      <p className="text-xs text-muted-foreground">
        When a turn finishes, fold its work into one Worked for row and keep the
        final answer visible.
      </p>
      <ResourceDetailPanel surface="recessed" className="border-0 bg-surface-recessed px-3 py-1">
        <SettingsRowList>
          {providers.map((provider) => (
            <CompletedTurnDisplayRow
              key={provider.id}
              disabled={disabled}
              generalSettings={generalSettings}
              onGeneralSettingsChange={onGeneralSettingsChange}
              provider={provider}
            />
          ))}
        </SettingsRowList>
      </ResourceDetailPanel>
    </ResourceDetailConfigurationSection>
  );
}
