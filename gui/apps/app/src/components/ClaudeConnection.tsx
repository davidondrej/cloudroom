import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { installPercent } from "@cloudroom/domain/install-progress";
import { Button } from "@cloudroom/shared-ui/button";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import {
  buildProviderCliIssue,
  hasProviderCliAction,
  missingProviderTarget,
  useProviderCliInstallRunner,
} from "@/components/provider-cli/provider-cli-install";
import {
  openProviderCliInstallLog,
  providerCliJobKey,
} from "@/components/provider-cli/provider-cli-install-store";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import { allSystemProviderStatesQueryKeyPrefix } from "@/hooks/queries/query-keys";
import {
  useHostProviderCliStatus,
  useSystemConfig,
} from "@/hooks/queries/system-queries";
import { sdk } from "@/lib/net/sdk";
import { localHostDaemonHostIdAtom } from "@/lib/settings/system-config";
import { useAsyncAtomState } from "@/lib/settings/async-atom";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { ClaudeApiKeyForm } from "./ClaudeApiKeyForm";
import { CopyableInlineLabel } from "@/components/ui/copy-button";

export interface ClaudeConnectionTarget {
  target: "local" | "cloud";
  hostId?: string | null;
  environmentId?: string | null;
}
const signInUrl = z
  .string()
  .max(8192)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        !url.username &&
        !url.password &&
        [
          "https://claude.ai",
          "https://claude.com",
          "https://platform.claude.com",
        ].includes(url.origin) &&
        ["/oauth/authorize", "/cai/oauth/authorize"].includes(url.pathname)
      );
    } catch {
      return false;
    }
  }, "Unexpected Claude sign-in URL.");
const schema = z.object({
  state: z.enum([
    "missing",
    "waiting",
    "connected",
    "unavailable",
    "error",
    "expired",
  ]),
  message: z.string().nullable(),
  login_id: z.string().nullable(),
  verification_url: signInUrl.nullable(),
  manual_url: signInUrl.nullable().optional(),
  installing_since: z.number().nullable().optional(),
  install_download: z.object({ done_mb: z.number(), total_mb: z.number() }).nullable().optional(),
  host_id: z.string().optional(),
});
type Status = z.infer<typeof schema>;
const returnsToMac = (url: string) => {
  try {
    const redirect = new URL(url).searchParams.get("redirect_uri");
    return (
      redirect?.startsWith("http://localhost") === true ||
      redirect?.startsWith("http://127.0.0.1") === true
    );
  } catch {
    return false;
  }
};
function parseSignInCode(raw: string): { code: string; state?: string; pasted: string } {
  try {
    const url = new URL(raw);
    const code = url.searchParams.get("code")?.trim();
    const state = url.searchParams.get("state")?.trim() || undefined;
    if (code) return { code, state, pasted: state ? `${code}#${state}` : code };
  } catch {
    // Plain one-time code or code#state.
  }
  const [code = "", state] = raw.split("#");
  return { code: code.trim(), state: state?.trim() || undefined, pasted: raw };
}
/** True when Claude signs in on another machine than the one this browser runs on (added over SSH, or the app on a phone).
 *  Its automatic link returns to that machine's localhost, so those sign-ins use the one-time code, as Cloud does (#1510). */
function useSignsInElsewhere() {
  const here = useAsyncAtomState(localHostDaemonHostIdAtom, null);
  return (status?: Status) =>
    Boolean(status?.host_id) &&
    !here.isLoading &&
    status?.host_id !== here.data;
}
type Action = {
  action?: "login" | "cancel" | "complete" | "setup-token";
  force?: boolean;
  requestId?: string;
  code?: string;
  state?: string;
};

async function request(
  target: ClaudeConnectionTarget,
  input?: Action,
  signal?: AbortSignal,
): Promise<Status> {
  if (target.target === "cloud")
    return schema.parse(await sdk.cloudroom.claudeAuth(input, signal));
  return sdk.plugins.callRpc({
    pluginId: "provider-claude-code",
    method: "claudeAccount",
    input: {
      ...(target.hostId ? { hostId: target.hostId } : {}),
      ...(target.environmentId ? { environmentId: target.environmentId } : {}),
      action: input?.action ?? "status",
      ...input,
    },
    outputSchema: schema,
    signal,
  });
}
/** Sign-ins whose link came after Connect returned (Claude Code was still installing or starting); opened once it arrives. */
const openWhenReady = new Set<string>();
/** Cloud setup-token attempt currently in flight before its first response arrives. */
let pendingCloudLoginId: string | null = null;
/** In-flight Cloud setup-token attempts cancelled before returning, so they never open a stray browser tab. */
const cancelledCloudLogins = new Set<string>();
const SIGN_IN_OPEN_EVENT = "cloudroom:claude-sign-in-open";
let unopenedSignInUrl: string | null = null;
let openAttempt = 0;

function setUnopenedSignInUrl(url: string | null) {
  if (unopenedSignInUrl === url) return;
  unopenedSignInUrl = url;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SIGN_IN_OPEN_EVENT));
}

/** Opens Claude's sign-in link and records when the desktop app reports the system browser didn't open (#4251). */
function openClaudeSignInUrl(url: string) {
  const attempt = ++openAttempt;
  setUnopenedSignInUrl(null);
  void Promise.resolve(openUrlInExternalBrowser(url)).then(
    (opened) => {
      if (opened === false && openAttempt === attempt) setUnopenedSignInUrl(url);
    },
    () => {
      if (openAttempt === attempt) setUnopenedSignInUrl(url);
    },
  );
}

function clearUnopenedSignInUrl() {
  openAttempt++;
  setUnopenedSignInUrl(null);
}

function subscribeUnopenedSignInUrl(listener: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(SIGN_IN_OPEN_EVENT, listener);
  return () => window.removeEventListener(SIGN_IN_OPEN_EVENT, listener);
}

function useUnopenedSignInUrl(): string | null {
  return useSyncExternalStore(
    subscribeUnopenedSignInUrl,
    () => unopenedSignInUrl,
    () => null,
  );
}

/** Cancels an in-progress Cloud Claude install or sign-in when leaving setup or picking another agent. */
export function cancelPendingClaudeSignIn(loginId?: string | null): Promise<boolean> {
  const pendingId = pendingCloudLoginId;
  if (pendingId) {
    pendingCloudLoginId = null;
    cancelledCloudLogins.add(pendingId);
  }
  const ids = [...new Set([loginId, pendingId].filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return Promise.resolve(false);
  for (const id of ids) openWhenReady.delete(id);
  clearUnopenedSignInUrl();
  return Promise.all(
    ids.map((requestId) =>
      sdk.cloudroom.claudeAuth({ action: "cancel", requestId }).catch(() => {}),
    ),
  ).then(() => true);
}

/** `quiet`: for screens open all day, like the composer. One check, then again only after a sign-in or 5 minutes
 *  (db-load-budget: no polling every app makes all the time). `fresh`: bust the host's 15 s status cache after an auth failure. */
export function useClaudeConnection(
  target: ClaudeConnectionTarget,
  enabled = true,
  quiet = false,
  fresh = false,
) {
  const account = useCloudroomAccount();
  const query = useQuery({
    queryKey: [
      "claude-connection",
      target.target,
      // Cloud's login is per account, never per host: one cache for every Cloud caller.
      target.target === "cloud" ? "primary" : target.environmentId ?? target.hostId ?? "primary",
      target.target === "cloud" ? account.data?.account?.id : null,
    ],
    queryFn: ({ signal }) =>
      request(
        target,
        fresh && target.target === "local" ? { force: true } : undefined,
        signal,
      ),
    enabled:
      enabled && (target.target === "local" || account.data?.ready === true),
    retry: false,
    staleTime: fresh ? 0 : quiet ? 5 * 60_000 : 30_000,
    refetchOnWindowFocus: !quiet,
    refetchInterval: (query) =>
      query.state.data?.state === "waiting" ? 1500 : quiet ? false : 60_000,
  });
  const { state, login_id: loginId, verification_url: url } = query.data ?? {};
  useEffect(() => {
    if (state === "waiting" && loginId && url && openWhenReady.delete(loginId)) openClaudeSignInUrl(url);
  }, [state, loginId, url]);
  return query;
}

function useLocalClaudeInstall(
  target: ClaudeConnectionTarget,
  state: Status["state"] | undefined,
  enabled: boolean,
) {
  const isLocal = enabled && target.target === "local";
  const environment = useEnvironment(target.environmentId ?? undefined, {
    enabled: isLocal && Boolean(target.environmentId),
  });
  const primaryHostId = useSystemConfig({
    enabled: isLocal && !target.environmentId && !target.hostId,
  }).data?.primaryHostId ?? null;
  const hostId = isLocal
    ? target.environmentId
      ? (environment.data?.hostId ?? null)
      : (target.hostId ?? primaryHostId)
    : null;
  const cliStatus = useHostProviderCliStatus({
    hostId,
    enabled: isLocal && hostId !== null,
  });
  const status = cliStatus.data?.["claude-code"];
  const cliIssue = status ? buildProviderCliIssue({ provider: "claude-code", status }) : null;
  const installTarget =
    cliIssue && hasProviderCliAction(cliIssue) && cliIssue.action.kind === "install"
      ? cliIssue
      : missingProviderTarget({ id: "claude-code", displayName: "Claude Code" });
  const { busyJobKeys, failuresByJobKey, runningJob, runningJobKey, startInstall } =
    useProviderCliInstallRunner();
  const jobKey = hostId ? providerCliJobKey(hostId, "claude-code") : null;
  const isInstalling = jobKey !== null && busyJobKeys.has(jobKey);
  const installingSince =
    jobKey !== null && runningJobKey === jobKey ? runningJob?.startedAt : undefined;
  const installFailure = jobKey ? failuresByJobKey.get(jobKey) : undefined;
  const cliResponded =
    state === "connected" ||
    state === "missing" ||
    state === "expired" ||
    state === "waiting";
  const needsInstall =
    isLocal &&
    hostId !== null &&
    !cliResponded &&
    status?.installed === false;
  return {
    hostId,
    needsInstall,
    isInstalling,
    installingSince,
    installFailure,
    startInstall: (onInstalled?: () => void) => {
      if (!hostId) return;
      startInstall({ hostId, issue: installTarget, onInstalled });
    },
  };
}

export function ClaudeConnectionButton({
  target,
  hostId,
  environmentId,
  className,
  text,
  onConnected,
  quiet = false,
  startInstallOnOpen = false,
}: ClaudeConnectionTarget & {
  className?: string;
  text?: string;
  onConnected?: () => void;
  /** See useClaudeConnection. The open panel still checks on its own. */
  quiet?: boolean;
  /** Clicking the button when Claude CLI is missing opens the popover and starts installation right away. */
  startInstallOnOpen?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [autoInstallNonce, setAutoInstallNonce] = useState(0);
  const auth = useClaudeConnection({ target, hostId, environmentId }, true, quiet);
  const connected = useRefreshOnClaudeConnect(auth.data?.state === "connected", onConnected);
  const install = useLocalClaudeInstall(
    { target, hostId, environmentId },
    auth.data?.state,
    !connected,
  );
  if ((auth.isPending && !install.needsInstall && !startInstallOnOpen) || connected) return null;
  const showInstall = install.needsInstall || startInstallOnOpen;
  const label = install.isInstalling || auth.data?.installing_since
    ? "Installing…"
    : text ??
      (auth.data?.state === "waiting"
        ? "Finish"
        : showInstall
          ? "Install & Connect"
          : auth.data?.state === "error" || auth.data?.state === "expired"
            ? "Try again"
            : "Connect");
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next && startInstallOnOpen && install.needsInstall && !install.isInstalling && !install.installFailure) {
          setAutoInstallNonce((n) => n + 1);
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={cn("h-7 px-2.5 text-xs", className)}
          aria-label={`Connect Claude · ${target === "cloud" ? "Cloud" : "Local"}`}
        >
          {label}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        sideOffset={6}
        mobileTitle="Connect Claude"
        className="w-72 p-3"
      >
        <ClaudeConnectionPanel
          target={{ target, hostId, environmentId }}
          autoInstallNonce={autoInstallNonce}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/** Once Claude connects, reloads model lists and provider health so Send unblocks right away. */
export function useRefreshOnClaudeConnect(connected: boolean, onConnected?: () => void) {
  const client = useQueryClient();
  useEffect(() => {
    if (!connected) return;
    void client.invalidateQueries({ queryKey: ["systemExecutionOptions"] });
    void client.invalidateQueries({ queryKey: allSystemProviderStatesQueryKeyPrefix() });
    onConnected?.();
  }, [connected, client, onConnected]);
  return connected;
}

type SignInActionInput =
  | "login"
  | "restart"
  | "cancel"
  | "complete"
  | { kind: "login" | "restart" | "cancel" | "complete"; force?: boolean };

function useClaudeSignInFlow(target: ClaudeConnectionTarget, fresh = false) {
  const [code, setCode] = useState("");
  const [manual, setManual] = useState(false);
  const unopenedUrl = useUnopenedSignInUrl();
  const client = useQueryClient();
  const auth = useClaudeConnection(target, true, false, fresh);
  const elsewhere = useSignsInElsewhere();
  const codeFlow = manual || elsewhere(auth.data);
  const action = useMutation({
    mutationFn: async (raw: SignInActionInput) => {
      const kind = typeof raw === "string" ? raw : raw.kind;
      const force = typeof raw === "string" ? false : raw.force === true;
      const isLogin = kind === "login" || kind === "restart";
      const codeInput = code.trim();
      if (kind !== "complete") setCode("");
      if (kind === "cancel" || kind === "restart") {
        const activeId = auth.data?.login_id;
        if (activeId) openWhenReady.delete(activeId);
        clearUnopenedSignInUrl();
      }
      if (kind === "restart" && auth.data?.login_id) {
        await request(target, {
          action: "cancel",
          requestId: auth.data.login_id,
        }).catch(() => null);
      }
      const requestId = isLogin ? crypto.randomUUID() : auth.data?.login_id;
      if (!requestId) throw new Error("Sign-in expired. Start again.");
      const openSignIn = (result: Status) => {
        if (result.state === "error") throw new Error(result.message ?? "Claude sign-in failed.");
        if (result.state === "waiting" && result.verification_url) openClaudeSignInUrl(result.verification_url);
        else if (result.state === "waiting") openWhenReady.add(result.login_id ?? requestId);
        return result;
      };
      // Cloud first tries a one-year token made on this Mac (ADR 0121); the VM code flow is the fallback.
      // Sandboxes have no fallback, so its error must not hide why the token failed.
      let tokenError: unknown = null;
      if (isLogin && target.target === "cloud") {
        pendingCloudLoginId = requestId;
        const result = await request(target, {
          action: "setup-token",
          requestId,
        })
          .catch((error: unknown) => {
            tokenError = error;
            return null;
          })
          .finally(() => {
            if (pendingCloudLoginId === requestId) pendingCloudLoginId = null;
          });
        if (cancelledCloudLogins.delete(requestId)) {
          if (result?.state === "waiting") {
            await sdk.cloudroom
              .claudeAuth({ action: "cancel", requestId: result.login_id ?? requestId })
              .catch(() => {});
          }
          return { state: "missing", message: null, login_id: null, verification_url: null };
        }
        if (result && result.state !== "error") return openSignIn(result);
        if (result) tokenError = new Error(result.message ?? "Claude sign-in failed.");
      }
      let input: Action = {
        action: isLogin ? "login" : kind,
        requestId,
        ...(isLogin && force && target.target === "local"
          ? { force: true }
          : {}),
      };
      if (kind === "complete") {
        const { code: authorizationCode, state, pasted } = parseSignInCode(codeInput);
        const activeUrl =
          (codeFlow ? auth.data?.manual_url : auth.data?.verification_url) ?? "";
        let expected: string | null = null;
        try {
          expected = activeUrl ? new URL(activeUrl).searchParams.get("state") : null;
        } catch {
          expected = null;
        }
        if (
          !authorizationCode ||
          !expected ||
          (state && state !== expected) ||
          codeInput.startsWith("sk-ant-")
        )
          throw new Error(
            "Paste the one-time code from this sign-in, not a token or API key.",
          );
        const isSetupToken =
          target.target === "cloud" &&
          Boolean(activeUrl) &&
          returnsToMac(activeUrl);
        input = {
          ...input,
          code: isSetupToken ? pasted : authorizationCode,
          state: expected,
        };
      }
      const result = await request(target, input).catch((error: unknown) => {
        throw tokenError ?? error;
      });
      const link = elsewhere(result)
        ? result.manual_url
        : result.verification_url;
      if (isLogin && link) {
        setManual(false);
        openClaudeSignInUrl(link);
      }
      if (
        result.state === "error" ||
        (kind === "complete" && result.state === "waiting" && result.message)
      )
        throw new Error(result.message ?? "Claude sign-in failed.");
      if (kind === "complete") setCode("");
      return result;
    },
    meta: { showErrorToast: false },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["claude-connection"] });
      void client.invalidateQueries({ queryKey: allSystemProviderStatesQueryKeyPrefix() });
      void client.invalidateQueries({ queryKey: ["systemExecutionOptions"] });
    },
  });
  const state = auth.data?.state;
  const install = useLocalClaudeInstall(target, state, target.target === "local");
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const startInstallAndConnect = () => {
    install.startInstall(() => {
      void request(target, { force: true })
        .then((next) => {
          void client.invalidateQueries({ queryKey: ["claude-connection"] });
          void client.invalidateQueries({ queryKey: allSystemProviderStatesQueryKeyPrefix() });
          void client.invalidateQueries({ queryKey: ["systemExecutionOptions"] });
          if (mountedRef.current && next.state !== "connected") {
            action.mutate("login");
          }
        })
        .catch(() => {
          void client.invalidateQueries({ queryKey: ["claude-connection"] });
        });
    });
  };
  const error = (auth.error?.message ?? action.error?.message)?.replace(/^HTTP \d+: /, "");
  const statusMessage =
    auth.data?.message && auth.data.message !== error ? auth.data.message : null;
  const statusIsError = state === "error" || state === "expired";
  const signInUrl = codeFlow
    ? auth.data?.manual_url
    : auth.data?.verification_url;
  const browserUnopened = Boolean(signInUrl && unopenedUrl === signInUrl);
  const tokenCodeReady =
    target.target === "cloud" &&
    state === "waiting" &&
    Boolean(signInUrl) &&
    returnsToMac(signInUrl!);
  // Cloud supports pasting a one-time code immediately (both setup-token and VM code flow).
  const pasteCode = target.target === "cloud" ? Boolean(signInUrl) : codeFlow;
  return {
    auth,
    action,
    code,
    setCode,
    codeFlow,
    setManual,
    tokenCodeReady,
    browserUnopened,
    state,
    error,
    statusMessage,
    statusIsError,
    signInUrl,
    pasteCode,
    install,
    startInstallAndConnect,
  };
}

/** Inline Claude sign-in/continue controls for timeline rows (AuthFailureRow and CloudLoginRow). */
export function ClaudeInlineSignIn({
  target,
  onContinue,
  continuing = false,
  fresh = false,
  rejected = false,
}: {
  target: ClaudeConnectionTarget;
  onContinue?: () => void;
  continuing?: boolean;
  fresh?: boolean;
  /** Claude rejected a login that still reads as connected (Cloud only knows one is saved): sign-in leads, and
   *  nothing continues by itself here, since "connected" proves no new login. Core continues the thread when one lands. */
  rejected?: boolean;
}) {
  const {
    auth,
    action,
    code,
    setCode,
    codeFlow,
    setManual,
    tokenCodeReady,
    browserUnopened,
    state,
    error,
    statusMessage,
    statusIsError,
    signInUrl,
    pasteCode,
    install,
    startInstallAndConnect,
  } = useClaudeSignInFlow(target, fresh);
  const connected = state === "connected";
  const sawSignedOut = useRef(false);
  useEffect(() => {
    if (auth.data && !connected) sawSignedOut.current = true;
    else if (connected && sawSignedOut.current) {
      sawSignedOut.current = false;
      if (!rejected) onContinue?.();
    }
  }, [auth.data, connected, onContinue, rejected]);

  return (
    <div className="flex flex-col gap-2">
      {connected ? (
        <div className="flex flex-wrap items-center gap-2">
          {onContinue ? (
            <Button
              type="button"
              size="sm"
              variant={rejected ? "ghost" : "outline"}
              className={rejected ? "order-last text-muted-foreground" : undefined}
              disabled={continuing}
              onClick={onContinue}
            >
              <Icon name="RotateCcw" className="size-3.5" aria-hidden />
              {continuing ? "Starting…" : "Continue"}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant={rejected ? "outline" : "ghost"}
            className={rejected ? undefined : "text-muted-foreground"}
            disabled={action.isPending}
            onClick={() => action.mutate({ kind: "login", force: true })}
          >
            {action.isPending ? "Opening sign-in…" : "Sign in again"}
          </Button>
          {rejected && target.target === "cloud" ? <ClaudeApiKeyForm inline /> : null}
        </div>
      ) : state === "waiting" && auth.data?.installing_since ? (
        <div className="flex flex-col gap-2">
          <div className="max-w-xs text-xs">
            <InstallProgress since={auth.data.installing_since} download={auth.data.install_download} />
          </div>
          <div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              disabled={action.isPending}
              onClick={() => action.mutate("cancel")}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : state === "waiting" ? (
        <div className="flex flex-col gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!signInUrl}
              onClick={() => {
                if (signInUrl) openClaudeSignInUrl(signInUrl);
              }}
            >
              <Icon name="ExternalLink" className="size-3.5" aria-hidden />
              {signInUrl ? "Open sign-in page" : "Getting sign-in link…"}
            </Button>
            {target.target === "local" && !codeFlow && auth.data?.manual_url ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                onClick={() => {
                  setManual(true);
                  openClaudeSignInUrl(auth.data!.manual_url!);
                }}
              >
                Use a code
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              disabled={action.isPending}
              onClick={() => action.mutate("restart")}
            >
              Try again
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              disabled={action.isPending}
              onClick={() => action.mutate("cancel")}
            >
              Cancel
            </Button>
          </div>
          {browserUnopened ? (
            <p role="alert" className="text-destructive">
              Your browser didn't open. Copy this link and paste it into any browser:
            </p>
          ) : (
            <p className="text-muted-foreground">
              {!signInUrl
                ? "Getting the sign-in link…"
                : pasteCode
                  ? tokenCodeReady
                    ? "Approve in your browser, or paste the code from claude.ai."
                    : "Approve in your browser, then paste the one-time code."
                  : "Approve in your browser. This updates automatically."}
            </p>
          )}
          {signInUrl ? (
            <div className="max-w-sm rounded-md border border-input px-2 py-1">
              <CopyableInlineLabel
                text={signInUrl}
                label="Copy sign-in link"
                successMessage="Sign-in link copied."
              />
            </div>
          ) : null}
          {pasteCode ? (
            <form
              className="flex max-w-sm gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                action.mutate("complete");
              }}
            >
              <input
                type="password"
                maxLength={2048}
                autoComplete="off"
                spellCheck={false}
                placeholder="One-time code"
                aria-label="One-time sign-in code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1"
              />
              <Button
                type="submit"
                size="sm"
                variant="outline"
                disabled={!code.trim() || action.isPending}
              >
                {action.isPending ? "…" : "Connect"}
              </Button>
            </form>
          ) : null}
        </div>
      ) : install.isInstalling ? (
        <div className="max-w-xs text-xs">
          <InstallProgress since={install.installingSince ?? Date.now()} label="Installing Claude Code" />
        </div>
      ) : install.needsInstall ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={startInstallAndConnect}
          >
            {install.installFailure ? "Retry Install & Connect" : "Install & Connect"}
          </Button>
          {install.installFailure ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              onClick={() => openProviderCliInstallLog(install.installFailure!.logDialogState)}
            >
              View log
            </Button>
          ) : null}
        </div>
      ) : auth.isError || state === "unavailable" ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={auth.isFetching}
            onClick={() => void auth.refetch()}
          >
            Check again
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={action.isPending}
            onClick={() => action.mutate("login")}
          >
            {action.isPending
              ? "Opening sign-in…"
              : statusIsError
                ? "Try again"
                : "Sign in with Claude"}
          </Button>
          {target.target === "cloud" ? <ClaudeApiKeyForm inline /> : null}
        </div>
      )}
      {statusMessage ? (
        <p
          role={statusIsError ? "alert" : "status"}
          className={
            statusIsError
              ? "text-xs text-destructive"
              : "text-xs text-muted-foreground"
          }
        >
          {statusMessage}
        </p>
      ) : null}
      {install.installFailure && !install.isInstalling ? (
        <p role="alert" className="text-xs text-destructive">
          {install.installFailure.logDialogState.message}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function ClaudeConnectionPanel({
  target,
  onClose,
  heading,
  autoInstallNonce = 0,
}: {
  target: ClaudeConnectionTarget;
  onClose?: () => void;
  heading?: ReactNode;
  autoInstallNonce?: number;
}) {
  const {
    auth,
    action,
    code,
    setCode,
    codeFlow,
    setManual,
    tokenCodeReady,
    browserUnopened,
    state,
    error,
    statusMessage,
    statusIsError,
    signInUrl,
    pasteCode,
    install,
    startInstallAndConnect,
  } = useClaudeSignInFlow(target);
  const handledAutoInstallRef = useRef(0);
  useEffect(() => {
    if (
      autoInstallNonce > handledAutoInstallRef.current &&
      install.needsInstall &&
      !install.isInstalling &&
      !install.installFailure
    ) {
      handledAutoInstallRef.current = autoInstallNonce;
      startInstallAndConnect();
    }
  }, [
    autoInstallNonce,
    install.installFailure,
    install.isInstalling,
    install.needsInstall,
    startInstallAndConnect,
  ]);
  return (
    <div className="space-y-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        {heading ?? (
          <p className="text-sm font-medium">
            Connect Claude{" "}
            <span className="font-normal text-muted-foreground">
              · {target.target === "cloud" ? "Cloud" : "Local"}
            </span>
          </p>
        )}
        {onClose && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close"
            className="size-6 shrink-0"
            onClick={onClose}
          >
            <Icon name="X" className="size-3.5" />
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {install.installFailure && !install.isInstalling && (
        <p role="alert" className="text-destructive">
          {install.installFailure.logDialogState.message}
        </p>
      )}
      {statusMessage && (
        <p
          role={statusIsError ? "alert" : "status"}
          className={statusIsError ? "text-destructive" : "text-muted-foreground"}
        >
          {statusMessage}
        </p>
      )}
      {state === "waiting" && auth.data?.installing_since ? (
        <>
          <InstallProgress since={auth.data.installing_since} download={auth.data.install_download} />
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs text-muted-foreground"
            disabled={action.isPending}
            onClick={() => action.mutate("cancel")}
          >
            Cancel
          </Button>
        </>
      ) : state === "waiting" ? (
        <>
          <p className="text-muted-foreground">
            {!signInUrl
              ? "Getting the sign-in link…"
              : pasteCode
                ? tokenCodeReady
                  ? "Approve in your browser, or paste the code from claude.ai."
                  : "Approve in your browser, then paste the one-time code."
                : "Approve in your browser. This updates automatically."}
          </p>
          {signInUrl && (
            <div className="space-y-0.5">
              {browserUnopened ? (
                <p role="alert" className="text-destructive">
                  Your browser didn't open. Copy this link and paste it into any browser:
                </p>
              ) : (
                <p className="text-muted-foreground">Browser didn't open? Copy this link:</p>
              )}
              <div className="rounded-md border border-input px-2 py-1">
                <CopyableInlineLabel
                  text={signInUrl}
                  label="Copy sign-in link"
                  successMessage="Sign-in link copied."
                />
              </div>
            </div>
          )}
          {pasteCode && (
            <form
              className="flex gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                action.mutate("complete");
              }}
            >
              <input
                type="password"
                maxLength={2048}
                autoComplete="off"
                spellCheck={false}
                placeholder="One-time code"
                aria-label="One-time sign-in code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1"
              />
              <Button
                type="submit"
                size="sm"
                className="h-7 text-xs"
                disabled={!code.trim() || action.isPending}
              >
                {action.isPending ? "…" : "Connect"}
              </Button>
            </form>
          )}
          <div className="flex flex-wrap gap-1">
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              disabled={!signInUrl}
              onClick={() => {
                if (signInUrl) openClaudeSignInUrl(signInUrl);
              }}
            >
              Open sign-in page
            </Button>
            {target.target === "local" &&
              !codeFlow &&
              auth.data?.manual_url && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs text-muted-foreground"
                  onClick={() => {
                    setManual(true);
                    openClaudeSignInUrl(auth.data!.manual_url!);
                  }}
                >
                  Use a code
                </Button>
              )}
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs text-muted-foreground"
              disabled={action.isPending}
              onClick={() => action.mutate("restart")}
            >
              Try again
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs text-muted-foreground"
              disabled={action.isPending}
              onClick={() => action.mutate("cancel")}
            >
              Cancel
            </Button>
          </div>
          {target.target === "cloud" && <ClaudeApiKeyForm />}
        </>
      ) : install.isInstalling ? (
        <InstallProgress since={install.installingSince ?? Date.now()} label="Installing Claude Code" />
      ) : install.needsInstall ? (
        <div className="flex flex-wrap gap-1.5">
          <Button
            size="sm"
            className="h-7 flex-1 text-xs"
            onClick={startInstallAndConnect}
          >
            {install.installFailure ? "Retry Install & Connect" : "Install & Connect"}
          </Button>
          {install.installFailure ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs text-muted-foreground"
              onClick={() => openProviderCliInstallLog(install.installFailure!.logDialogState)}
            >
              View log
            </Button>
          ) : null}
        </div>
      ) : auth.isError || state === "unavailable" ? (
        <Button
          variant="outline"
          size="sm"
          className="h-7 w-full text-xs"
          disabled={auth.isFetching}
          onClick={() => void auth.refetch()}
        >
          Check again
        </Button>
      ) : (
        <>
          <Button
            size="sm"
            className="h-7 w-full text-xs"
            disabled={action.isPending}
            onClick={() => action.mutate("login")}
          >
            {action.isPending
              ? "Opening sign-in…"
              : statusIsError
                ? "Try again"
                : "Sign in with Claude"}
          </Button>
          {target.target === "cloud" && <ClaudeApiKeyForm />}
        </>
      )}
    </div>
  );
}

/** The time, ticking every second while `since` is set. */
export function useTicking(since: number | null | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!since) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  return now;
}

/** A rough install percent that ticks every second while `since` is set, else null (ADR 20261111-123959). */
export function useInstallPercent(since: number | null | undefined): number | null {
  const now = useTicking(since);
  return since ? installPercent(since, now) : null;
}

/** After this long, an install says it's slow and that nobody has to wait for it. */
const SLOW_INSTALL_S = 90;
/** A CLI install shows itself: Claude Code before Cloud sign-in, or `label` in a thread's missing-CLI row (ADR 20261111-123959).
 *  With `download`, the bar follows the real download instead of the time. */
export function InstallProgress({ since, label = "Installing Claude Code", download }: { since: number; label?: string; download?: Status["install_download"] }) {
  const now = useTicking(since);
  const activeDownload = download && download.total_mb > 0 ? download : null;
  const percent = activeDownload ? Math.min(95, Math.max(0, Math.round((95 * activeDownload.done_mb) / activeDownload.total_mb))) : installPercent(since, now);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <div className="space-y-1.5">
      <p className="flex justify-between text-muted-foreground">
        <span>{label}</span>
        <span className="tabular-nums">{activeDownload ? `${activeDownload.done_mb} of ${activeDownload.total_mb} MB · ` : null}{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>
      </p>
      <div role="progressbar" aria-label={label} className="h-1 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-1000 ease-linear"
          style={{ width: `${percent}%` }}
        />
      </div>
      {activeDownload && seconds >= SLOW_INSTALL_S && (
        <p className="text-muted-foreground">Slow connection. You don't have to wait: connect another agent now, and this keeps installing.</p>
      )}
    </div>
  );
}
