import type { PromptInput } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import { resolvePluginMention } from "./plugin-agent-contributions.js";

type PluginMentionRef = Extract<
  Extract<PromptInput, { type: "text" }>["mentions"][number]["resource"],
  { kind: "plugin" }
>;

function extractUniquePluginMentions(
  inputs: readonly PromptInput[],
): PluginMentionRef[] {
  const seenKeys = new Set<string>();
  const unique: PluginMentionRef[] = [];

  for (const part of inputs) {
    if (part.type !== "text") continue;
    for (const mention of part.mentions) {
      if (mention.resource.kind !== "plugin") continue;
      const dedupeKey = `${mention.resource.pluginId}::${mention.resource.itemId}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      unique.push(mention.resource);
    }
  }
  return unique;
}

export async function resolvePluginMentionContextInputs(
  input: readonly PromptInput[],
): Promise<PromptInput[]> {
  const refs = extractUniquePluginMentions(input);
  if (refs.length === 0) return [];

  const resolvedParts: PromptInput[] = [];
  for (const ref of refs) {
    const outcome = await resolvePluginMention({
      pluginId: ref.pluginId,
      itemId: ref.itemId,
    });
    if (!outcome.ok) {
      throw new ApiError(
        422,
        "plugin_mention_resolve_failed",
        `Could not resolve @${ref.label} (plugin "${ref.pluginId}"): ${outcome.error}`,
      );
    }

    resolvedParts.push({
      type: "text",
      text: `Context for @${ref.label} (resolved by plugin "${ref.pluginId}"):\n\n${outcome.context}`,
      mentions: [],
      visibility: "agent-only",
    });

    for (const img of outcome.images) {
      if (img.context !== undefined && img.context.trim().length > 0) {
        resolvedParts.push({
          type: "text",
          text: img.context,
          mentions: [],
          visibility: "agent-only",
        });
      }
      if (img.type === "image") {
        resolvedParts.push({
          type: "image",
          url: img.url,
          visibility: "agent-only",
        });
      } else {
        resolvedParts.push({
          type: "localImage",
          path: img.path,
          visibility: "agent-only",
        });
      }
    }
  }
  return resolvedParts;
}
