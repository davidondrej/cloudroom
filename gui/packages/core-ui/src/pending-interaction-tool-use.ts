import type {
  ApprovalPendingInteractionPayload,
  PendingInteractionToolUseApprovalSubject,
  ThreadEventItemPresentationIcon,
  ThreadEventItemPresentationTint,
} from "@cloudroom/domain";

export interface PendingInteractionToolUseAsk {
  title: string;
  tool: string;
  headline: string | null;
  detail: string | null;
  icon: ThreadEventItemPresentationIcon;
  tint: ThreadEventItemPresentationTint | null;
}

export function describePendingInteractionToolUse(
  payload: ApprovalPendingInteractionPayload & {
    subject: PendingInteractionToolUseApprovalSubject;
  },
): PendingInteractionToolUseAsk {
  const { tool, presentation } = payload.subject;
  const detail = [
    presentation.detail,
    payload.sessionGrantLabel && `Session grant: ${payload.sessionGrantLabel}`,
  ]
    .filter((part) => part?.trim())
    .join("\n\n");
  return {
    title: payload.reason ?? presentation.label.pending,
    tool,
    headline: presentation.title?.trim() ? presentation.title : null,
    detail: detail || null,
    icon: presentation.icon,
    tint: presentation.tint ?? null,
  };
}

export function formatPendingInteractionToolUseDetailLines(
  ask: PendingInteractionToolUseAsk,
): string[] {
  const lines = [`Tool: ${ask.tool}`];
  if (ask.headline !== null) lines.push(ask.headline);
  if (ask.detail !== null) lines.push(ask.detail);
  return lines;
}
