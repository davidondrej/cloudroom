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
import { durationToCompactString } from "@cloudroom/thread-view";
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

export function TimelineReasoningDetail({ text }: { text: string }) {
  return (
    <div className="ms-1.5 max-h-80 overflow-auto whitespace-pre-wrap break-words border-l border-border-seam pl-3 text-sm leading-relaxed text-muted-foreground">
      {text}
    </div>
  );
}

const ReasoningOverridesCtx = createContext<Map<string, boolean> | null>(null);

export function TimelineReasoningExpansionProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [map] = useState(() => new Map<string, boolean>());
  return (
    <ReasoningOverridesCtx.Provider value={map}>
      {children}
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
