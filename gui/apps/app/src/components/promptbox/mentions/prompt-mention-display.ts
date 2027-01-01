import type { PromptMentionResource } from "@cloudroom/domain";
import { isCloudroomCommand } from "@cloudroom/server-contract";
import type { IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";

type PromptCommandLike = Pick<
  Extract<PromptMentionResource, { kind: "command" }>,
  "name" | "source"
>;

export const PROMPT_MENTION_PILL_CLASS = cn(
  "prompt-mention-pill inline-flex max-w-full items-baseline gap-1 rounded-[5px] border py-0.5 pl-[5px] pr-[7px] text-xs leading-4",
  "align-baseline",
);

// Skills render as plain lime `/name` text, not a pill, so they read apart
// from agent, file, and project mentions.
export const PROMPT_SKILL_MENTION_CLASS =
  "prompt-skill-mention rounded-sm font-medium align-baseline";

export const PROMPT_HARNESS_COMMAND_CLASS =
  "prompt-harness-command rounded-sm font-medium align-baseline";

// `/experiment`: a solid blue label with a flask (David, 2026-12-30).
export const PROMPT_EXPERIMENT_CLASS =
  "prompt-experiment font-semibold capitalize";

/** Cloudroom's `/experiment`, not the user's own command of that name. */
export function isExperimentLabel(resource: PromptMentionResource): boolean {
  return (
    resource.kind === "command" &&
    resource.name === "experiment" &&
    isCloudroomCommand(resource)
  );
}

/** A harness's own command (`/swarm`): teal text, apart from lime skills. */
export function isHarnessCommand(resource: PromptMentionResource): boolean {
  return (
    resource.kind === "command" &&
    Boolean(resource.harness) &&
    !isCloudroomCommand(resource)
  );
}

/** Lime `/name` text: a skill, or Cloudroom's own command (`/swarm`). */
export function isSkillMention(resource: PromptMentionResource): boolean {
  return (
    resource.kind === "command" &&
    !isExperimentLabel(resource) &&
    (resource.source === "skill" || isCloudroomCommand(resource))
  );
}

function promptMentionIconLabel(resource: PromptMentionResource): string {
  if (resource.kind === "thread") {
    return "Thread";
  }
  if (resource.kind === "project") {
    return "Project";
  }
  if (resource.kind === "section") {
    return "Section";
  }
  if (resource.kind === "command") {
    return resource.source === "skill" ? "Skill" : "Command";
  }
  if (resource.kind === "plugin") {
    return "Plugin";
  }
  if (resource.source === "thread-storage") {
    return "Storage";
  }
  return resource.entryKind === "directory" ? "Folder" : "File";
}

export function promptMentionIconName(
  resource: PromptMentionResource,
): IconName {
  if (resource.kind === "thread") {
    return "Laptop";
  }
  if (resource.kind === "project") {
    return "Folder";
  }
  if (resource.kind === "section") {
    return "SectionAdd";
  }
  if (resource.kind === "command") {
    return promptCommandIconName(resource);
  }
  if (resource.kind === "plugin") {
    return "Zap";
  }
  return resource.entryKind === "directory" ? "Folder" : "File";
}

export function promptCommandIconName(command: PromptCommandLike): IconName {
  if (command.source === "skill") {
    return "Zap";
  }
  if (command.name === "experiment") {
    return "Beaker";
  }
  if (command.name === "plan") {
    return "ListTodo";
  }
  if (command.name === "goal") {
    return "Target";
  }
  return "Terminal";
}

export function promptMentionDisplayLabel(
  resource: PromptMentionResource,
): string {
  return `${promptMentionIconLabel(resource)}: ${resource.label}`;
}

export function promptMentionTooltipLabel(
  resource: PromptMentionResource,
): string {
  if (resource.kind === "path") {
    return resource.source === "thread-storage"
      ? `thread-storage:${resource.path}`
      : resource.path;
  }
  if (resource.kind === "command") {
    return `${resource.trigger}${resource.name}${resource.argumentHint ? ` ${resource.argumentHint}` : ""}`;
  }

  return promptMentionDisplayLabel(resource);
}
