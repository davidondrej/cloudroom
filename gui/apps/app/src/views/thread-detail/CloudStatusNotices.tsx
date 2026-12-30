import { useEffect, useRef, useState } from "react";
import { Icon } from "@cloudroom/shared-ui/icon";
import { OtherMacUnavailableError } from "@/cloud/mac-connection";
import { CloudDiskNotice } from "@/components/CloudDiskNotice";
import {
  CloudRestoreNotice,
  ContinueFromCopyButton,
} from "@/components/CloudUsageLimitNotice";
import { VpsThreadNotice } from "@/components/VpsThreadNotice";
import { FixPrompt } from "@/components/ui/fix-prompt";
import { requestCloudThreadWake } from "@/hooks/useCloudThreadWake";
import type {
  useCloudroomThread,
  useRetryCloudStart,
} from "@/hooks/queries/cloudroom-queries";
import { cloudThreadFixPrompt, plainError } from "@/lib/fix-prompts";
import { openUpgrade, splitUpgradeLink } from "@/lib/upgrade-prompt";

// Real app logs show brief sandbox/network blips recover in seconds; wait 15 s before showing Reconnecting.
const RECONNECT_GRACE_MS = 15_000;
const RETRY_SPIN_MIN_MS = 600;
const RETRY_PULSE_MS = 760;

export function CloudStatusNotices({
  threadId,
  providerId,
  isCloud,
  shouldHide,
  loginRow,
  remoteDisconnected,
  teleporting,
  movingToLocal,
  sending,
  runtimeDisplayStatus,
  cloudState,
  retryCloudStart,
}: {
  threadId: string;
  providerId: string;
  isCloud: boolean;
  shouldHide: boolean;
  loginRow: boolean;
  remoteDisconnected: boolean;
  teleporting: boolean;
  movingToLocal: boolean;
  sending: boolean;
  runtimeDisplayStatus: string;
  cloudState: ReturnType<typeof useCloudroomThread>;
  retryCloudStart: ReturnType<typeof useRetryCloudStart>;
}) {
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [reconnectingLong, setReconnectingLong] = useState(false);

  const data = cloudState.data;
  const fetchFailed =
    cloudState.error instanceof TypeError ||
    cloudState.error instanceof OtherMacUnavailableError;
  const offline =
    fetchFailed || (typeof navigator !== "undefined" && !navigator.onLine);
  const cloudError =
    data?.move === "moving"
      ? undefined
      : (retryCloudStart.error?.message ??
        (fetchFailed ? undefined : cloudState.error?.message) ??
        data?.error);
  const reconnectingNow = Boolean(
    !cloudError && (offline || data?.reconnecting),
  );

  useEffect(() => {
    if (!reconnectingNow) return;
    const timer = window.setTimeout(
      () => setReconnectingLong(true),
      RECONNECT_GRACE_MS,
    );
    return () => {
      window.clearTimeout(timer);
      setReconnectingLong(false);
    };
  }, [reconnectingNow]);

  if (!isCloud || shouldHide) return null;

  const vpsNotice =
    data?.vps || data?.move ? (
      <VpsThreadNotice
        threadId={threadId}
        move={data.move}
        outOfMemory={data.outOfMemory}
      />
    ) : null;

  if (!data?.usageLimit && (data?.disk || vpsNotice)) {
    return data?.disk ? (
      <>
        <CloudDiskNotice
          threadId={threadId}
          disk={data.disk}
          awake={data.awake}
          vps={data.vps}
        />
        {vpsNotice}
      </>
    ) : (
      vpsNotice
    );
  }

  if (remoteDisconnected || loginRow || data?.usageLimit) return null;

  // A restarting/full server shows the website's waiting message immediately.
  const restore = cloudError ? null : (data?.restore ?? null);
  const waiting = cloudError || restore ? null : (data?.waiting ?? null);
  const showReconnecting =
    Boolean(waiting) || (!restore && reconnectingNow && reconnectingLong);
  const fresh = !cloudState.isStale || cloudState.isFetchedAfterMount;
  const awake = data ? data.awake : true;
  const waking = Boolean(data?.sessionId && data.waking && !awake);
  const pendingDelivery = (data?.pendingDelivery ?? 0) > 0;
  const waitingForSend = Boolean(
    data?.sessionId &&
      (pendingDelivery ||
        sending ||
        ((runtimeDisplayStatus === "starting" ||
          runtimeDisplayStatus === "active") &&
          !awake)),
  );

  const showRestoreCard =
    fresh &&
    !cloudError &&
    !reconnectingNow &&
    !showReconnecting &&
    !data?.paused &&
    !data?.failedStart &&
    !teleporting &&
    !movingToLocal;

  const fixPrompt =
    cloudError || data?.failedStart
      ? cloudThreadFixPrompt(threadId, providerId, cloudError)
      : null;
  const statusKey = `${threadId}|${data?.failedStart ? "failed" : ""}|${cloudError ?? ""}`;
  const errorLink = cloudError ? splitUpgradeLink(plainError(cloudError)) : null;
  const waitingLink = waiting ? splitUpgradeLink(waiting) : null;

  if (!cloudError && !showRestoreCard && !showReconnecting && !data?.failedStart) {
    return null;
  }

  return (
    <>
      {showRestoreCard && (
        <CloudRestoreNotice
          key={threadId}
          restore={restore}
          awake={awake}
          waking={waking}
          agentStarting={pendingDelivery || Boolean(data?.agentWaking)}
          waitingForSend={waitingForSend}
        />
      )}
      {showReconnecting && (
        <CloudReconnectPill
          offline={offline}
          waitingText={waitingLink?.text ?? data?.reconnectReason ?? null}
          showRetry={!waiting}
          hasUpgradeLink={Boolean(waitingLink?.hasLink)}
          showContinueFromCopy={Boolean(waiting && data?.fromCopy)}
          threadId={threadId}
          isFetching={cloudState.isFetching}
          onRetry={() => {
            void requestCloudThreadWake(threadId, "retry").finally(
              () => void cloudState.refetch(),
            );
          }}
        />
      )}
      {fixPrompt && dismissedKey !== statusKey && (
        <div
          role="alert"
          aria-label="Cloud thread status"
          className="flex min-w-0 max-w-full items-center gap-2 justify-self-center rounded-full border border-border bg-background py-1 pl-3 pr-1.5 text-xs text-muted-foreground"
        >
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full bg-destructive"
          />
          <span
            className="truncate text-foreground"
            title={errorLink?.text ?? undefined}
          >
            {errorLink ? errorLink.text : "Cloud thread didn't start"}
          </span>
          {errorLink?.hasLink && (
            <button
              type="button"
              className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:text-primary"
              onClick={() => openUpgrade("limit_link")}
            >
              Upgrade
            </button>
          )}
          {data?.failedStart && (
            <button
              type="button"
              className="shrink-0 text-foreground underline underline-offset-2 disabled:opacity-50"
              disabled={retryCloudStart.isPending}
              onClick={() => retryCloudStart.mutate()}
            >
              Retry
            </button>
          )}
          {cloudState.isError && !fetchFailed && (
            <button
              type="button"
              className="shrink-0 text-foreground underline underline-offset-2 disabled:opacity-50"
              disabled={cloudState.isFetching}
              onClick={() => void cloudState.refetch()}
            >
              Reconnect
            </button>
          )}
          <span aria-hidden className="h-3.5 w-px shrink-0 bg-border" />
          <FixPrompt iconOnly prompt={fixPrompt} />
          <button
            type="button"
            aria-label="Dismiss"
            className="flex size-5 shrink-0 cursor-pointer items-center justify-center text-muted-foreground hover:text-foreground"
            onClick={() => setDismissedKey(statusKey)}
          >
            <Icon name="X" className="size-3" aria-hidden />
          </button>
        </div>
      )}
    </>
  );
}

function CloudReconnectPill({
  offline,
  waitingText,
  showRetry,
  hasUpgradeLink,
  showContinueFromCopy,
  threadId,
  isFetching,
  onRetry,
}: {
  offline: boolean;
  waitingText: string | null;
  showRetry: boolean;
  hasUpgradeLink: boolean;
  showContinueFromCopy: boolean;
  threadId: string;
  isFetching: boolean;
  onRetry: () => void;
}) {
  const [pulseKey, setPulseKey] = useState(0);
  const [pulsing, setPulsing] = useState(false);
  const [spinHold, setSpinHold] = useState(false);
  const timers = useRef<{ pulse: number | null; spin: number | null }>({
    pulse: null,
    spin: null,
  });

  const clearTimers = () => {
    if (timers.current.pulse !== null) window.clearTimeout(timers.current.pulse);
    if (timers.current.spin !== null) window.clearTimeout(timers.current.spin);
    timers.current = { pulse: null, spin: null };
  };
  useEffect(() => clearTimers, []);

  const triggerRetry = () => {
    if (isFetching) return;
    clearTimers();
    setPulseKey((k) => k + 1);
    setPulsing(true);
    setSpinHold(true);
    timers.current.spin = window.setTimeout(() => {
      timers.current.spin = null;
      setSpinHold(false);
    }, RETRY_SPIN_MIN_MS);
    timers.current.pulse = window.setTimeout(() => {
      timers.current.pulse = null;
      setPulsing(false);
    }, RETRY_PULSE_MS);
    onRetry();
  };

  const retrying = isFetching || spinHold;

  return (
    <div className="relative isolate flex min-w-0 max-w-full items-center justify-self-center overflow-hidden rounded-full border border-border bg-background text-xs text-muted-foreground">
      {pulsing && (
        <span
          key={`wave-${pulseKey}`}
          aria-hidden
          className="cloud-retry-wave pointer-events-none absolute inset-0 z-0"
        />
      )}
      <div
        className={`relative z-10 flex min-w-0 items-center gap-2 py-1 pl-3 ${showRetry ? "pr-2.5" : "pr-3"}`}
      >
        <span className="relative flex size-1.5 shrink-0 items-center justify-center">
          {pulsing && (
            <span
              key={`ping-${pulseKey}`}
              aria-hidden
              className="cloud-retry-dot-ping pointer-events-none absolute inset-0 rounded-full bg-warning"
            />
          )}
          <span
            key={pulsing ? `dot-${pulseKey}` : "dot-rest"}
            aria-hidden
            className={`size-1.5 rounded-full bg-warning${pulsing ? " cloud-retry-dot-flash" : ""}`}
          />
        </span>
        <span role="status" className="flex min-w-0 items-center gap-2">
          {offline && (
            <>
              <span className="text-foreground">Offline</span>
              <span aria-hidden>·</span>
            </>
          )}
          <span className="truncate" title={waitingText ?? undefined}>
            {waitingText ?? "Reconnecting…"}
          </span>
        </span>
        {hasUpgradeLink && (
          <>
            <span aria-hidden>·</span>
            <button
              type="button"
              className="shrink-0 cursor-pointer font-medium text-foreground underline underline-offset-2 hover:text-primary"
              onClick={() => openUpgrade("limit_link")}
            >
              Upgrade
            </button>
          </>
        )}
        {showContinueFromCopy && (
          <>
            <span aria-hidden>·</span>
            <ContinueFromCopyButton threadId={threadId} />
          </>
        )}
      </div>
      {showRetry && (
        <button
          type="button"
          data-retrying={retrying ? "true" : "false"}
          aria-busy={retrying}
          aria-disabled={isFetching}
          onClick={triggerRetry}
          className="cloud-retry-cap relative z-10 inline-flex shrink-0 cursor-pointer items-center gap-1.5 self-stretch overflow-hidden rounded-r-full border-l border-border py-1 pl-2.5 pr-3 text-xs font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span
            aria-hidden
            className="cloud-retry-sheen pointer-events-none absolute inset-y-0 left-0 w-10 opacity-0"
          />
          <span className="cloud-retry-cap-inner relative z-10 inline-flex items-center gap-1.5">
            <Icon
              name="RotateCcw"
              aria-hidden
              className="cloud-retry-icon size-3 shrink-0"
            />
            <span>Retry</span>
          </span>
        </button>
      )}
    </div>
  );
}
