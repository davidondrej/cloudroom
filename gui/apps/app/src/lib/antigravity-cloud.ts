import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  reasoningLevelSchema,
  type AvailableModel,
  type ReasoningLevel,
} from "@cloudroom/domain";
import { z } from "zod";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { fetchWithAppSurface } from "@/lib/shell/surface";

const responseSchema = z.object({
  restart: z.boolean().optional(),
  refreshDue: z.boolean().optional(),
  connected: z.boolean().optional(),
  catalog: z.string().nullable().optional(),
  url: z.string().url().optional(),
  ticket: z.string().optional(),
  cancelled: z.boolean().optional(),
});
export async function antigravityLogin(
  input: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const response = await fetchWithAppSurface(
    "/api/v1/cloudroom/account/antigravity",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal,
    },
  );
  const data = await response.json();
  if (!response.ok)
    throw new Error(
      data.message ?? data.error ?? "Could not connect Antigravity.",
    );
  return responseSchema.parse(data);
}
export const agyLoginQueryKey = (account?: string) =>
  ["cloudroom-antigravity-login", account] as const;
export function useAntigravityCloud(enabled: boolean) {
  const account = useCloudroomAccount(enabled);
  const client = useQueryClient();
  const queryKey = agyLoginQueryKey(account.data?.account?.id);
  return useQuery({
    queryKey,
    enabled: enabled && !!account.data?.account,
    retry: false,
    staleTime: 60000,
    queryFn: async ({ signal }) => {
      const saved = await antigravityLogin({ action: "status" }, signal);
      if (!saved.refreshDue) return saved;
      client.setQueryData(queryKey, saved);
      return antigravityLogin({ action: "refresh" }, signal).catch(() => saved);
    },
  });
}

/** Offer sign-in only when the latest check succeeded with `connected: false`; a pending, failed or unclear check (e.g. the host slept) is not a sign-out. */
export function antigravityCloudState(
  cloud: { data?: { selfHosted?: boolean }; isError: boolean },
  status: { data?: { connected?: boolean }; isError: boolean; isFetching: boolean },
): "ready" | "checking" | "unavailable" | "signed_out" {
  if (cloud.data?.selfHosted || status.data?.connected) return "ready";
  if (status.isFetching) return "checking";
  if (!cloud.data) return cloud.isError ? "unavailable" : "checking";
  if (status.isError || (status.data && status.data.connected !== false)) return "unavailable";
  return status.data ? "signed_out" : "checking";
}

/** The login sandbox reads these choices from agy's ACP session, including the default after each model switch.
 *  A new pick starts at `preferred` effort when the model takes it. */
export function antigravityCloudModels(
  catalog: string,
  preferred: ReasoningLevel = "high",
): AvailableModel[] {
  return catalog.split("\n").flatMap((line, index) => {
    const [model, displayName, levels, selected] = line.split("\t");
    const parsed = reasoningLevelSchema.safeParse(selected);
    if (!model || !displayName || !levels || !parsed.success) return [];
    return [
      {
        id: model,
        model,
        displayName,
        description: "",
        isDefault: index === 0,
        defaultReasoningEffort: levels.split(",").includes(preferred)
          ? preferred
          : parsed.data,
        supportedReasoningEfforts: levels.split(",").flatMap((level) => {
          const effort = reasoningLevelSchema.safeParse(level);
          return effort.success
            ? [{ reasoningEffort: effort.data, description: "" }]
            : [];
        }),
      },
    ];
  });
}
