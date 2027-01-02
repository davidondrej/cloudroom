import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react";
import { turnRequestLabel } from "@cloudroom/client-core";
import type { TimelineConversationTurnRequest } from "@cloudroom/server-contract";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";
import { durationToCompactString, extractFirstThoughtLine } from "@cloudroom/thread-view";
import { useSecondTick } from "@/hooks/useSecondTick";

export function LiveDurationText({ startedAt }: { startedAt: number }) {
  const elapsed = useSecondTick() - startedAt;
  return elapsed <= 1_000 ? null : <>{durationToCompactString(elapsed)}</>;
}

export function TimelineStatusIndicator({
  label,
  className,
}: {
  label: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("px-2 text-sm text-muted-foreground", className)}>
      {label}
    </div>
  );
}

export function TurnRequestLabel({
  turnRequest,
  icon = "CornerDownRight",
}: {
  turnRequest: TimelineConversationTurnRequest;
  icon?: IconName;
}) {
  const text = turnRequestLabel(turnRequest);
  if (text === null) return null;
  const activeSteer =
    turnRequest.kind === "steer" && turnRequest.status === "pending";
  return (
    <span className="shrink-0 whitespace-nowrap text-xs leading-none text-muted-foreground">
      <Icon name={icon} className="mr-1 inline-block size-3 align-middle" />
      <Shine active={activeSteer}>{text}</Shine>
    </span>
  );
}

export function TimelineReasoningDetail({
  text,
  live = false,
}: {
  text: string;
  /** A few lines that follow the newest text. */
  live?: boolean;
}) {
  return (
    <div
      className={cn(
        "ms-1.5 overflow-auto whitespace-pre-wrap break-words border-l border-border-seam pl-3 text-sm leading-relaxed text-muted-foreground",
        // Reversed, so the browser itself keeps the end in view.
        live ? "flex max-h-36 flex-col-reverse" : "max-h-80",
      )}
    >
      {live ? <div>{text}</div> : text}
    </div>
  );
}

/** Whether this thread shows the agent's thinking live. */
export const LiveThinkingCtx = createContext(false);

/** The start of a folded thought, next to its title. */
export function TimelineReasoningPreview({ text }: { text: string }) {
  const line = extractFirstThoughtLine(text);
  return line ? <span className="min-w-0 truncate text-subtle-foreground">{line}</span> : null;
}

const ReasoningOverridesCtx = createContext<Map<string, boolean> | null>(null);
// Kept outside React, so a thought you closed stays closed after you switch threads.
const overridesByThread = new Map<string, Map<string, boolean>>();

export function TimelineReasoningExpansionProvider({
  children,
  liveThreadId,
}: {
  children: ReactNode;
  /** Set when this thread shows thinking live. */
  liveThreadId?: string;
}) {
  const [map] = useState(() => {
    const kept = (liveThreadId && overridesByThread.get(liveThreadId)) || new Map<string, boolean>();
    if (liveThreadId) overridesByThread.set(liveThreadId, kept);
    return kept;
  });
  return (
    <ReasoningOverridesCtx.Provider value={map}>
      <LiveThinkingCtx.Provider value={liveThreadId !== undefined}>{children}</LiveThinkingCtx.Provider>
    </ReasoningOverridesCtx.Provider>
  );
}

export function useTimelineReasoningExpansion(key: string | undefined) {
  const store = useContext(ReasoningOverridesCtx);
  const [state, setState] = useState<boolean | null>(() =>
    key === undefined ? null : (store?.get(key) ?? null),
  );
  const update = useCallback(
    (next: boolean) => {
      if (key !== undefined) store?.set(key, next);
      setState(next);
    },
    [key, store],
  );
  return [state, update] as const;
}
