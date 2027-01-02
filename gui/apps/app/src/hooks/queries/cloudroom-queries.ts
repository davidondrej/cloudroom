import { useCallback, useRef, useState } from "react";
import { atom, useSetAtom } from "jotai";
import { experimental_streamedQuery, useIsMutating, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { COMPUTER_TITLE, DSH, deriveProjectNameFromPath, isKnownModel, reasoningLevelSchema, serviceTierSchema, type ReasoningLevel, type Thread } from "@cloudroom/domain";
import type { CloudEnvironmentSummary, CloudroomStatus, MacAccessLevel, NativeSession, NativeSessionBatch, RepoSuggestion, SessionImportResult } from "@cloudroom/sdk/browser";
import type { ProjectSelectorSuggestions } from "@/components/pickers/ProjectSelector";
import { usePathPickerHost } from "@/hooks/useLocalPathPicker";
import { useSetRootComposeProjectId } from "@/lib/composer/new-thread";
import { relayConnectionError, OtherMacUnavailableError, viewingOtherMac } from "@/cloud/mac-connection";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { appQueryClient } from "@/lib/net/app-query";
import { sdk } from "@/lib/net/sdk";
import { noteModelNames } from "@/lib/settings/caches";
import { sidebarNavigationQueryKey, threadReasoningSaveKey } from "@/hooks/queries/query-keys";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { appToast } from "@/components/ui/app-toast";
import {
  getMutationErrorMessage,
  shouldShowMutationErrorToast,
  showMutationErrorToast,
} from "@/lib/display/errors";
import { reasoningLevelLabel } from "@/lib/composer/labels";
import { checkStrikeSoon } from "@/lib/popups";

export const cloudroomStatusSchema = z.object({
  ready: z.boolean(),
  selfHosted: z.boolean().optional(),
  storage: z.object({
    enabled: z.boolean(), level: z.enum(["normal", "low_space", "blocked"]),
    reason: z.enum(["disk_capacity", "measurement_unavailable", "unprotected_test_mode"]),
    workspace_available_bytes: z.number().nullable(), history_available_bytes: z.number().nullable(),
    workspace_total_bytes: z.number().nullable(), history_total_bytes: z.number().nullable(), sampled_at: z.number().nullable(),
  }).nullable().optional(),
  projectId: z.string().nullable(),
  repository: z.string().nullable(),
  model: z.string().nullable(),
  workspaces: z.boolean().default(false),
  teleport: z.boolean().default(false),
  error: z.string().nullable(),
  steer: z.boolean().default(false),
  rewind: z.boolean().default(false),
  attachments: z.boolean().default(false),
  compact: z.boolean().default(false),
  queue_edit: z.boolean().default(false),
  queue_cancel: z.boolean().default(false),
  queue_reorder: z.boolean().default(false),
  /** The account's place in the cloud queue, or a blocked region: new Cloud threads wait (docs/scopes/public-launch.md). */
  cloudQueue: z.object({ position: z.number(), total: z.number(), regionBlocked: z.boolean() }).nullable().default(null),
  /** Non-null when Metal capacity is temporarily reserved for higher plans and this tier waits (ADR 20261124-103714). */
  cloudCapacity: z.enum(["paid", "priority"]).nullable().default(null),
  /** Free's Cloud is used up (credits or its 10 threads a month) until `resetsAt`: the new-thread screen warns first. */
  cloudLimit: z.object({ kind: z.enum(["credits", "threads"]), resetsAt: z.string().nullable() }).nullable().catch(null).default(null),
  cloudPaused: z.boolean().default(false),
  usedCloud: z.boolean().default(true),
  lastCloudAt: z.number().nullable().optional(),
  /** Threads the user started in the last 30 days, by where they run (ADR 20261111-222458). */
  recentThreads: z.object({ local: z.number(), cloud: z.number() }).optional(),
  harnesses: z.array(z.object({
    id: z.string(),
    model: z.string().optional(),
    provider: z.string().nullable().optional(),
    reasoning_levels: z.array(z.string()),
    models: z.array(z.object({ model: z.string(), name: z.string().optional(), hidden: z.boolean().optional(), reasoning_levels: z.array(z.string()), service_tiers: z.array(z.string()).optional() })).nullable().optional(),
    service_tier: z.boolean().default(false),
    steer: z.boolean().optional(),
    set_model: z.boolean().optional(),
    idle_set_model: z.boolean().optional(),
    compact: z.boolean().optional(),
    rewind: z.boolean().optional(),
    prompt_reasoning: z.boolean().optional(),
  })).nullable().default([]),
});

// Uncensored and Cloudroom run on Core's Pi (ADR 20261206-131201, docs/scopes/cloudroom-agent.md).
const CORE_HARNESS_IDS: Record<string, string> = { uncensored: "pi", "cloudroom-agent": "pi", "acp-cursor": "cursor", "acp-fx": "fx", "acp-opencode": "opencode", "acp-hermes-agent": "hermes", "acp-devin": "devin", "acp-droid": "droid", "acp-kimi": "kimi", "acp-antigravity": "antigravity", "acp-openclaw": "openclaw", "acp-agent-zero": "agent-zero", "acp-omp": "omp", "acp-grok": "grok", [DSH.providerId]: DSH.harness, "acp-a0lite": "a0lite" };

/** Core's name for one of the app's harnesses. */
export const coreHarnessId = (harness: string) => CORE_HARNESS_IDS[harness] ?? harness;

export function cloudHarness(status: z.infer<typeof cloudroomStatusSchema> | undefined, harness: string | undefined) {
  const id = harness === undefined ? undefined : coreHarnessId(harness);
  return status?.harnesses?.find((item) => item.id === id);
}

/** Whether a Cloud thread can queue a same-harness model swap in its live session instead of replacing it.
 *  Never gates on Cloud login/ready state: when capabilities haven't loaded yet, preserves Claude/Hermes `set_model`. */
export function canCloudChangeModelInSession(
  status: z.infer<typeof cloudroomStatusSchema> | undefined,
  providerId: string,
  sessionId: string | null | undefined,
): boolean {
  if (!sessionId) return false;
  const profile = cloudHarness(status, providerId);
  if (profile !== undefined) {
    return Boolean(profile.set_model);
  }
  return providerId === "claude-code" || providerId === "acp-hermes-agent";
}

const CLOUD_HARNESS_IDS = new Set(["claude-code", "codex", "pi", "cursor", "fx", "opencode", "hermes", "devin", "droid", "kimi", "antigravity", "openclaw", "agent-zero", "omp", "grok", DSH.harness, "a0lite"]);
export function cloudCanRunHarness(harness: string): boolean {
  return CLOUD_HARNESS_IDS.has(coreHarnessId(harness));
}

/** Whether Cloud has told us what it offers. Unknown (a new account before its first sandbox) must not block sends. */
export function cloudCatalogKnown(status: z.infer<typeof cloudroomStatusSchema> | undefined): boolean {
  return status?.ready === true && status.harnesses !== null;
}

const HARNESS_NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", pi: "Pi", cursor: "Cursor", fx: "fx", opencode: "opencode", hermes: "Hermes Agent", devin: "Devin", droid: "Droid", kimi: "Kimi Code", antigravity: "Antigravity", openclaw: "OpenClaw", "agent-zero": "Agent Zero", omp: "omp", grok: "Grok Build", [DSH.harness]: DSH.name, a0lite: "A0 Lite" };
export const cloudHarnessName = (harness: string) => HARNESS_NAMES[coreHarnessId(harness)] ?? harness;
export function cloudHarnessOption(coreId: string) {
  const label = HARNESS_NAMES[coreId];
  if (!label) return null;
  return { id: Object.keys(CORE_HARNESS_IDS).find(id => id.startsWith("acp-") && CORE_HARNESS_IDS[id] === coreId) ?? coreId, label };
}
export function cloudHarnessNames(status: z.infer<typeof cloudroomStatusSchema> | undefined): string {
  return (status?.harnesses ?? []).map((item) => HARNESS_NAMES[item.id] ?? item.id).join(", ") || "none";
}

export function cloudServiceTierSupported(status: z.infer<typeof cloudroomStatusSchema> | undefined, harness: string | undefined): boolean {
  return cloudHarness(status, harness)?.service_tier === true;
}

/** Whether Cloud runs this model at Ultra Fast. Needs a Core that lists it on the model. */
export function cloudUltraFastSupported(status: z.infer<typeof cloudroomStatusSchema> | undefined, harness: string | undefined, model: string | undefined): boolean {
  const profile = cloudHarness(status, harness);
  return profile?.service_tier === true && profile.models?.find((item) => item.model === model)?.service_tiers?.includes("ultrafast") === true;
}

// ACP harnesses whose Core runtime switches effort per turn even before `/api/v1/cloudroom` loads.
const CLOUD_PROMPT_REASONING_ACP = new Set(["acp-fx", "acp-antigravity", "acp-hermes-agent", DSH.providerId, "acp-a0lite", "acp-grok"]);

export function cloudReasoningLevels(status: z.infer<typeof cloudroomStatusSchema> | undefined, harness: string | undefined, model: string | undefined): string[] {
  const profile = cloudHarness(status, harness);
  if (harness === DSH.providerId) {
    return DSH.cloudModels.find((item) => item.model === model)?.supportedReasoningEfforts.map((item) => item.reasoningEffort) ?? [];
  }
  if (harness === "cloudroom-agent") {
    const allowed = ["low", "medium", "high"];
    return profile?.reasoning_levels?.length
      ? allowed.filter((level) => profile.reasoning_levels!.includes(level))
      : allowed;
  }
  if (harness === "uncensored") {
    const modelId = model?.includes("/") ? model.slice(model.indexOf("/") + 1) : (model ?? "");
    const allowed = modelId === "glm-5-3-flash-uncensored"
      ? ["low", "high", "max"]
      : ["none", "low", "high", "max"];
    return profile?.reasoning_levels?.length
      ? allowed.filter((level) => profile.reasoning_levels!.includes(level))
      : allowed;
  }
  if (profile?.models === null) return harness === "acp-antigravity" ? (profile.reasoning_levels ?? []) : [];
  const remoteModel = harness === "pi" && model ? model.slice(model.indexOf("/") + 1) : model;
  if (!profile?.models || (harness === "acp-opencode" && remoteModel === "default")) return profile?.reasoning_levels ?? [];
  const levels = profile.models.find((item) => item.model === remoteModel)?.reasoning_levels;
  if (levels) return levels;
  if (harness === "acp-antigravity") return profile.reasoning_levels ?? [];
  // Claude runs exact models its catalog omits, such as claude-opus-5-5[1m]; core allows any VM level (ADR 0133).
  return harness === "claude-code" && remoteModel ? [...new Set(profile.models.flatMap((item) => item.reasoning_levels))] : [];
}

/** Reasoning effort options for an existing Cloud thread; falls back to the local model catalog or harness levels when Cloud's model list is unavailable. */
export function resolveCloudFollowUpReasoningOptions({
  status,
  harness,
  model,
  current,
  sessionStarted = true,
  localOptions = [],
}: {
  status: z.infer<typeof cloudroomStatusSchema> | undefined;
  harness: string;
  model: string | undefined;
  current: ReasoningLevel;
  sessionStarted?: boolean;
  localOptions?: readonly { value: ReasoningLevel }[];
}): { value: ReasoningLevel; label: string }[] {
  const profile = cloudHarness(status, harness);
  const fixed =
    sessionStarted &&
    harness.startsWith("acp-") &&
    (profile ? !profile.prompt_reasoning : !CLOUD_PROMPT_REASONING_ACP.has(harness));
  const remoteModel = harness === "pi" && model ? model.slice(model.indexOf("/") + 1) : model;
  const exactModel = profile?.models?.find((item) => item.model === remoteModel)?.reasoning_levels;
  const fallbackCloud = cloudReasoningLevels(status, harness, model);
  const levels = fixed
    ? [current]
    : exactModel?.length
      ? exactModel
      : localOptions.length > 0
        ? localOptions.map((option) => option.value)
        : fallbackCloud.length > 0
          ? fallbackCloud
          : (profile?.reasoning_levels ?? []);
  return [...new Set([current, ...levels])]
    .flatMap((level) => {
      const parsed = reasoningLevelSchema.safeParse(level);
      return parsed.success ? [{ value: parsed.data, label: reasoningLevelLabel(parsed.data, undefined) }] : [];
    })
    .sort((a, b) => reasoningLevelSchema.options.indexOf(a.value) - reasoningLevelSchema.options.indexOf(b.value));
}

export function cloudOpenCodeCatalog(
  status: z.infer<typeof cloudroomStatusSchema> | undefined,
): readonly { model: string }[] | null {
  const models = cloudHarness(status, "acp-opencode")?.models;
  return models && models.length > 0 ? models : null;
}

const CLOUD_LOCAL_OPENCODE_PROVIDERS = new Set(["ollama", "lmstudio", "lm-studio", "llamacpp", "llama.cpp", "mlx", "localai", "local"]);

function isLocalOpenCodeModelId(model: string): boolean {
  const slash = model.indexOf("/");
  return slash > 0 && CLOUD_LOCAL_OPENCODE_PROVIDERS.has(model.slice(0, slash).trim().toLowerCase());
}

export function cloudOpenCodeModelIssue(
  catalog: readonly { model: string }[] | null,
  model: string | undefined,
  checkLocalWithoutCatalog = false,
): { alternatives: string[]; message: string } | null {
  if (!model || model === "default") return null;
  if (catalog && catalog.length > 0 && catalog.some((item) => item.model === model)) return null;
  if ((!catalog || catalog.length === 0) && checkLocalWithoutCatalog && isLocalOpenCodeModelId(model)) {
    return {
      alternatives: [],
      message: `${model} runs on your computer and can't be reached from Cloud. Switch to Local or pick a Cloud model.`,
    };
  }
  if (!catalog || catalog.length === 0) return null;
  const slash = model.indexOf("/");
  const suffix = slash > 0 ? model.slice(slash + 1) : "";
  const alternatives = suffix
    ? catalog
        .map((item) => item.model)
        .filter((candidate) => {
          const at = candidate.indexOf("/");
          return at > 0 && candidate.slice(at + 1) === suffix;
        })
        .slice(0, 4)
    : [];
  const message = alternatives.length > 0
    ? `${model} isn't available in Cloud. Available under another provider: ${alternatives.join(", ")}.`
    : `${model} isn't configured in Cloud. Pick a Cloud model, or sign in with \`opencode auth login\` or configure ~/.config/opencode/opencode.json(c) on your computer.`;
  return { alternatives, message };
}

/** Places Cloud-available OpenCode models first and moves local-only models into `more` so newly configured local models stay selectable. */
export function partitionCloudOpenCodeModelOptions<T extends { value: string; label: string }>(
  options: readonly T[],
  catalog: readonly { model: string }[] | null,
): { primary: T[]; more: T[] } | null {
  if (!catalog || catalog.length === 0) return null;
  const byValue = new Map(options.map((option) => [option.value, option]));
  const inCloud = new Set<string>();
  const primary: T[] = [];
  for (const { model } of catalog) {
    if (inCloud.has(model)) continue;
    inCloud.add(model);
    primary.push(byValue.get(model) ?? ({ value: model, label: model } as T));
  }
  const more = options.filter((option) => !inCloud.has(option.value));
  return { primary, more };
}
export function cloudFeatureSupported(status: z.infer<typeof cloudroomStatusSchema> | undefined, harness: string, feature: "steer" | "compact" | "rewind"): boolean {
  const profile = cloudHarness(status, harness);
  return status?.[feature] === true && profile?.[feature] !== false;
}
const cloudDiskSchema = z.object({ paused: z.boolean(), reason: z.enum(["disk_capacity", "measurement_unavailable"]), usedBytes: z.number().nullable(), totalBytes: z.number().nullable() });
export type CloudDisk = z.infer<typeof cloudDiskSchema>;
const cloudRestoreSchema = z.object({ state: z.enum(["queued", "running"]), doneMb: z.number(), totalMb: z.number(), pct: z.number(), queuePos: z.number().optional() });
export type CloudRestore = z.infer<typeof cloudRestoreSchema>;
const cloudMemoryOfferSchema = z.object({ itemId: z.string(), sequence: z.number(), gb: z.number(), creditsPerHour: z.number() });
/** Twice the memory for a thread whose command ran out of it: which command, which event ended it, and what a click gives. */
export type CloudMemoryOffer = z.infer<typeof cloudMemoryOfferSchema>;
const threadStatusSchema = z.object({ cloudEnvironmentId: z.string().nullable().optional(), authRequired: z.boolean().default(false), codexHealing: z.boolean().default(false), starting: z.boolean().default(false), sessionId: z.string().nullable(), paused: z.boolean(), failedStart: z.boolean().default(false), model: z.string(), reasoning: reasoningLevelSchema, serviceTier: serviceTierSchema.default("default"), error: z.string().nullable(), reconnecting: z.boolean().default(false), reconnectReason: z.string().optional(), usageLimit: z.boolean().default(false), launchCap: z.boolean().default(false), disk: cloudDiskSchema.nullable().default(null), awake: z.boolean().default(false), waking: z.boolean().default(false), agentWaking: z.boolean().default(false), commandWaiting: z.boolean().default(false), vps: z.boolean().default(false), move: z.enum(["moving", "failed"]).nullable().default(null), waiting: z.string().nullable().default(null), restore: cloudRestoreSchema.nullable().default(null), fromCopy: z.boolean().default(false), outOfMemory: z.boolean().default(false), memoryOffer: cloudMemoryOfferSchema.nullable().default(null), pendingDelivery: z.number(), switchAgent: z.boolean().default(false) }).nullable();

const accountQuery = { queryKey: ["cloudroom-account"], queryFn: async ({ signal }: { signal: AbortSignal }) => {
  const status = await sdk.cloudroom.status(signal);
  if (status.account && typeof document !== "undefined" && document.visibilityState === "visible") {
    void fetchWithAppSurface("/api/v1/cloudroom/account/activity", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
  }
  return status;
}, refetchInterval: (query: { state: { data?: CloudroomStatus } }) => query.state.data?.signingIn ? 500 : 10000 };

export function useCloudroomAccount(enabled = true, staleTime?: number) {
  return useQuery({ enabled, ...accountQuery, ...(staleTime !== undefined ? { staleTime } : {}) });
}

/** This thread family's fast credit burn, for its sidebar row; null for almost every thread (docs/scopes/credit-burn.md).
 *  Reads the account query's cache: its other users poll it, so hundreds of rows never add a fetch. Re-renders the row
 *  only when its own burn changes. */
export function useThreadCreditBurn(threadId: string, enabled: boolean) {
  return useQuery({ enabled, queryKey: accountQuery.queryKey, queryFn: accountQuery.queryFn, staleTime: Infinity,
    select: (status: CloudroomStatus) => status.burning?.[threadId] ?? null }).data ?? null;
}

/** The account, if it can have sites or stored files: a paid plan `hosts` sites, and bought credits are enough to store
 *  files (docs/scopes/storage-offering.md). Null when it can't, undefined while that isn't known. Only reads what the app's other users of the account loaded. */
export function useStoringAccount() {
  return useQuery({ enabled: false, queryKey: accountQuery.queryKey, queryFn: accountQuery.queryFn,
    select: ({ account, plan, planUsage }: CloudroomStatus) => {
      if (!account) return { can: null };
      const hosts = Boolean(plan && plan !== "free");
      if (hosts || (planUsage?.extraCreditsTotal ?? 0) > 0) return { can: { id: account.id, hosts } };
      return { can: plan ? null : undefined };
    } }).data?.can;
}

/** Whether the account has no Cloud Credits left. Only reads what the app's other users of the account loaded. */
export function useOutOfCredits(): boolean {
  return useQuery({ enabled: false, queryKey: accountQuery.queryKey, queryFn: accountQuery.queryFn,
    select: ({ planUsage: usage }: CloudroomStatus) =>
      Boolean(usage && usage.credits !== null && usage.credits >= usage.creditsLimit && !usage.extraCredits) }).data ?? false;
}

const NO_LOCKED_MODELS: string[] = [];
const lockedModelsOf = ({ lockedModels }: CloudroomStatus) =>
  lockedModels?.length ? lockedModels.map((id) => `cloudroom/${id}`) : NO_LOCKED_MODELS;
/** Cloudroom's models that need a plan or extra credits this account doesn't have, by the ID every agent lists them under
 *  (docs/scopes/cloudroom-agent.md). The website decides and enforces it. Empty while unknown. Only reads what the app's
 *  other users of the account loaded. */
export function useLockedModels(): string[] {
  return useQuery({ enabled: false, queryKey: accountQuery.queryKey, queryFn: accountQuery.queryFn, select: lockedModelsOf }).data ?? NO_LOCKED_MODELS;
}

/** Asks the website again, so credits bought a moment ago, here or on another device, count at once. */
export async function refreshLockedModels(): Promise<string[]> {
  await fetchWithAppSurface("/api/v1/cloudroom/account/refresh-usage", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  return lockedModelsOf(await appQueryClient.fetchQuery({ queryKey: accountQuery.queryKey, queryFn: accountQuery.queryFn, staleTime: 0 }));
}

export const threadPublishKey = (threadId: string) => ["cloudroom-thread-publish", threadId];
/** What a thread has online, and its page's publish while one runs (docs/scopes/hosting-offering.md#publish-button). */
export function useThreadPublish(threadId: string, enabled = true) {
  return useQuery({ queryKey: threadPublishKey(threadId), enabled, queryFn: ({ signal }) => sdk.cloudroom.threadPublish(threadId, signal),
    refetchInterval: (query) => query.state.data?.step ? 700 : false });
}

/** Who ended this computer's sign-in, which locks its Cloud threads (docs/scopes/sandboxes.md). Null for Local threads,
 *  while signed in, and when unsure, so an outage never locks one. Reads the cache, like `useThreadCreditBurn`. */
export function useCloudLock(executionTarget: string | undefined): "website" | "user" | null {
  const endedBy = useQuery({ queryKey: accountQuery.queryKey, queryFn: accountQuery.queryFn, staleTime: Infinity,
    select: (status: CloudroomStatus) => !status.signedOut || status.selfHosted ? null : status.signedOutByWebsite ? "website" : "user" }).data ?? null;
  return executionTarget === "cloud" ? endedBy : null;
}

function parseDesktopSignInUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.pathname === "/desktop" ? parsed : null;
  } catch {
    return null;
  }
}

/** Opens a sign-in link in the system browser. `unopened` is the link when it didn't open, so the screen can offer it
 *  to copy (#4251). Each sign-in has its own link, and only the latest one counts. */
export function useSignInLinkOpener() {
  const [unopened, setUnopened] = useState<string | null>(null);
  const latest = useRef<string | null>(null);
  const open = useCallback((url: string) => {
    latest.current = url;
    setUnopened(null);
    void openUrlInExternalBrowser(url).then((opened) => {
      if (latest.current !== url) return;
      if (!opened) setUnopened(url);
      const link = parseDesktopSignInUrl(url);
      const trace = link && link.searchParams.get("manual") !== "1" ? link.searchParams.get("trace") : null;
      if (trace) {
        void fetchWithAppSurface("/api/v1/cloudroom/account/browser-launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ trace, opened }),
        }).catch(() => {});
      }
    });
  }, []);
  return { unopened, open };
}

function appendManualFlag(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("manual", "1");
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Starts browser sign-in, or cancels the one in progress. GitHub and Google skip the website's login page. */
export function useCloudroomSignIn() {
  const client = useQueryClient();
  const browser = useSignInLinkOpener();
  const mutation = useMutation({
    // Returns the sign-in link, so setup can offer it for a browser other than the default.
    mutationFn: async (action: "signIn" | "cancel") => {
      if (action === "cancel") {
        await sdk.cloudroom.cancel();
        return null;
      }
      const { url } = await sdk.cloudroom.signIn({});
      browser.open(url);
      return url;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ["cloudroom-account"] }),
    onError: (error) => appToast.error(error.message),
  });
  const openCodePage = useCallback((target: string | null) => {
    const manual = appendManualFlag(target);
    if (manual) browser.open(manual);
  }, [browser]);
  // Cancel or a new attempt changes `data`, which hides an older failure.
  const url = mutation.data ?? null;
  const unopened = browser.unopened !== null && (
    browser.unopened === url || (url !== null && browser.unopened === appendManualFlag(url))
  ) ? browser.unopened : null;
  return { ...mutation, openCodePage, unopened };
}

export const cloudroomConnectionQuery = { queryKey: ["cloudroom-connection"], queryFn: async ({ signal }: { signal: AbortSignal }) => cloudroomStatusSchema.parse(await (await fetchWithAppSurface("/api/v1/cloudroom", { signal })).json()) };
export function useCloudroomConnection(enabled = true) {
  return useQuery({ ...cloudroomConnectionQuery, enabled, staleTime: 10_000, refetchInterval: 10_000 });
}
/** The Cloud status right now, for code that asks at one moment instead of watching. Always fresh: a copy up to 10
 *  seconds old could miss a region block or the cloud queue. */
export const fetchCloudroomConnection = (queryClient: QueryClient) => queryClient.fetchQuery({ ...cloudroomConnectionQuery, staleTime: 0 });

const macAgentsResponseSchema = z.object({
  agents: z.array(z.string()),
  installed: z.array(z.string()).default([]),
  warnings: z.record(z.string(), z.string()).default({}),
});

function useMacAgentsQuery(enabled = true) {
  return useQuery({
    queryKey: ["cloudroom-mac-agents"],
    enabled,
    staleTime: Infinity,
    gcTime: Infinity,
    queryFn: async ({ signal }) => macAgentsResponseSchema.parse(await (await fetchWithAppSurface("/api/v1/cloudroom/mac/agents", { signal })).json()),
  });
}

export function useMacAgents(enabled = true) {
  const query = useMacAgentsQuery(enabled);
  return { ...query, data: query.data?.agents };
}

/** Supported agent CLIs found on PATH (no auth files read). Safe for onboarding telemetry. */
export function useInstalledMacAgents(enabled = true) {
  const query = useMacAgentsQuery(enabled);
  return { ...query, data: query.data?.installed };
}

export function useMacAgentWarnings(enabled = true) {
  const query = useMacAgentsQuery(enabled);
  return { ...query, data: query.data?.warnings };
}

const desktopUpdateSchema = z.object({ version: z.string(), installAt: z.number().nullable(), installing: z.boolean() }).nullable();

export function useDesktopUpdate(enabled = true, refetchInterval = 15_000) {
  return useQuery({
    queryKey: ["cloudroom-desktop-update"],
    enabled,
    staleTime: refetchInterval,
    refetchInterval: enabled ? refetchInterval : false,
    queryFn: async ({ signal }) => {
      const update = desktopUpdateSchema.parse(await (await fetchWithAppSurface("/api/v1/cloudroom/desktop-update", { signal })).json());
      return update && { ...update, minutes: update.installAt === null ? null : Math.max(1, Math.ceil((update.installAt - Date.now()) / 60_000)) };
    },
  });
}

export function useInstallDesktopUpdate() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const response = await fetchWithAppSurface("/api/v1/cloudroom/desktop-update/install", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (!response.ok) throw new Error("Could not restart to update.");
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ["cloudroom-desktop-update"] }),
    onError: (error) => appToast.error(error.message),
  });
}

export function useHostDesktopUpdate(enabled: boolean) {
  const update = useDesktopUpdate(enabled, 60_000).data;
  const install = useInstallDesktopUpdate();
  if (!enabled || !update) return null;
  return {
    version: update.version,
    restart: () => install.mutate(),
    restarting: update.installing || install.isPending,
  };
}

const checkedPauseErrors = new Set<string>();

export function useCloudroomThread(threadId: string, enabled: boolean) {
  const client = useQueryClient();
  return useQuery({ queryKey: ["cloudroom-thread", threadId], enabled, queryFn: async ({ signal }) => {
    const response = await fetchWithAppSurface(`/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}`, { signal });
    if (!response.ok) {
      if (viewingOtherMac() && relayConnectionError(response)) throw new OtherMacUnavailableError();
      const body = await response.json().catch(() => null);
      throw new Error(typeof body?.message === "string" ? body.message : `Could not load the Cloud thread (HTTP ${response.status}).`);
    }
    const status = threadStatusSchema.parse(await response.json());
    // The thread's model may no longer be listed, as when its early access ended.
    if (status?.model && !isKnownModel(status.model)) noteModelNames([{ model: status.model, displayName: status.model }]);
    if (status?.error?.startsWith("Paused")) {
      const key = `${threadId}:${status.error}`;
      if (!checkedPauseErrors.has(key)) {
        if (checkedPauseErrors.size >= 100) checkedPauseErrors.clear();
        checkedPauseErrors.add(key);
        checkStrikeSoon(client);
      }
    }
    return status;
  }, refetchInterval: 1500 });
}

/** Whether a command in this thread waits for the user's computer to take it. Only reads what the open thread loaded. */
export function useCommandWaiting(threadId = ""): boolean {
  return useCloudroomThread(threadId, false).data?.commandWaiting ?? false;
}

const cloudLoginsSchema = z.object({ issues: z.array(z.object({ provider: z.enum(["codex", "claude-code", "acp-cursor", "acp-antigravity"]), threads: z.number(), loops: z.number() })) });
/** Agents Cloud refused for their login, with the threads and loops waiting on each. A local call; the server reads the
 *  website's loops at most every 15 minutes. */
export function useCloudLogins(enabled: boolean) {
  return useQuery({ queryKey: ["cloud-logins"], enabled, queryFn: async ({ signal }) => cloudLoginsSchema.parse(await (await fetchWithAppSurface("/api/v1/cloudroom/cloud-logins", { signal })).json()).issues, refetchInterval: 60_000 });
}

export function useSetCloudReasoning(threadId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: threadReasoningSaveKey(threadId),
    scope: { id: `thread-update:${threadId}` },
    meta: { errorMessage: "Failed to save thread execution settings." },
    mutationFn: (reasoningLevel: ReasoningLevel) => sdk.threads.update({ threadId, reasoningLevel }),
    onSuccess: async (_thread, reasoning) => {
      await client.cancelQueries({ queryKey: ["cloudroom-thread", threadId] });
      client.setQueryData<z.infer<typeof threadStatusSchema>>(["cloudroom-thread", threadId], (data) => data && { ...data, reasoning });
    },
  });
}

const cloudWorkspaceSchema = z.object({ path: z.string(), branch: z.string().nullable(), head: z.string().nullable() }).nullable();

export function useCloudroomThreadWorkspace(threadId: string, enabled: boolean) {
  const client = useQueryClient();
  return useQuery({
    queryKey: ["cloudroom-thread-workspace", threadId],
    enabled,
    retry: false,
    refetchInterval: 10000,
    queryFn: async ({ queryKey, signal }) => {
      const workspace = cloudWorkspaceSchema.parse(await sdk.cloudroom.threadWorkspace(threadId, signal));
      // The server answers null only for a sleeping sandbox it never read; its checkout cannot change while asleep, so keep the last one.
      return workspace ?? client.getQueryData<z.infer<typeof cloudWorkspaceSchema>>(queryKey) ?? null;
    },
  });
}

export function useTeleportThread(threadId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ["cloudroom", "teleport", threadId],
    mutationFn: (input: "start" | "cancel" | { model: string; reasoning: string }) =>
      typeof input === "string" ? sdk.cloudroom.teleport(threadId, input) : sdk.cloudroom.teleport(threadId, "start", input),
    onSettled: () => client.invalidateQueries(),
  });
}

export function useTeleportLocal(
  threadId: string,
  handoff?: { threadName: string; computer: string; openThread: () => void },
) {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationKey: ["cloudroom", "teleport-local", threadId],
    meta: handoff ? { showErrorToast: false } : { errorMessage: "Could not teleport to Local" },
    mutationFn: () => sdk.cloudroom.teleportLocal(threadId),
    // The handoff dialog unmounts immediately, so its notifications must outlive the button.
    onSuccess: ({ conflicts }) => {
      appToast.success(handoff ? `${handoff.threadName} moved to ${handoff.computer}.` : "Moved to this computer.", {
        className: handoff ? "room-toast-above-composer" : undefined,
        description: conflicts ? `${conflicts} ${conflicts === 1 ? "file" : "files"} could not be merged safely. See .cloudroom/teleport/ for the cloud copies.` : undefined,
        action: handoff ? { label: "Open thread", onClick: handoff.openThread } : undefined,
      });
    },
    onError: (error) => {
      if (!handoff || !shouldShowMutationErrorToast(error)) return;
      appToast.error(`Could not move ${handoff.threadName} to ${handoff.computer}.`, {
        className: "room-toast-above-composer",
        description: getMutationErrorMessage({ error, fallbackMessage: "Could not teleport to Local." }),
        action: { label: "Retry", onClick: () => mutation.mutate() },
      });
    },
    onSettled: () => client.invalidateQueries(),
  });
  return mutation;
}

export function useTeleportDirection(thread: Pick<Thread, "id" | "teleport" | "teleportLocalStep">): "cloud" | "local" | null {
  const toCloud = useIsMutating({ mutationKey: ["cloudroom", "teleport", thread.id], predicate: (mutation) => mutation.state.variables !== "cancel" }) > 0;
  const toLocal = useIsMutating({ mutationKey: ["cloudroom", "teleport-local", thread.id] }) > 0;
  if (toLocal || thread.teleportLocalStep) return "local";
  if (toCloud || (thread.teleport && !["complete", "cancelled", "error"].includes(thread.teleport.phase))) return "cloud";
  return null;
}

export function useOpenCloudFile(threadId: string) {
  return useMutation({
    mutationFn: (path: string) => sdk.cloudroom.openCloudFile(threadId, path),
    onMutate: () => appToast.loading("Downloading from the cloud"),
    onSuccess: ({ path }, _path, toastId) => appToast.success(`Saved to ${path.replace(/^\/Users\/[^/]+/, "~")}`, { id: toastId }),
    onError: (error, _path, toastId) => appToast.error("Could not save the cloud file", { id: toastId, description: getMutationErrorMessage({ error, fallbackMessage: "The download failed." }) }),
  });
}

type MacAccessChoice = boolean | MacAccessLevel;
export const MAC_ACCESS_MUTATION_KEY = ["cloudroom-mac-access"];
/** How much cloud agents may do on this computer (ADR 0113, 0186). `true` means Full access. The account cache is the one
 *  source every menu reads: it changes at once and rolls back on failure (#109). `onSaved` and the app's error toast run
 *  with the mutation itself, so each shows once, even after the menu that made the change has closed. */
export function useSetMacAccess(onSaved?: (access: MacAccessChoice) => void, options?: { showErrorToast?: boolean }) {
  const client = useQueryClient();
  type Account = Awaited<ReturnType<typeof sdk.cloudroom.status>>;
  return useMutation({
    mutationKey: MAC_ACCESS_MUTATION_KEY,
    meta: options?.showErrorToast === false ? { showErrorToast: false } : { errorMessage: `Couldn't change ${COMPUTER_TITLE} access.` },
    mutationFn: (access: MacAccessChoice) => sdk.cloudroom.setMacAccess(access),
    onMutate: async (access) => {
      await client.cancelQueries({ queryKey: ["cloudroom-account"] });
      const previous = client.getQueryData<Account>(["cloudroom-account"]);
      const level = access === true ? "full" : access === false ? "off" : access;
      if (previous) client.setQueryData<Account>(["cloudroom-account"], { ...previous, macAccessLevel: level, macAccess: level !== "off" });
      return { previous };
    },
    onSuccess: (_result, access) => onSaved?.(access),
    onError: (_error, _access, context) => { if (context?.previous) client.setQueryData(["cloudroom-account"], context.previous); },
    onSettled: () => client.invalidateQueries({ queryKey: ["cloudroom-account"] }),
  });
}

/** Settings → General → DeepAPI: whether DeepAPI is paid from the account's Cloud Credits (ADR 20261115-235507), and its
 *  daily cap. The account cache changes at once and rolls back on failure. `replace` swaps a leaked key for a new one. */
export function useSetDeepapi() {
  const client = useQueryClient();
  type Account = Awaited<ReturnType<typeof sdk.cloudroom.status>>;
  return useMutation({
    meta: { errorMessage: "Couldn't change DeepAPI." },
    mutationFn: (change: Parameters<typeof sdk.cloudroom.setDeepapi>[0]) => sdk.cloudroom.setDeepapi(change),
    onMutate: async (change) => {
      await client.cancelQueries({ queryKey: ["cloudroom-account"] });
      const previous = client.getQueryData<Account>(["cloudroom-account"]);
      if (previous?.deepapi) client.setQueryData<Account>(["cloudroom-account"], { ...previous, deepapi: { ...previous.deepapi, ...change } });
      return { previous };
    },
    onError: (_error, _change, context) => { if (context?.previous) client.setQueryData(["cloudroom-account"], context.previous); },
    onSettled: () => client.invalidateQueries({ queryKey: ["cloudroom-account"] }),
  });
}

/** "Copy my logins and model providers to my VM" (ADR 0130). */
export function useSetCopyLogins() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => sdk.cloudroom.setCopyLogins(enabled),
    onSettled: () => client.invalidateQueries({ queryKey: ["cloudroom-account"] }),
  });
}

export function useImportRoom() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (hostId: string) => sdk.cloudroom.importBb(hostId),
    onSettled: () => client.invalidateQueries(),
  });
}

export function useNativeSessions() {
  const query = useQuery<NativeSessionBatch[]>({
    queryKey: ["cloudroom-native-sessions"], retry: false,
    // Leaving mid-scan can cache partial batches. Only completed scans are fresh.
    staleTime: query => query.state.data?.some(batch => "conductorApp" in batch) ? 30_000 : 0,
    queryFn: experimental_streamedQuery({ streamFn: ({ signal }) => sdk.cloudroom.scanNativeSessions(signal), refetchMode: "replace" }),
  });
  const batches = query.data ?? [];
  const sources = batches.filter(batch => "harness" in batch);
  const end = batches.find(batch => "conductorApp" in batch);
  const empty = !!end && !sources.some(source => source.sessions.length || source.error);
  return { sources, end, empty, error: query.error, isFetching: query.isFetching, refetch: query.refetch };
}

const suggestionKey = (repo: RepoSuggestion) => repo.source === "mac" ? repo.path : repo.repo;

/** Repos on this Mac and GitHub that are not projects yet, newest first. Adding one makes it a project and picks it for the next thread.
 *  Mac repos come from a fast scan with no network calls, so they show while GitHub answers. */
export function useProjectSuggestions(enabled = true): ProjectSelectorSuggestions | undefined {
  const client = useQueryClient();
  const { hostId } = usePathPickerHost();
  const setProjectId = useSetRootComposeProjectId();
  const mac = useQuery({ queryKey: ["cloudroom-repo-suggestions", "mac"], queryFn: ({ signal }) => sdk.cloudroom.macRepoSuggestions(signal), enabled, retry: false, staleTime: 60_000 });
  const query = useQuery({ queryKey: ["cloudroom-repo-suggestions", "all"], queryFn: ({ signal }) => sdk.cloudroom.repoSuggestions(signal), enabled, retry: false, staleTime: 60_000 });
  const add = useMutation({
    mutationFn: async ({ hostId, repo }: { hostId: string; repo: RepoSuggestion }) => repo.source === "mac"
      ? (await sdk.projects.create({ name: deriveProjectNameFromPath(repo.path), source: { type: "local_path", hostId, path: repo.path } })).id
      : repo.source === "gitlab" ? (await sdk.cloudroom.addGitlabRepo({ repo: repo.repo })).projectId
      : (await sdk.cloudroom.addGithubRepo({ repo: repo.repo, verify: true })).projectId,
    onSuccess: async (projectId, { repo }) => {
      // The new project replaces its suggestion as soon as the picker lists it, not after every query refreshes (#2126).
      await client.invalidateQueries({ queryKey: sidebarNavigationQueryKey() });
      client.setQueriesData<{ repos: RepoSuggestion[] }>({ queryKey: ["cloudroom-repo-suggestions"] }, (data) => data && { ...data, repos: data.repos.filter((other) => suggestionKey(other) !== suggestionKey(repo)) });
      // The composer drops a selected project it can't find, so the project list refreshes first.
      await client.invalidateQueries();
      setProjectId(projectId);
    },
    onError: (error) => appToast.error(error.message),
  });
  if (!hostId) return undefined;
  const adding = add.isPending ? add.variables.repo : null;
  return {
    hostId,
    repos: [...(query.data ?? mac.data)?.repos ?? []].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
    githubConnected: query.data?.githubConnected ?? true,
    isLoading: query.isPending && mac.isPending,
    githubLoading: query.isPending,
    addingKey: adding ? suggestionKey(adding) : null,
    onAdd: (repo) => add.mutateAsync({ hostId, repo }),
  };
}

/** A project's branches on GitHub, for a project with no folder on this Mac. */
export function useCloudProjectBranches(projectId: string, enabled: boolean) {
  const accountId = useCloudroomAccount(enabled).data?.account?.id;
  return useQuery({ queryKey: ["cloudroom-project-branches", accountId, projectId], queryFn: ({ signal }) => sdk.cloudroom.projectBranches(projectId, signal), enabled, retry: false, staleTime: 5 * 60_000 });
}

const NO_ENVIRONMENTS: CloudEnvironmentSummary[] = [];

/** The account's named Cloud environments, and the one the website starts `repository` (`owner/name`) in when none is
 *  picked: a repo rule wins over an owner rule, as in its `pickMatchedEnvironment` (docs/scopes/cloud-environments.md). */
export function useCloudEnvironments(repository: string | null, enabled: boolean) {
  const { data } = useQuery({ queryKey: ["cloudroom-environment", "default"], queryFn: ({ signal }) => sdk.cloudroom.environment(signal), enabled, retry: false, staleTime: 60_000 });
  const environments = data?.environments ?? NO_ENVIRONMENTS;
  const repo = repository?.toLowerCase();
  const owner = repo?.split("/")[0];
  const matched = repo
    ? environments.find((item) => item.matchRepos.some((rule) => rule.toLowerCase() === repo)) ??
      environments.find((item) => item.matchOrgs.some((rule) => rule.toLowerCase() === owner)) ?? null
    : null;
  return { environments, matched };
}

/** The running import. Setup, Settings, and the sidebar show the same count. */
export const importProgressAtom = atom<{ done: number; total: number } | null>(null);

/** Imports in batches so a big import shows progress and keeps going after its screen closes. The first `oneByOne` chats go
 *  alone, so each shows up in the sidebar as soon as it's in. */
export function useImportSessions() {
  const client = useQueryClient();
  const setProgress = useSetAtom(importProgressAtom);
  return useMutation({
    mutationFn: async ({ hostId, sessions, oneByOne = 0 }: { hostId: string; sessions: { harness: NativeSession["harness"]; id: string }[]; oneByOne?: number }) => {
      const result: SessionImportResult = { imported: [], skipped: [] };
      for (let index = 0, size = 0; index < sessions.length; index += size) {
        size = index < oneByOne ? 1 : 20;
        setProgress({ done: index, total: sessions.length });
        const batch = await sdk.cloudroom.importSessions(hostId, sessions.slice(index, index + size));
        result.imported.push(...batch.imported);
        result.skipped.push(...batch.skipped);
      }
      return result;
    },
    // Not awaited: refreshing everything can take seconds, and the result should show now.
    onSettled: () => { setProgress(null); void client.invalidateQueries(); },
  });
}

export function useImportConductorExport() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ hostId, clientHostId, onPicked }: { hostId: string; clientHostId: string; onPicked?: () => void }) => {
      const { path } = await sdk.hosts.pickFolder({ hostId, clientHostId });
      if (!path) return null;
      onPicked?.();
      return sdk.cloudroom.importConductorExport(hostId, path);
    },
    onSettled: () => client.invalidateQueries(),
  });
}

export function useExportableChats() {
  return useQuery({ queryKey: ["cloudroom-exportable-chats"], queryFn: ({ signal }) => sdk.cloudroom.exportableChats(signal), retry: false, staleTime: 30_000 });
}

export function useExportChats() {
  return useMutation({ mutationFn: (input: Parameters<typeof sdk.cloudroom.exportChats>[0]) => sdk.cloudroom.exportChats(input) });
}

export function useRetryProjectCopy(threadId: string, options?: { showToast?: boolean }) {
  return useMutation({
    mutationFn: () => sdk.cloudroom.retryCopy(threadId),
    meta: options?.showToast === false ? { showErrorToast: false } : undefined,
    onError: options?.showToast === false ? undefined : (error) => showMutationErrorToast({ error, fallbackMessage: "Could not copy the project" }),
  });
}

export function useRetryCloudStart(threadId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => sdk.cloudroom.retryStart(threadId),
    onSettled: () => client.invalidateQueries({ queryKey: ["cloudroom-thread", threadId] }),
  });
}

const inFlightCloudroomRequestIds = new Set<string>();

async function resolveCloudroomRequestId(
  key: string,
  input: unknown,
  trackInFlight: boolean,
): Promise<{ requestId: string; entry: { key: string; value: string }; release: () => void }> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(input)));
  const fingerprint = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const storageKey = `cloudroom-request:${key}`;
  const previous = localStorage.getItem(storageKey)?.split(":");
  const reusable = previous?.[0] === fingerprint && previous[1] && !inFlightCloudroomRequestIds.has(previous[1]);
  const requestId = reusable ? previous[1] : crypto.randomUUID();
  const value = `${fingerprint}:${requestId}`;
  if (!reusable) localStorage.setItem(storageKey, value);
  if (trackInFlight) inFlightCloudroomRequestIds.add(requestId);
  return {
    requestId,
    entry: { key: storageKey, value },
    release: () => {
      inFlightCloudroomRequestIds.delete(requestId);
    },
  };
}

export function createCloudroomRequestId(
  key: string,
  input: unknown,
): Promise<{ requestId: string; entry: { key: string; value: string }; release: () => void }> {
  return resolveCloudroomRequestId(key, input, true);
}

export function cloudroomRequestId(key: string, input: unknown) {
  return resolveCloudroomRequestId(key, input, false);
}

export function clearCloudroomRequestId(key: string, expectedId?: string): void {
  const storageKey = `cloudroom-request:${key}`;
  const storedId = localStorage.getItem(storageKey)?.split(":")[1];
  if (expectedId) inFlightCloudroomRequestIds.delete(expectedId);
  else if (storedId) inFlightCloudroomRequestIds.delete(storedId);
  if (!expectedId || storedId === expectedId) localStorage.removeItem(storageKey);
}
