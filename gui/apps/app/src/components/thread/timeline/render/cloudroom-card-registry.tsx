import { useContext, type ReactNode } from "react";
import { isBackgroundCommandTaskType } from "@cloudroom/domain";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { AgentSwitchRow, agentSwitchOf, WaitingAgentSwitchRowIdContext } from "../AgentSwitchRow.js";
import { AuthFailureRow, isAuthFailureRow, LatestAuthFailureRowIdContext } from "../AuthFailureRow.js";
import { BackgroundCommandBubble } from "../BackgroundCommandBubble.js";
import {
  CloudLoginRow, cloudLoginRowProvider, failedStart, HermesLoginRow, hermesLoginRow,
  LatestCloudLoginRowIdContext, NewerStartContext, ThreadRunningContext,
} from "../CloudLoginRow.js";
import { CreditRefundNotice } from "../CreditRefundNotice.js";
import { ErrorRecoveryRow, LatestErrorRecoveryRowIdContext, matchErrorRecovery } from "../ErrorRecoveryRow.js";
import { GoogleVerifyRow, isGoogleVerifyRow } from "../GoogleVerifyRow.js";
import { isLocalModelLoadErrorRow, LatestLocalModelErrorRowIdContext, LocalModelErrorRow } from "../LocalModelErrorRow.js";
import { isOfflineRow, OfflineRow } from "../OfflineRow.js";
import { OutageRow } from "../OutageRow.js";
import { LatestPlanLimitRowIdContext } from "../plan-limit-agents.js";
import { FirstFailureRow, NeverStopReturnRow, PlanLimitAccountSwitchedRow, PlanLimitPastRow, PlanLimitRow, PlanLimitSwitchedRow } from "../PlanLimitRow.js";
import { ProviderCliProblemRow, providerCliProblem } from "../ProviderCliProblemRow.js";
import { timelineRowHorizontalPaddingClassName, type TimelineRowHorizontalPadding } from "../work/row-chrome.js";
import type { TimelineRowsListSpacing } from "./projection.js";

export interface CloudroomCardMatchContext {
  row: ThreadTimelineViewRow;
  spacing: TimelineRowsListSpacing;
  padClass: string;
  runningAgain: boolean;
  latestPlanLimitRowId: string | null;
  latestLocalModelErrorRowId: string | null;
  latestCloudLoginRowId: string | null;
  latestAuthFailureRowId: string | null;
  latestErrorRecoveryRowId: string | null;
  waitingAgentSwitchRowId: string | null;
}

const hit = (node: ReactNode) => ({ matched: true as const, node });

export function useCloudroomCardContext(
  row: ThreadTimelineViewRow,
  spacing: TimelineRowsListSpacing,
  horizontalPadding: TimelineRowHorizontalPadding,
): CloudroomCardMatchContext {
  const latestPlanLimitRowId = useContext(LatestPlanLimitRowIdContext);
  const latestLocalModelErrorRowId = useContext(LatestLocalModelErrorRowIdContext);
  const latestCloudLoginRowId = useContext(LatestCloudLoginRowIdContext);
  const latestAuthFailureRowId = useContext(LatestAuthFailureRowIdContext);
  const latestErrorRecoveryRowId = useContext(LatestErrorRecoveryRowIdContext);
  const waitingAgentSwitchRowId = useContext(WaitingAgentSwitchRowIdContext);
  const threadRunning = useContext(ThreadRunningContext);
  const newerStart = useContext(NewerStartContext);

  return {
    row,
    spacing,
    padClass: timelineRowHorizontalPaddingClassName(horizontalPadding),
    runningAgain: threadRunning || newerStart,
    latestPlanLimitRowId,
    latestLocalModelErrorRowId,
    latestCloudLoginRowId,
    latestAuthFailureRowId,
    latestErrorRecoveryRowId,
    waitingAgentSwitchRowId,
  };
}

/** Ordered registry of pure-Cloudroom status/recovery/limit cards rendered before standard rows. */
export function matchPreConversationCloudroomCard(
  ctx: CloudroomCardMatchContext,
): { matched: true; node: ReactNode } | null {
  const { row, spacing, padClass } = ctx;
  // An older failed start stays out of sight while the thread runs or starts again; it comes back as history after.
  if (ctx.runningAgain && failedStart(row)) return hit(null);

  const agentSwitch = agentSwitchOf(row);
  if (agentSwitch) {
    return hit(<AgentSwitchRow threadId={row.threadId} agentSwitch={agentSwitch} waiting={row.id === ctx.waitingAgentSwitchRowId} className={padClass} />);
  }
  if (row.kind === "system" && row.systemKind === "operation" && row.operationKind !== "parent-change") {
    if (row.neverStopReturn) return hit(<NeverStopReturnRow toProvider={row.neverStopReturn.toProvider} className={padClass} />);
    if (row.firstFailure) return hit(<FirstFailureRow failure={row.firstFailure} detail={row.detail} className={padClass} />);
    if (row.creditRefund) return hit(<CreditRefundNotice refund={row.creditRefund} createdAt={row.createdAt} className={padClass} />);
  }
  if (isOfflineRow(row)) return hit(<OfflineRow row={row} className={padClass} />);

  const err = row.kind === "system" && row.systemKind === "error" ? row : null;
  const creditsTitle = err?.usageCreditsRequired ? err.title : undefined;
  if (err?.planLimitAccountSwitch) {
    return hit(<PlanLimitAccountSwitchedRow creditsTitle={creditsTitle} switched={err.planLimitAccountSwitch} detail={err.detail ?? err.title} className={padClass} />);
  }
  if (spacing === "top-level" && row.kind === "work" && row.workKind === "workflow" && isBackgroundCommandTaskType(row.taskType)) {
    return hit(<BackgroundCommandBubble row={row} />);
  }
  if (err?.outage) return hit(<OutageRow threadId={row.threadId} title={err.title} detail={err.detail} className={padClass} />);

  const localModelRow = err ?? (failedStart(row) && row.kind === "system" ? row : null);
  if (localModelRow && isLocalModelLoadErrorRow(localModelRow)) {
    return hit(<LocalModelErrorRow threadId={row.threadId} title={localModelRow.title} detail={localModelRow.detail} errorProvider={err?.errorProvider} latest={row.id === ctx.latestLocalModelErrorRowId} className={padClass} />);
  }

  const cloudProvider = cloudLoginRowProvider(row);
  if (cloudProvider) return hit(<CloudLoginRow row={row} provider={cloudProvider} latest={row.id === ctx.latestCloudLoginRowId} className={padClass} />);

  if (row.id === ctx.latestPlanLimitRowId) {
    return hit(<PlanLimitRow creditsTitle={creditsTitle} rowId={row.id} rowAt={row.createdAt} threadId={row.threadId} limitProvider={err?.planLimitProvider} switched={err?.planLimitSwitch} refusal={err?.refusal} refusalModel={err?.refusalModel} title={err?.title} detail={err?.detail ?? (err?.refusal ? null : err?.title)} className={padClass} />);
  }
  if (err?.planLimitSwitch) {
    return hit(<PlanLimitSwitchedRow creditsTitle={creditsTitle} switched={err.planLimitSwitch} refusal={err.refusal} refusalModel={err.refusalModel} detail={err.detail ?? err.title} className={padClass} />);
  }
  if (err?.planLimit || err?.refusal || err?.usageCreditsRequired) {
    return hit(<PlanLimitPastRow creditsTitle={creditsTitle} provider={err.planLimitProvider} rowAt={row.createdAt} refusal={err.refusal} refusalModel={err.refusalModel} title={err.title} detail={err.detail ?? (err.refusal ? null : err.title)} className={padClass} />);
  }
  if (isGoogleVerifyRow(row)) return hit(<GoogleVerifyRow row={row} latest={row.id === ctx.latestAuthFailureRowId} className={padClass} />);

  const hermes = hermesLoginRow(row);
  if (hermes) return hit(<HermesLoginRow row={row} reason={hermes} latest={row.id === ctx.latestAuthFailureRowId} className={padClass} />);
  if (isAuthFailureRow(row)) return hit(<AuthFailureRow row={row} latest={row.id === ctx.latestAuthFailureRowId} className={padClass} />);

  const recovery = matchErrorRecovery(row);
  if (recovery) return hit(<ErrorRecoveryRow row={row} match={recovery} latest={row.id === ctx.latestErrorRecoveryRowId} className={padClass} />);

  return null;
}

export function matchPostStandardCloudroomCard(row: ThreadTimelineViewRow, padClass: string): ReactNode | null {
  const detail = row.kind === "system" && row.systemKind === "error" ? (row.detail ?? row.title) : null;
  const problem = providerCliProblem(detail);
  return problem ? <ProviderCliProblemRow threadId={row.threadId} problem={problem} detail={detail} className={padClass} /> : null;
}
