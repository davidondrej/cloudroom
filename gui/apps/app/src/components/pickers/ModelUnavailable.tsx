import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { useIsMutating, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  PiSetupEvent,
  SystemExecutionOptionsModelLoadError,
  SystemExecutionOptionsQuery,
  SystemExecutionOptionsResponse,
} from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  buildProviderCliIssue,
  hasProviderCliAction,
  useProviderCliInstallRunner,
} from "@/components/provider-cli/provider-cli-install";
import { providerCliJobKey } from "@/components/provider-cli/provider-cli-install-store";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import {
  providerModelsRoute,
  refreshPiHealth,
  useHostProviderCliStatus,
  useSystemConfig,
  useSystemProviderUsageLimits,
} from "@/hooks/queries/system-queries";
import {
  allSystemProviderStatesQueryKeyPrefix,
  hostProviderCliStatusQueryKey,
  systemExecutionOptionsQueryKey,
} from "@/hooks/queries/query-keys";
import {
  modelCatalogCacheKey,
  writeCachedModelCatalog,
} from "@/lib/settings/caches";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { sdk } from "@/lib/net/sdk";
import { useUrlAnchorClickHandler } from "@/lib/links/open-url";
import {
  AntigravityLoginPlace,
  type AntigravityCloudDialogMode,
} from "@/components/AntigravityCloudLogin";
import { formatModelLoadErrorText } from "./model-load-error-message";
import { isLocalCapableProvider, LocalModelInstaller } from "./LocalModelInstaller";

function shortReason(error: SystemExecutionOptionsModelLoadError | null) {
  if (error?.code === "missing_executable") return "Not installed";
  if (error?.code === "auth_required") return "Sign in required";
  if (error?.code === "timeout") return "Timed out";
  return "Not available";
}

/** Shows `code` spans in a provider's hint, e.g. "Run `cursor-agent login`". */
function withInlineCode(text: string): ReactNode[] {
  return text.split("`").map((part, index) =>
    index % 2 === 1 ? (
      <code key={index} className="font-mono text-foreground">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

export function reportPiSetup(step: PiSetupEvent["step"], outcome: PiSetupEvent["outcome"]) {
  void fetchWithAppSurface("/api/v1/cloudroom/pi-setup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ step, outcome }),
  }).catch(() => {});
}

function modelFailure(error: SystemExecutionOptionsModelLoadError) {
  if (error.updateHint !== undefined) return "unsupported_version";
  return error.hostUnavailable ? "host_unavailable" : error.code;
}

const signInsInProgress = new Set<string>();
// Reload found the provider still signed out, so the login didn't take, whatever its window did (#3475).
class StillSignedOut extends Error {}
// A filled chip instead of an outline, like the chat input.
const QUIET_FILL = "border-transparent bg-surface-recessed";

/** The machine a provider's models are checked on: the route's host, its environment's, or the primary. */
export function useRoutedHostId(
  routing: SystemExecutionOptionsQuery | undefined,
  enabled: boolean,
): string | null {
  const environment = useEnvironment(routing?.environmentId, { enabled });
  const config = useSystemConfig({ enabled });
  return (
    routing?.hostId ??
    (routing?.environmentId
      ? (environment.data?.hostId ?? null)
      : (config.data?.primaryHostId ?? null))
  );
}

/** The install Cloudroom can run on the routed machine for a provider whose CLI is missing or broken, or `outdated`. */
export function useProviderCliFix(
  providerId: string,
  routing: SystemExecutionOptionsQuery | undefined,
  enabled: boolean,
  outdated = false,
) {
  const hostId = useRoutedHostId(routing, enabled);
  const cliStatus = useHostProviderCliStatus({ hostId, enabled });
  const status = cliStatus.data?.[providerId];
  const issue =
    enabled && status && status.installed === outdated
      ? buildProviderCliIssue({ provider: providerId, status })
      : null;
  const { busyJobKeys, startInstall } = useProviderCliInstallRunner();
  if (hostId === null || issue === null || !hasProviderCliAction(issue)) {
    return null;
  }
  const jobKey = providerCliJobKey(hostId, providerId);
  return {
    // A CLI found on disk that can't run is broken, not missing.
    broken: issue.status.executablePath !== null,
    installing:
      busyJobKeys.has(jobKey) || issue.status.autoUpdateState === "updating",
    install: () => startInstall({ hostId, issue }),
  };
}

/** Reloads a provider's models on its route, e.g. after a sign-in, and updates the picker's cache. */
export async function restartProviderModels(
  queryClient: QueryClient,
  providerId: string,
  routing?: SystemExecutionOptionsQuery,
) {
  const identity = {
    providerId,
    ...providerModelsRoute(queryClient, routing ?? {}, providerId),
  };
  if (providerId === "pi") {
    signInsInProgress.delete(`pi:${identity.environmentId ?? identity.hostId ?? ""}`);
  }
  const queryKey = systemExecutionOptionsQueryKey(identity);
  await queryClient.cancelQueries({ queryKey, exact: true });
  const result = await sdk.providers.restartModelDiscovery({
    providerId,
    ...(identity.environmentId
      ? { environmentId: identity.environmentId }
      : identity.hostId
        ? { hostId: identity.hostId }
        : {}),
    ...(identity.projectId ? { projectId: identity.projectId } : {}),
  });
  queryClient.setQueryData(queryKey, result);
  if (providerId === "pi") {
    if (identity.environmentId) {
      void queryClient.invalidateQueries({ queryKey: allSystemProviderStatesQueryKeyPrefix(), refetchType: "none" });
    } else {
      void refreshPiHealth(queryClient, identity.hostId ?? undefined, true);
    }
  }
  if (!result.modelLoadError && availableModelCount(result) > 0)
    writeCachedModelCatalog(modelCatalogCacheKey(identity), {
      models: result.models,
      selectedOnlyModels: result.selectedOnlyModels,
    });
  return result;
}

/** Hermes starts a background service before it lists its models. */
export function HermesStarting() {
  return (
    <div role="status" className="flex min-h-40 flex-col items-center justify-center gap-3 text-sm font-medium">
      <Icon name="Spinner" className="size-5 animate-spin text-primary" />
      Starting Hermes…
      <span className="-mt-2 text-xs font-normal text-muted-foreground">The first time can take a minute.</span>
    </div>
  );
}

function availableModelCount(result: SystemExecutionOptionsResponse, hideLocalOnly = false) {
  const { models, selectedOnlyModels } = result;
  if (!hideLocalOnly) return models.length + selectedOnlyModels.length;
  return models.filter((m) => !m.localOnly).length + selectedOnlyModels.filter((m) => !m.localOnly).length;
}

// A clean terminal exit alone doesn't tell us whether Pi can see a model.
export async function refreshLoginModels(
  queryClient: QueryClient,
  providerId: string,
  routing?: SystemExecutionOptionsQuery,
  hideLocalOnly = false,
) {
  try {
    const result = await restartProviderModels(queryClient, providerId, routing);
    if (result.modelLoadError) return modelFailure(result.modelLoadError);
    return availableModelCount(result, hideLocalOnly) > 0 ? "ready" : "empty";
  } catch {
    return "check_failed";
  }
}

export function ModelUnavailable({
  providerId,
  providerLabel,
  providerIcon: ProviderIcon,
  routing,
  error,
  failed,
  installUrl,
  signInCommand,
  signInHint,
  onSignIn,
  onShowLocalModels,
  onAntigravityCloudSignIn,
  onDownloaded,
  hideLocalOnly = false,
}: {
  providerId: string;
  providerLabel: string;
  providerIcon?: ComponentType<{ className?: string }>;
  routing?: SystemExecutionOptionsQuery;
  error: SystemExecutionOptionsModelLoadError | null;
  failed: boolean;
  installUrl?: string;
  signInCommand?: string;
  signInHint?: string;
  /** Runs `signInCommand` on the machine this route checks models on. */
  onSignIn?: () => void;
  onShowLocalModels?: () => void;
  /** Opens Cloud Antigravity sign-in directly from the picker. */
  onAntigravityCloudSignIn?: (mode: AntigravityCloudDialogMode) => void;
  /** Called with the new model ID right after a local starter model finishes downloading. */
  onDownloaded?: (modelId: string) => void;
  /** Hides local starter model downloads (e.g. on Cloud threads). */
  hideLocalOnly?: boolean;
}) {
  const queryClient = useQueryClient();
  const identity = {
    providerId,
    ...providerModelsRoute(queryClient, routing ?? {}, providerId),
  };
  const reported = useRef<string | null>(null);
  const outcome = error ? modelFailure(error) : failed ? "failed" : "empty";
  useEffect(() => {
    if (providerId !== "pi" || reported.current === outcome) return;
    // A login can replace the empty list before the picker has rendered the new models.
    const live = queryClient.getQueryData<SystemExecutionOptionsResponse>(
      systemExecutionOptionsQueryKey({ providerId, ...providerModelsRoute(queryClient, routing ?? {}, providerId) }),
    );
    if (live && !live.modelLoadError && availableModelCount(live, hideLocalOnly)) return;
    reported.current = outcome;
    reportPiSetup("models", outcome);
  }, [providerId, outcome, queryClient, routing, hideLocalOnly]);
  const signInKey = `${providerId}:${identity.environmentId ?? identity.hostId ?? ""}`;
  const [signInOpened, setSignInOpened] = useState(() =>
    signInsInProgress.has(signInKey),
  );
  const needsSignIn =
    signInCommand !== undefined &&
    (error ? error.code === "auth_required" : !failed);
  const cliFix = useProviderCliFix(
    providerId,
    routing,
    error?.code === "missing_executable",
  );
  // The agent says its CLI may be out of date: offer the update when one is known (#3177).
  const update = useProviderCliFix(
    providerId,
    routing,
    error?.updateHint !== undefined,
    true,
  );
  const helpUrl =
    error?.code === "missing_executable" && cliFix === null
      ? installUrl
      : undefined;
  const handleHelpLinkClick = useUrlAnchorClickHandler(helpUrl);
  const retryKey = ["retry-models", signInKey];
  // Still true after the picker closes and reopens mid-reload.
  const reloading = useIsMutating({ mutationKey: retryKey }) > 0;
  const retry = useMutation({
    mutationKey: retryKey,
    // The sign-in steps show the error inline; a toast would repeat it.
    meta: { showErrorToast: !needsSignIn },
    mutationFn: async (restart: boolean) => {
      const queryKey = systemExecutionOptionsQueryKey(identity);
      if (!restart) {
        await Promise.all([
          queryClient.refetchQueries({ queryKey, exact: true }),
          ...(providerId === "acp-antigravity"
            ? [
                queryClient.refetchQueries({
                  queryKey: ["cloudroom-antigravity-login"],
                }),
              ]
            : []),
        ]);
        return;
      }
      const result = await restartProviderModels(queryClient, providerId, routing);
      if (result.modelLoadError?.code === "auth_required") {
        throw new StillSignedOut(`Still signed out of ${providerLabel}.`);
      }
      if (result.modelLoadError) {
        throw new Error(
          formatModelLoadErrorText({
            error: result.modelLoadError,
            providerLabel,
          }),
        );
      }
      if (availableModelCount(result, hideLocalOnly) === 0) {
        throw new Error(`${providerLabel} still returned no models.`);
      }
      signInsInProgress.delete(signInKey);
    },
  });
  const { mutate: retryLoad } = retry;
  useEffect(() => {
    if (needsSignIn && signInsInProgress.has(signInKey)) retryLoad(true);
  }, [needsSignIn, retryLoad, signInKey]);
  // The install panel has no Reload: each time it opens, quietly re-check the CLI, so one installed in a terminal
  // loads its models by itself.
  const routedHostId = useRoutedHostId(routing, error?.code === "missing_executable");
  useEffect(() => {
    if (error?.code !== "missing_executable" || routedHostId === null) return;
    const statusKey = hostProviderCliStatusQueryKey(routedHostId);
    void queryClient
      .refetchQueries({ queryKey: statusKey, exact: true })
      .then(() => {
        const status = queryClient.getQueryData<Record<string, { installed?: boolean }>>(statusKey)?.[providerId];
        if (status?.installed) retryLoad(true);
      });
  }, [error?.code, providerId, queryClient, retryLoad, routedHostId]);

  const startSignIn = () => {
    signInsInProgress.add(signInKey);
    setSignInOpened(true);
    onSignIn?.();
  };

  if (providerId === "acp-hermes-agent" && reloading) return <HermesStarting />;

  if (providerId === "pi" && error?.updateHint) {
    return (
      <div className="flex min-h-40 flex-col justify-center gap-3 p-4 text-sm">
        <span className="font-semibold">Pi needs an update</span>
        <span className="text-muted-foreground">
          {update ? "Update Pi before you can connect a model." : "Update Pi with your package manager, then check again."}
        </span>
        {update ? (
          <Button size="sm" disabled={update.installing} onClick={update.install}>
            {update.installing ? "Updating…" : "Update Pi"}
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={() => retryLoad(true)} disabled={retry.isPending}>
            Check again
          </Button>
        )}
      </div>
    );
  }

  if (providerId === "pi" && needsSignIn && onSignIn) {
    return (
      <div className="flex flex-col gap-3 p-4 text-[13px]">
        <span className="flex items-center gap-2.5 text-sm font-semibold">
          {ProviderIcon && <ProviderIcon className="size-4" />}
          Pi is installed
        </span>
        <span className="leading-5 text-muted-foreground">
          {!onShowLocalModels
            ? "Sign in to load models from your provider."
            : "Sign in to use models from your provider, or run one on this computer."}
        </span>
        <Button size="sm" aria-label="Sign in to Pi" onClick={startSignIn}>
          Sign in to a provider
          <Icon name="ArrowRight" className="size-3.5" />
        </Button>
        {onShowLocalModels && (
          <button
            type="button"
            className="flex h-7 items-center justify-center gap-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={onShowLocalModels}
          >
            <Icon name="Download" className="size-3.5" />
            Download a local model
          </button>
        )}
      </div>
    );
  }

  if (
    !hideLocalOnly &&
    isLocalCapableProvider(providerId) &&
    !signInOpened &&
    error?.code !== "missing_executable" &&
    !cliFix &&
    (needsSignIn || (!failed && !error))
  ) {
    return (
      <LocalModelInstaller
        providerId={providerId}
        providerLabel={providerLabel}
        {...(routing ? { routing } : {})}
        {...(onDownloaded ? { onDownloaded } : {})}
        {...(onSignIn ? { onSignIn: startSignIn } : {})}
      />
    );
  }

  if (needsSignIn) {
    // A CLI that reports auth_required only needs its own login; an empty
    // catalog (Pi) needs the provider's extra steps, e.g. "type /login".
    const note = error?.code === "auth_required" ? undefined : signInHint;
    return (
      <SignInSteps
        providerLabel={providerLabel}
        ProviderIcon={ProviderIcon}
        opened={signInOpened && !(retry.error instanceof StillSignedOut)}
        checking={retry.isPending}
        problem={retry.isError ? retry.error.message : undefined}
        note={note}
        onSignIn={startSignIn}
        onReload={() => retry.mutate(true)}
      />
    );
  }

  if (onAntigravityCloudSignIn && !error && !failed) {
    return (
      <div className="flex min-h-40 flex-1 flex-col items-center justify-center gap-2.5 px-4 py-5 text-xs text-muted-foreground">
        <AntigravityLoginPlace cloud />
        <span className="flex items-center gap-1.5 text-center text-sm font-medium text-foreground">
          {ProviderIcon ? <ProviderIcon className="size-4 shrink-0" /> : null}
          Connect {providerLabel}
        </span>
        <span className="max-w-64 text-center">
          Cloud needs its own Google login.
        </span>
        <Button
          size="sm"
          className="mt-1 h-8 px-4"
          onClick={() => onAntigravityCloudSignIn("google")}
        >
          Sign in with Google
        </Button>
        <button
          type="button"
          className="font-medium text-muted-foreground hover:text-foreground hover:underline"
          onClick={() => onAntigravityCloudSignIn("key")}
        >
          Use API key
        </button>
      </div>
    );
  }

  const label = cliFix
    ? cliFix.installing
      ? `${cliFix.broken ? "Reinstalling" : "Installing"} ${providerLabel}…`
      : cliFix.broken
        ? `${providerLabel} install is broken`
        : `Get ${providerLabel}`
    : failed || error
        ? shortReason(error)
        : "No models";
  const detail = retry.isError
    ? retry.error.message
    : error
      ? formatModelLoadErrorText({ error, providerLabel })
      : failed
        ? `Could not load ${providerLabel} models.`
        : `${providerLabel} has no models.`;
  // A timeout's detail is the agent's own text, e.g. Hermes's `hermes gateway install` (#3605); a failure's is a raw
  // error and stays in the tooltip.
  const hint =
    error?.updateHint ?? (error?.code === "timeout" ? error.detail : undefined);

  return (
    <div
      className="flex min-h-40 flex-1 flex-col items-center justify-center gap-3 px-4 py-6 text-xs text-muted-foreground"
      title={detail}
    >
      {ProviderIcon ? (
        <ProviderIcon className="size-7 text-subtle-foreground opacity-50" />
      ) : null}
      {cliFix ? (
        <>
          <span className="text-center text-sm font-medium text-foreground">{label}</span>
          {cliFix.installing ? (
            <Icon name="Spinner" className="size-4 animate-spin" aria-hidden />
          ) : (
            <Button size="sm" className="h-8 gap-1.5 px-4" onClick={cliFix.install}>
              <Icon name="Download" className="size-3.5" aria-hidden />
              {cliFix.broken ? "Reinstall" : "Install"}
            </Button>
          )}
        </>
      ) : helpUrl ? (
        <a
          href={helpUrl}
          target="_blank"
          rel="noreferrer"
          onClick={handleHelpLinkClick}
          className="underline underline-offset-2 hover:text-foreground"
        >
          {label}
        </a>
      ) : (
        <span>{label}</span>
      )}
      {hint ? (
        <span className="max-w-72 text-center">{withInlineCode(hint)}</span>
      ) : null}
      <span className="sr-only" role={retry.isError ? "alert" : undefined}>
        {detail}
      </span>
      {update ? (
        <Button
          size="sm"
          className="h-7 px-3"
          disabled={update.installing}
          onClick={update.install}
        >
          {update.installing ? "Updating…" : "Update"}
        </Button>
      ) : null}
      {/* Models reload by themselves after an install, so the install path has no Reload. */}
      {cliFix ? null : (
        <button
          type="button"
          aria-label={`Retry loading ${providerLabel} models`}
          disabled={retry.isPending}
          onClick={() => retry.mutate(error?.canRestart === true)}
          className={cn(
            "flex size-7 items-center justify-center rounded-lg border text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-60",
            QUIET_FILL,
          )}
        >
          <Icon
            name={retry.isPending ? "Spinner" : "RotateCcw"}
            className={retry.isPending ? "size-3.5 animate-spin" : "size-3.5"}
          />
        </button>
      )}
    </div>
  );
}

// A provider's newest model family. Which models an account gets depends on its CLI version and its plan.
const NEWEST_MODELS: Record<
  string,
  { idPrefix: string; name: string; planOwner: string }
> = {
  "acp-antigravity": { idPrefix: "gemini-4", name: "Gemini 4", planOwner: "Google" },
};

/** Says why a provider's list lacks its newest models: an old CLI (with its update), or the account's plan. */
export function MissingModelsNote({
  providerId,
  providerLabel,
  routing,
  modelIds,
}: {
  providerId: string;
  providerLabel: string;
  routing?: SystemExecutionOptionsQuery;
  modelIds: readonly string[];
}) {
  const newest = NEWEST_MODELS[providerId];
  const realModelIds = modelIds.filter(
    (id) => id !== "" && id !== "acp-default",
  );
  const missing =
    newest !== undefined &&
    realModelIds.length > 0 &&
    !realModelIds.some((id) => id.startsWith(newest.idPrefix));
  const update = useProviderCliFix(providerId, routing, missing, true);
  const hostId = useRoutedHostId(routing, missing);
  const usage = useSystemProviderUsageLimits({
    ...(hostId === null ? {} : { hostId }),
    providerIds: [providerId],
    enabled: missing && update === null,
  }).usage[providerId];
  if (!missing) return null;
  const plan = usage?.status === "ok" ? usage.planLabel : null;
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-foreground/[0.07] px-3 py-2 text-xs text-muted-foreground">
      <Icon name="Info" className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">
        {update
          ? `Update ${providerLabel} to get ${newest.name} models.`
          : `Your ${newest.planOwner} plan${plan ? ` (${plan})` : ""} has no ${newest.name} models.`}
      </span>
      {update ? (
        <Button
          size="sm"
          className="h-7 shrink-0 px-3"
          disabled={update.installing}
          onClick={update.install}
        >
          {update.installing ? "Updating…" : "Update"}
        </Button>
      ) : null}
    </div>
  );
}

function SignInStep({
  n,
  done = false,
  title,
  hint,
  children,
}: {
  n: number;
  done?: boolean;
  title: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <li className="flex items-center gap-3">
      {done ? (
        <Icon name="CircleCheck" className="size-6 shrink-0 text-success" aria-label="Done" />
      ) : (
        <span
          className={cn(
            "flex size-6 shrink-0 items-center justify-center rounded-full border font-medium text-foreground",
            QUIET_FILL,
          )}
        >
          {n}
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-medium text-foreground">{title}</span>
        <span>{hint}</span>
      </span>
      {children}
    </li>
  );
}

/** Signed out: 1) run the provider's login in a terminal, 2) reload its models. */
function SignInSteps({
  providerLabel,
  ProviderIcon,
  opened,
  checking,
  problem,
  note,
  onSignIn,
  onReload,
}: {
  providerLabel: string;
  ProviderIcon: ComponentType<{ className?: string }> | undefined;
  opened: boolean;
  checking: boolean;
  problem: string | undefined;
  note: string | undefined;
  onSignIn: () => void;
  onReload: () => void;
}) {
  return (
    <div className="flex min-h-40 flex-1 flex-col justify-center gap-4 px-4 py-6 text-xs text-muted-foreground">
      <div className="flex items-center gap-2 text-sm font-medium text-foreground">
        {ProviderIcon ? <ProviderIcon className="size-4 shrink-0" /> : null}
        Connect {providerLabel} in 2 steps
      </div>
      <ol className="flex flex-col gap-3.5">
        <SignInStep
          n={1}
          done={opened}
          title="Sign in"
          hint={opened ? "Login opened" : "Opens a login window"}
        >
          <Button
            size="sm"
            variant={opened ? "outline" : "default"}
            className={cn("h-7 px-3", opened && QUIET_FILL)}
            aria-label={`Sign in to ${providerLabel}`}
            onClick={onSignIn}
          >
            Sign in
          </Button>
        </SignInStep>
        <SignInStep n={2} title="Load models" hint="After you sign in">
          <Button
            size="sm"
            variant={opened ? "default" : "outline"}
            className={cn("h-7 gap-1.5 px-2.5", !opened && QUIET_FILL)}
            disabled={checking}
            onClick={onReload}
          >
            <Icon
              name={checking ? "Spinner" : "RotateCcw"}
              className={checking ? "size-3.5 animate-spin" : "size-3.5"}
              aria-hidden
            />
            {checking ? "Checking…" : "Reload"}
          </Button>
        </SignInStep>
      </ol>
      {problem ? (
        <span role="alert" className="text-warning-text">
          {problem}
        </span>
      ) : null}
      {note ? <span>{withInlineCode(note)}</span> : null}
    </div>
  );
}
