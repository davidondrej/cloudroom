import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import {
  normalizePluginMentionTriggers,
  type PluginMentionTrigger,
} from "@cloudroom/client-core";
import { pluginContributionsQueryKey } from "./query-keys";

const CONTRIBUTIONS_STALE_MS = 30_000;
const MATCHED_SEARCH_STALE_MS = 15_000;

const mentionItemSchema = z.object({
  icon: z.string().nullable(),
  itemId: z.string(),
  subtitle: z.string().nullable(),
  title: z.string(),
});

const mentionGroupSchema = z.object({
  items: z.array(mentionItemSchema),
  label: z.string(),
  pluginId: z.string(),
  providerId: z.string(),
});

const rawMentionProviderSchema = z.object({
  id: z.string(),
  label: z.string(),
  pluginId: z.string(),
  triggers: z.unknown().optional(),
});

export type PluginMentionSearchGroup = z.infer<typeof mentionGroupSchema>;

interface MentionProviderEntry {
  id: string;
  label: string;
  pluginId: string;
  triggers: readonly PluginMentionTrigger[];
}

interface MentionSearchQueryInput {
  projectId: string | null;
  query: string;
  threadId: string | null;
  trigger: PluginMentionTrigger;
}

async function fetchJsonSafe(
  url: string,
  signal: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    return null;
  }
  const body: unknown = await response.json();
  return typeof body === "object" && body !== null
    ? (body as Record<string, unknown>)
    : null;
}

async function fetchMentionProviders(
  signal: AbortSignal,
): Promise<{ mentionProviders: MentionProviderEntry[] }> {
  const payload = await fetchJsonSafe("/api/v1/plugins/contributions", signal);
  const rawList = Array.isArray(payload?.mentionProviders)
    ? payload.mentionProviders
    : [];
  const mentionProviders: MentionProviderEntry[] = [];
  for (const candidate of rawList) {
    const parsed = rawMentionProviderSchema.safeParse(candidate);
    if (!parsed.success) {
      continue;
    }
    const triggers = normalizePluginMentionTriggers(parsed.data.triggers);
    if (triggers) {
      mentionProviders.push({
        id: parsed.data.id,
        label: parsed.data.label,
        pluginId: parsed.data.pluginId,
        triggers,
      });
    }
  }
  return { mentionProviders };
}

async function fetchMentionSearchGroups(
  input: MentionSearchQueryInput,
  signal: AbortSignal,
): Promise<PluginMentionSearchGroup[]> {
  const query = new URLSearchParams({
    q: input.query,
    trigger: input.trigger,
  });
  if (input.projectId !== null) {
    query.set("projectId", input.projectId);
  }
  if (input.threadId !== null) {
    query.set("threadId", input.threadId);
  }
  const payload = await fetchJsonSafe(
    `/api/v1/plugins/mentions/search?${query.toString()}`,
    signal,
  );
  const rawGroups = Array.isArray(payload?.groups) ? payload.groups : [];
  const validGroups: PluginMentionSearchGroup[] = [];
  for (const candidate of rawGroups) {
    const parsed = mentionGroupSchema.safeParse(candidate);
    if (parsed.success) {
      validGroups.push(parsed.data);
    }
  }
  return validGroups;
}

export function usePluginContributions() {
  return useQuery({
    queryFn: ({ signal }) => fetchMentionProviders(signal),
    queryKey: pluginContributionsQueryKey(),
    staleTime: CONTRIBUTIONS_STALE_MS,
  });
}

export function usePluginMentionSearch(
  input: MentionSearchQueryInput,
  options: { enabled: boolean },
) {
  return useQuery<PluginMentionSearchGroup[]>({
    enabled: options.enabled,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === input.trigger ? previous : undefined,
    queryFn: ({ signal }) => fetchMentionSearchGroups(input, signal),
    queryKey: [
      "plugin-mention-search",
      input.trigger,
      input.query,
      input.projectId,
      input.threadId,
    ],
    staleTime: (query) =>
      query.state.data?.some((group) => group.items.length > 0)
        ? MATCHED_SEARCH_STALE_MS
        : 0,
  });
}
