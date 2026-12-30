import { useMemo, useState, type ReactNode } from "react";
import {
  assertNever,
  buildPendingInteractionApprovalResolution,
  describePendingInteractionToolUse,
  formatPendingInteractionSubjectDetailLines,
  type PendingInteractionToolUseAsk,
} from "@cloudroom/core-ui";
import {
  isPluginPendingInteraction,
  type ApprovalPendingInteractionPayload,
  type PendingInteraction,
  type PendingInteractionApprovalDecision,
  type PendingInteractionApprovalSubject,
} from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { extractShellCommandFromString, parseTrustedShellWrapper } from "@cloudroom/thread-view";
import { PluginCompactIconMask } from "@/components/plugin/PluginIcon";
import { PluginPendingInteractionComposer } from "@/components/plugin/PluginPendingInteractionComposer";
import { presentationIconName, presentationTintStyle } from "@/components/thread/timeline/presentation-display";
import { getDetailScrollMaxHeightClass } from "@/components/ui/detail-scroll-size.js";
import { MarkdownPreview } from "@/components/ui/markdown-preview.js";
import { useResolveThreadPendingInteraction } from "@/hooks/mutations/thread-interaction-mutations";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { usePluginIconUrl } from "@/lib/plugins/branding";
import { UserQuestionAnswerForm } from "../user-questions/question-card";
import {
  classifyInteractionRequest,
  PendingInteractionShell,
  type InteractionRequestView,
  type PendingInteractionSourceThread,
} from "./interaction-card";

const PREVIEW_LINES = 4;

const DECISION_STYLE: Record<
  PendingInteractionApprovalDecision,
  { order: number; variant: "default" | "outline" | "ghost"; label: string }
> = {
  deny: { order: 0, variant: "ghost", label: "Deny" },
  allow_for_session: { order: 1, variant: "outline", label: "Allow for session" },
  allow_once: { order: 2, variant: "default", label: "Allow once" },
};

// Characters that draw nothing or reorder text could hide or rearrange part of
// the command, so the preview spells out each run of them, with its length,
// and the rest of the command stays in view. U+200D and U+FE0F stay only
// inside an emoji, so they can't hide next to a path or a blank.
const INVISIBLE_RUN_RE =
  /(?:(?![\t\n ])(?!(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D(?=\p{Extended_Pictographic}))(?!(?<=\p{Extended_Pictographic})\uFE0F)[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800])+/gu;

function formatHiddenChars(text: string): string {
  return text.replace(INVISIBLE_RUN_RE, (run) => {
    const chars = [...run];
    const unique = [...new Set(chars)];
    const hex = unique
      .slice(0, 4)
      .map((c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`)
      .join("");
    return chars.length === 1 ? hex : `${hex}${unique.length > 4 ? "…" : ""}×${chars.length}`;
  });
}

function DetailLines({ lines, className }: { lines: readonly string[]; className: string }) {
  return (
    <ul className={cn("min-w-0 max-w-full text-xs text-muted-foreground [overflow-wrap:anywhere]", className)}>
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

function ShellCommandCard({ command, details }: { command: string; details: readonly string[] }) {
  const [expanded, setExpanded] = useState(false);
  const rows = command.split("\n");
  const hidden = Math.max(0, rows.length - PREVIEW_LINES);
  const shown = expanded || hidden === 0 ? command : rows.slice(0, PREVIEW_LINES).join("\n");

  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-lg border border-border bg-card" data-testid="command-preview">
      <pre
        className={cn(
          getDetailScrollMaxHeightClass("base"),
          "max-w-full overflow-auto whitespace-pre-wrap px-3 py-2 font-mono text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]",
        )}
      >
        $ {shown}
      </pre>
      {hidden > 0 ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="block w-full border-t border-border px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          {expanded ? "Show less" : hidden === 1 ? "Show 1 more line" : `Show ${hidden} more lines`}
        </button>
      ) : null}
      {details.length > 0 ? <DetailLines lines={details} className="border-t border-border px-3 py-2" /> : null}
    </div>
  );
}

function ToolAskCard({ ask }: { ask: PendingInteractionToolUseAsk }) {
  const customIcon = usePluginIconUrl(ask.icon.glyph);
  const tint = presentationTintStyle(ask);
  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-lg border border-border bg-card px-3 py-2" data-testid="tool-use-ask">
      <div className="flex min-w-0 items-center gap-2 text-xs text-foreground">
        {customIcon !== undefined ? (
          <PluginCompactIconMask url={customIcon} className="size-3.5" style={tint} />
        ) : (
          <Icon name={presentationIconName(ask) ?? "Terminal"} fallback="Terminal" className="size-3.5 shrink-0" style={tint} />
        )}
        <span className="min-w-0 truncate font-mono">{ask.headline ?? ask.tool}</span>
      </div>
      {ask.headline !== null ? <p className="mt-1 text-xs text-muted-foreground">Tool: {ask.tool}</p> : null}
      {ask.detail !== null ? <MarkdownPreview content={ask.detail} className="mt-1 text-xs text-muted-foreground" imagePolicy="alt-text" /> : null}
    </div>
  );
}

type NonPlanSubject = Extract<InteractionRequestView, { family: "approval" }>["subject"];

function buildApprovalView(
  interaction: PendingInteraction,
  payload: ApprovalPendingInteractionPayload,
  subject: NonPlanSubject,
): { title: string; body: ReactNode } {
  switch (subject.kind) {
    case "command": {
      const raw = subject.command;
      const extracted = extractShellCommandFromString(raw) ?? null;
      // The preview drops a system shell's wrapper, so a line names that shell.
      const wrapper = parseTrustedShellWrapper(raw);
      const details = [
        ...(wrapper ? [`Shell: ${wrapper.shell}`] : []),
        ...formatPendingInteractionSubjectDetailLines(interaction)
          .filter((l) => !l.startsWith("Command: ") && l !== `Action: ${raw}` && l !== `Action: ${extracted}`)
          .map((l) => (l.startsWith("Cwd: ") ? l.slice(5) : l)),
      ];
      return {
        title: payload.reason ?? "Do you want to run this command?",
        body: extracted ? <ShellCommandCard command={formatHiddenChars(extracted)} details={details} /> : null,
      };
    }
    case "file_change":
    case "permission_grant": {
      const details = formatPendingInteractionSubjectDetailLines(interaction);
      return {
        title: payload.reason ?? (subject.kind === "file_change" ? "Do you want to make these changes?" : "Do you want to grant this permission?"),
        body: details.length > 0 ? <DetailLines lines={details} className="rounded-lg border border-border bg-card px-3 py-2" /> : null,
      };
    }
    case "tool_use": {
      const ask = describePendingInteractionToolUse({ ...payload, subject });
      return { title: ask.title, body: <ToolAskCard ask={ask} /> };
    }
    default:
      return assertNever(subject);
  }
}

function ApprovalShellCard({
  interaction,
  decisions,
  subjectKind,
  label,
  title,
  body,
  fallbackError,
  testId,
  sourceThread,
  threadId,
}: {
  interaction: PendingInteraction;
  decisions: readonly PendingInteractionApprovalDecision[];
  subjectKind: PendingInteractionApprovalSubject["kind"];
  label: string;
  title: string;
  body: ReactNode;
  fallbackError: string;
  testId: string;
  sourceThread?: PendingInteractionSourceThread;
  threadId: string;
}) {
  const resolve = useResolveThreadPendingInteraction();
  const resolving = interaction.status === "resolving";
  const loadingDecision =
    resolving && interaction.resolution && !("kind" in interaction.resolution)
      ? interaction.resolution.decision
      : null;
  const errorMessage = resolve.error
    ? getMutationErrorMessage({ error: resolve.error, fallbackMessage: fallbackError, lifecycleOperation: "resolve_interaction" })
    : null;
  const sorted = [...decisions].sort((a, b) => DECISION_STYLE[a].order - DECISION_STYLE[b].order);

  return (
    <PendingInteractionShell
      label={label}
      title={title}
      initiallyExpanded={false}
      errorMessage={errorMessage}
      sourceThread={sourceThread}
      testId={testId}
      footer={sorted.map((decision, idx) => (
        <Button
          key={decision}
          type="button"
          size="sm"
          variant={DECISION_STYLE[decision].variant}
          disabled={resolve.isPending || resolving}
          onClick={() => {
            const resolution = buildPendingInteractionApprovalResolution(interaction, decision);
            void resolve.mutateAsync({ threadId, interactionId: interaction.id, resolution }).catch(() => {});
          }}
          className={idx === 0 && decision === "deny" ? "mr-auto" : undefined}
        >
          {loadingDecision === decision ? <Icon name="Spinner" className="size-3 animate-spin" /> : null}
          {subjectKind === "plan" ? (decision === "deny" ? "Keep planning" : "Approve plan") : DECISION_STYLE[decision].label}
        </Button>
      ))}
    >
      {() => body}
    </PendingInteractionShell>
  );
}

interface BannerProps {
  interaction: PendingInteraction;
  sourceThread?: PendingInteractionSourceThread;
  threadId: string;
}

function InteractionBannerBody({ interaction, sourceThread, threadId }: BannerProps) {
  const view = classifyInteractionRequest(interaction);
  const approvalView = useMemo(
    () => (view.family === "approval" ? buildApprovalView(interaction, view.payload, view.subject) : null),
    [interaction, view],
  );

  if (view.family === "approval" && approvalView) {
    return (
      <ApprovalShellCard
        interaction={interaction}
        decisions={view.payload.availableDecisions}
        subjectKind={view.subject.kind}
        label="Approval needed"
        title={approvalView.title}
        body={approvalView.body}
        fallbackError="Failed to resolve pending interaction"
        testId="approval-banner"
        sourceThread={sourceThread}
        threadId={threadId}
      />
    );
  }
  if (view.family === "request" && view.kind === "user_question") {
    return (
      <PendingInteractionShell
        label={view.questions.length === 1 ? "Question" : `${view.questions.length} questions`}
        initiallyExpanded
        headless
        sourceThread={sourceThread}
        testId="user-question-banner"
      >
        {() => (
          <UserQuestionAnswerForm
            interactionId={interaction.id}
            isResolving={interaction.status === "resolving"}
            questions={view.questions}
            threadId={threadId}
          />
        )}
      </PendingInteractionShell>
    );
  }
  if (view.family === "request" && view.kind === "plan_review") {
    const { plan, planFilePath } = view.review;
    return (
      <ApprovalShellCard
        interaction={interaction}
        decisions={view.approval.availableDecisions}
        subjectKind="plan"
        label="Plan review"
        title={view.approval.reason ?? "Ready to code?"}
        fallbackError="Failed to resolve plan review"
        testId="plan-review-banner"
        sourceThread={sourceThread}
        threadId={threadId}
        body={
          <div className="overflow-hidden rounded-lg border border-border bg-card" data-testid="plan-review-request">
            <div className={cn(getDetailScrollMaxHeightClass("base"), "overflow-auto px-3 py-2")}>
              <MarkdownPreview content={plan} className="text-xs" />
            </div>
            {planFilePath ? (
              <p className="truncate border-t border-border px-3 py-2 font-mono text-xs text-muted-foreground">{planFilePath}</p>
            ) : null}
          </div>
        }
      />
    );
  }
  const pluginReq = view as Extract<InteractionRequestView, { pluginId: string }>;
  return (
    <div data-testid="plugin-request-banner" data-request-kind={pluginReq.kind}>
      <PluginPendingInteractionComposer
        sourceThread={sourceThread}
        interaction={interaction}
        request={{ pluginId: pluginReq.pluginId, rendererId: pluginReq.name, title: pluginReq.title, data: pluginReq.data }}
        dismissal={isPluginPendingInteraction(interaction) ? "cancel" : "stop-turn"}
      />
    </div>
  );
}

export function ThreadPendingInteractionBanner(props: BannerProps) {
  return <InteractionBannerBody key={props.interaction.id} {...props} />;
}
