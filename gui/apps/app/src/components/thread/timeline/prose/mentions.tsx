import type { KeyboardEvent, MouseEvent } from "react";
import { Link } from "react-router";
import {
  getProjectComposeRoutePath,
  getThreadRoutePath,
} from "@cloudroom/client-core";
import type { PromptMentionResource, PromptTextMention } from "@cloudroom/domain";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { promptMentionClipboardDataAttributes } from "@/components/promptbox/mentions/prompt-mention-clipboard";
import {
  isExperimentLabel,
  isHarnessCommand,
  isSkillMention,
  PROMPT_EXPERIMENT_CLASS,
  PROMPT_HARNESS_COMMAND_CLASS,
  PROMPT_MENTION_PILL_CLASS,
  PROMPT_SKILL_MENTION_CLASS,
  promptMentionTooltipLabel,
} from "@/components/promptbox/mentions/prompt-mention-display";
import { PromptMentionIcon } from "@/components/promptbox/mentions/PromptMentionIcon";
import { RouteAnchor } from "@/components/ui/app-route-anchor.js";

export function shiftMentionsToTextRange({
  mentions,
  rangeStart,
  rangeEnd,
}: {
  mentions: readonly PromptTextMention[];
  rangeStart: number;
  rangeEnd: number;
}): PromptTextMention[] {
  const shifted: PromptTextMention[] = [];
  for (const m of mentions) {
    if (m.start >= rangeStart && m.end <= rangeEnd) {
      shifted.push({
        ...m,
        start: m.start - rangeStart,
        end: m.end - rangeStart,
      });
    }
  }
  return shifted;
}

export function clipMentionTextToVisibleRange({
  mentions,
  rangeStart,
  text,
}: {
  mentions: readonly PromptTextMention[];
  rangeStart: number;
  text: string;
}): { text: string; mentions: PromptTextMention[] } {
  let visibleEnd = rangeStart + text.length;
  for (const m of mentions) {
    if (m.start >= rangeStart && m.start < visibleEnd && m.end > visibleEnd) {
      visibleEnd = m.start;
    }
  }
  return {
    text: text.slice(0, visibleEnd - rangeStart),
    mentions: shiftMentionsToTextRange({
      mentions,
      rangeStart,
      rangeEnd: visibleEnd,
    }),
  };
}

export function resolveThreadMentionResource(
  mentions: readonly PromptTextMention[],
  threadId: string,
): PromptMentionResource {
  const found = mentions.find(
    (m) => m.resource.kind === "thread" && m.resource.threadId === threadId,
  );
  return found ? found.resource : { kind: "thread", threadId, label: threadId };
}

function pillClasses(
  clickable: boolean,
  resource: PromptMentionResource,
): string {
  if (isSkillMention(resource)) {
    return cn(
      PROMPT_SKILL_MENTION_CLASS,
      clickable ? "cursor-pointer hover:underline" : "cursor-default",
    );
  }
  return cn(
    PROMPT_MENTION_PILL_CLASS,
    "bg-surface-raised/50 font-normal no-underline hover:no-underline",
    clickable ? "cursor-pointer hover:bg-state-hover" : "cursor-default",
    isExperimentLabel(resource) && PROMPT_EXPERIMENT_CLASS,
  );
}

export function PromptMentionPill({
  interactive = true,
  resource,
  resolveMentionLink,
  serializedText,
  linkHref,
  onActivate,
}: {
  interactive?: boolean;
  resource: PromptMentionResource;
  resolveMentionLink?: PromptMentionLinkResolver;
  serializedText: string;
  linkHref?: string;
  onActivate?: () => void;
}) {
  const tooltip = promptMentionTooltipLabel(resource);
  const clipAttrs = promptMentionClipboardDataAttributes({
    resource,
    serializedText,
  });

  if (isHarnessCommand(resource)) {
    return (
      <span
        className={PROMPT_HARNESS_COMMAND_CLASS}
        {...clipAttrs}
        title={tooltip}
      >
        /{resource.label}
      </span>
    );
  }

  const skill = isSkillMention(resource);
  const content = skill ? (
    `/${resource.label}`
  ) : (
    <>
      <PromptMentionIcon
        resource={resource}
        className={cn(
          "size-3.5 shrink-0 self-center",
          !isExperimentLabel(resource) && "text-muted-foreground",
        )}
      />
      <span className="truncate">{resource.label}</span>
    </>
  );

  if (!interactive) {
    return (
      <span className={pillClasses(false, resource)} {...clipAttrs} title={tooltip}>
        {content}
      </span>
    );
  }

  if (onActivate) {
    return (
      <span
        role="link"
        tabIndex={0}
        className={pillClasses(true, resource)}
        {...clipAttrs}
        title={tooltip}
        onClick={(e: MouseEvent<HTMLSpanElement>) => {
          e.stopPropagation();
          onActivate();
        }}
        onKeyDown={(e: KeyboardEvent<HTMLSpanElement>) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            onActivate();
          }
        }}
      >
        {content}
      </span>
    );
  }

  if (resource.kind === "thread" && linkHref) {
    return (
      <RouteAnchor
        className={pillClasses(true, resource)}
        {...clipAttrs}
        href={linkHref}
        title={tooltip}
      >
        {content}
      </RouteAnchor>
    );
  }

  if (resource.kind === "thread" && resource.projectId) {
    return (
      <Link
        className={pillClasses(true, resource)}
        {...clipAttrs}
        to={getThreadRoutePath({
          projectId: resource.projectId,
          threadId: resource.threadId,
        })}
        title={tooltip}
      >
        {content}
      </Link>
    );
  }

  if (resource.kind === "project") {
    return (
      <Link
        className={pillClasses(true, resource)}
        {...clipAttrs}
        to={getProjectComposeRoutePath(resource.projectId)}
        title={tooltip}
      >
        {content}
      </Link>
    );
  }

  if (resource.kind === "path") {
    const openPath = resolveMentionLink?.(resource) ?? null;
    if (openPath) {
      return (
        <button
          type="button"
          className={pillClasses(true, resource)}
          {...clipAttrs}
          onClick={openPath}
          title={tooltip}
        >
          {content}
        </button>
      );
    }
  }

  return (
    <span className={pillClasses(false, resource)} {...clipAttrs} title={tooltip}>
      {content}
    </span>
  );
}
