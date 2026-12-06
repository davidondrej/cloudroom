import { useContext, type KeyboardEvent, type MouseEvent } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import {
  isHarnessCommand,
  isSkillMention,
  PROMPT_HARNESS_COMMAND_CLASS,
  PROMPT_MENTION_PILL_CLASS,
  PROMPT_SKILL_MENTION_CLASS,
  promptMentionTooltipLabel,
} from "@/components/promptbox/mentions/prompt-mention-display";
import { PromptMentionIcon } from "@/components/promptbox/mentions/PromptMentionIcon";
import { promptMentionClipboardDataAttributes } from "@/components/promptbox/mentions/prompt-mention-clipboard";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { PromptMentionLinkContext } from "./prompt-mention-link";
import { parsePromptEditorMentionAttrs } from "./prompt-editor-serialization";
import { useThreadTitleDisplayText } from "@/components/thread/ThreadTitleMentions";

const EDITOR_MENTION_CLASS =
  "group selection:bg-transparent [&_*]:selection:bg-transparent";

export function PromptMentionPillNodeView({
  node,
  decorations,
}: NodeViewProps) {
  const resolveLink = useContext(PromptMentionLinkContext);
  const attrs = parsePromptEditorMentionAttrs(node.attrs);
  const threadDisplayLabel = useThreadTitleDisplayText(
    attrs?.resource.kind === "thread" ? attrs.resource.label : "",
  );
  const fallbackSerializedText =
    typeof node.attrs.serializedText === "string"
      ? node.attrs.serializedText
      : undefined;
  const isSelected = decorations.some(
    (decoration) => decoration.spec?.mentionSelected === true,
  );
  const selectedClass = isSelected ? "prompt-mention-pill--selected" : null;

  if (!attrs) {
    return (
      <NodeViewWrapper
        as="span"
        className={cn(
          PROMPT_MENTION_PILL_CLASS,
          EDITOR_MENTION_CLASS,
          selectedClass,
        )}
        data-prompt-mention="true"
      >
        {fallbackSerializedText ?? "@mention"}
      </NodeViewWrapper>
    );
  }

  const resource =
    attrs.resource.kind === "thread"
      ? { ...attrs.resource, label: threadDisplayLabel }
      : attrs.resource;
  const isSkill = isSkillMention(resource);
  const isHarness = isHarnessCommand(resource);
  const activate = resolveLink?.(resource) ?? null;
  const title = promptMentionTooltipLabel(resource);
  const activationLabel = activate ? `Open ${title}` : undefined;
  const handleClick = activate
    ? (event: MouseEvent<HTMLElement>) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        ) {
          return;
        }
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        activate();
      }
    : undefined;
  const handleKeyDown = activate
    ? (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== "Enter" && event.key !== " ") {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        activate();
      }
    : undefined;

  return (
    <NodeViewWrapper
      as="span"
      className={cn(
        isHarness
          ? PROMPT_HARNESS_COMMAND_CLASS
          : isSkill
            ? PROMPT_SKILL_MENTION_CLASS
            : PROMPT_MENTION_PILL_CLASS,
        EDITOR_MENTION_CLASS,
        selectedClass,
        activate && "cursor-pointer",
        activate && isSkill && "hover:underline",
      )}
      {...promptMentionClipboardDataAttributes(attrs)}
      role={activate ? "button" : undefined}
      tabIndex={activate ? 0 : undefined}
      aria-label={activationLabel}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
    >
      {isSkill || isHarness ? (
        `/${resource.label}`
      ) : (
        <>
          <PromptMentionIcon
            resource={resource}
            className="-ml-px size-4 shrink-0 self-center"
          />
          <span className={cn("truncate", activate && "group-hover:underline")}>
            {resource.label}
          </span>
        </>
      )}
    </NodeViewWrapper>
  );
}
