import { Activity, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { NavLink } from "react-router";
import {
  isExtensionKind,
  parseExtensionKind,
  type ApprovalPendingInteractionPayload,
  type ExtensionKind,
  type JsonValue,
  type PendingInteraction,
  type PendingInteractionApprovalSubject,
  type PendingInteractionUserQuestionQuestion,
} from "@cloudroom/domain";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { ExpandableLine } from "@/components/ui/expandable-line.js";
import { ThreadQuestionFormHost } from "../user-questions/question-card";

export type InteractionRequestView =
  | { family: "approval"; payload: ApprovalPendingInteractionPayload; subject: Exclude<PendingInteractionApprovalSubject, { kind: "plan" }> }
  | { family: "request"; kind: "user_question"; questions: readonly PendingInteractionUserQuestionQuestion[] }
  | { family: "request"; kind: "plan_review"; review: Extract<PendingInteractionApprovalSubject, { kind: "plan" }>; approval: ApprovalPendingInteractionPayload }
  | { family: "request"; kind: ExtensionKind; pluginId: string; name: string; title: string; data: JsonValue };

export function classifyInteractionRequest(interaction: {
  payload: PendingInteraction["payload"];
  origin?: PendingInteraction["origin"];
}): InteractionRequestView {
  const { payload, origin } = interaction;
  if (payload.kind === "user_question") {
    return { family: "request", kind: "user_question", questions: payload.questions };
  }
  if (payload.kind === "approval") {
    return payload.subject.kind === "plan"
      ? { family: "request", kind: "plan_review", review: payload.subject, approval: payload }
      : { family: "approval", payload, subject: payload.subject };
  }
  if (payload.kind === "plugin") {
    if (origin?.kind !== "plugin") throw new Error("a plugin pending interaction carries a plugin origin");
    return {
      family: "request",
      kind: `${origin.pluginId}/${origin.rendererId}`,
      pluginId: origin.pluginId,
      name: origin.rendererId,
      title: payload.title,
      data: payload.data,
    };
  }
  if (isExtensionKind(payload.kind)) {
    const { pluginId, name } = parseExtensionKind(payload.kind);
    return { family: "request", kind: payload.kind, pluginId, name, title: payload.title, data: payload.data };
  }
  throw new Error(`unknown interaction payload kind ${JSON.stringify(payload.kind)}`);
}

export interface PendingInteractionSourceThread {
  href: string;
  title: string;
}

const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export function PendingInteractionShell({
  label,
  title,
  initiallyExpanded,
  headless = false,
  errorMessage,
  footer,
  children,
  sourceThread,
  testId,
}: {
  label: string;
  title?: string;
  initiallyExpanded: boolean;
  /** No header row and no collapse: the content is the whole card. */
  headless?: boolean;
  errorMessage?: string | null;
  footer?: ReactNode;
  children?: (isExpanded: boolean) => ReactNode;
  sourceThread?: PendingInteractionSourceThread;
  testId: string;
}) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const chevronRef = useRef<HTMLButtonElement>(null);
  const bodyId = useId();
  const alertId = useId();

  const toggle = () => setExpanded((v) => !v);
  const onKeyDown = (ev: KeyboardEvent<HTMLElement>) => {
    if (ev.key !== "Escape" || !expanded || headless || ev.defaultPrevented) return;
    ev.preventDefault();
    ev.stopPropagation();
    setExpanded(false);
    chevronRef.current?.focus();
  };

  const sourceLink = sourceThread ? (
    <NavLink
      to={sourceThread.href}
      title={sourceThread.title}
      className="min-w-0 max-w-[40%] shrink-[3] truncate text-xs text-subtle-foreground no-underline hover:underline"
    >
      From {sourceThread.title}
    </NavLink>
  ) : null;

  return (
    <section
      aria-label={label}
      data-testid={testId}
      data-expanded={expanded ? "" : undefined}
      onKeyDown={onKeyDown}
      className="@container mb-2 min-w-0 max-w-full rounded-lg border border-border bg-surface-recessed text-xs text-muted-foreground"
    >
      {!headless && (
        <div className={cn("flex min-h-9 items-center gap-2 pl-3 pr-1.5", expanded ? "border-b border-border-hairline py-1.5" : "py-1")}>
          <button
            type="button"
            aria-controls={bodyId}
            aria-expanded={expanded}
            aria-label={label}
            aria-describedby={errorMessage ? alertId : undefined}
            onClick={toggle}
            className={cn("flex min-h-7 min-w-0 flex-1 items-center rounded-md text-left", FOCUS_RING)}
          >
            <span className="flex min-w-0 flex-1 items-start gap-2">
              <span className="flex h-[1lh] shrink-0 items-center text-sm">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-2 shrink-0 rounded-full ring-[3px]",
                    errorMessage ? "bg-destructive-text ring-surface-destructive" : "bg-attention ring-surface-attention",
                  )}
                />
              </span>
              <span title={label} className={cn("min-w-0 text-sm text-foreground", expanded ? "whitespace-normal font-semibold" : "truncate font-medium")}>
                {label}
              </span>
            </span>
          </button>
          {expanded ? sourceLink : null}
          <button
            ref={chevronRef}
            type="button"
            aria-controls={bodyId}
            aria-expanded={expanded}
            aria-label={expanded ? "Hide details" : "Show details"}
            onClick={toggle}
            className={cn("flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground", FOCUS_RING)}
          >
            <Icon name="ChevronDown" className={cn("size-3.5 transition-transform duration-200", expanded && "rotate-180")} />
          </button>
        </div>
      )}

      <Activity mode={expanded ? "visible" : "hidden"}>
        <ThreadQuestionFormHost>
          <div id={bodyId} hidden={!expanded} className={cn("px-3 pb-3", headless ? "pt-3" : "pt-2.5")}>
            {headless && sourceLink ? <div className="mb-2 flex">{sourceLink}</div> : null}
            {title ? (
              <h3 className="min-w-0 text-sm font-medium text-foreground">
                <ExpandableLine fullText={title} collapsedClassName="line-clamp-2">{title}</ExpandableLine>
              </h3>
            ) : null}
            {children ? <div className={title ? "mt-2" : undefined}>{children(expanded)}</div> : null}
            {footer ? <div className="mt-3 flex flex-wrap items-center gap-2">{footer}</div> : null}
          </div>
        </ThreadQuestionFormHost>
      </Activity>

      {errorMessage ? (
        <div
          id={alertId}
          aria-live="polite"
          className={expanded ? "mx-3 mb-3 rounded-md border border-surface-destructive-border bg-surface-destructive px-2 py-1 text-xs text-destructive-text" : "sr-only"}
        >
          {errorMessage}
        </div>
      ) : null}
    </section>
  );
}
