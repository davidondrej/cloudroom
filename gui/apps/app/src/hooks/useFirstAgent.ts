import { useCallback, useEffect, useRef, useState } from "react";
import { atom, useAtom, useSetAtom, useStore } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import {
  PERSONAL_PROJECT_ID,
  newestModel,
  reasoningLevelSchema,
  type ReasoningLevel,
} from "@cloudroom/domain";
import {
  PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
  type AppCreateThreadRequest,
} from "@cloudroom/client-core";
import type { SidebarBootstrapResponse } from "@cloudroom/server-contract";
import { useCreateThread } from "@/hooks/mutations/thread-runtime-mutations";
import {
  cloudCanRunHarness,
  cloudCatalogKnown,
  cloudHarness,
  fetchCloudroomConnection,
} from "@/hooks/queries/cloudroom-queries";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import {
  providerModelsRoute,
  systemExecutionOptionsQueryOptions,
  useSystemConfig,
} from "@/hooks/queries/system-queries";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { antigravityCloudModels, antigravityLogin } from "@/lib/antigravity-cloud";
import { fetchWithAppSurface } from "@/lib/app-surface";
import { rootComposeProjectIdAtom } from "@/lib/root-compose-selection";
import { getRootComposeRoutePath, getThreadRoutePath } from "@/lib/route-paths";
import { sdk } from "@/lib/sdk";

// The first agent (docs/scopes/onboarding.md#the-first-agent): when first-run setup ends, new desktop installs get a
// short count-off (a ring around the send button) and an auto-sent first prompt on their connected harness, or on
// built-in Cloudroom when no external harness is connected.
export const FIRST_AGENT_PROMPT =
  "This is my first day in Cloudroom! First off, very briefly explain how Cloudroom works, and what it can do (loops, subagents, isolated cloud threads, skills, director...)\n\n" +
  "Then, do a quick read-only analysis of my projects and work on this device, to see what I'm working on now, so that you can help me get my first real win ASAP.\n\n" +
  "Give me 4 unique options for what we can work on today, while helping me learn Cloudroom. Put the 4 options in a ```choices code block, one per line as `Title — short detail`, so I can click one to start.\n\n" +
  "Keep it warm, very short, and in plain English.";

export const FIRST_AGENT_COUNTDOWN_SECONDS = 3;
const PREFERRED_REASONING: ReasoningLevel = "medium";
const CLOUDROOM_AGENT_ID = "cloudroom-agent";

/** Preferred top model families per harness, resolved dynamically via newestModel() — never hardcode version numbers. */
const PREFERRED_MODEL_FAMILIES: Partial<Record<string, readonly string[]>> = {
  "claude-code": ["opus"],
  codex: ["sol", "astra"],
  "acp-antigravity": ["neon"],
};

export interface SetupConnectedAgents {
  claude: boolean;
  codex: boolean;
  other: string | null;
}

export interface FirstAgentModelCandidate {
  model: string;
  isDefault?: boolean;
  reasoningLevels?: readonly string[];
  defaultReasoning?: ReasoningLevel;
}

export interface FirstAgentLaunch {
  id: string;
  projectId: string;
  providerId: string;
  model: string | undefined;
  reasoningLevel: ReasoningLevel | undefined;
  inCloud: boolean;
  localHostId: string | null;
}

/** Decided once per install: `auto` starts it, `none` had no ready agent; `manual` is kept for prior holdout installs. */
const groupAtom = atomWithStorage<"auto" | "manual" | "none" | null>(
  "cloudroom.setup.firstAgentV2",
  null,
  undefined,
  { getOnInit: true },
);

/** Active first-agent launch waiting through its short count-off before creating the thread. */
export const firstAgentLaunchAtom = atom<FirstAgentLaunch | null>(null);

type FirstAgentReportDetail =
  | "auto"
  | "manual"
  | "none"
  | "cloud"
  | "local"
  | "blocked"
  | "cancelled"
  | "failed";

export function reportFirstAgentStep(
  action: "started" | "done" | "skipped",
  detail: FirstAgentReportDetail,
) {
  void fetchWithAppSurface("/api/v1/cloudroom/setup-step", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ step: "first_agent", action, detail }),
  }).catch(() => {});
}

/** Picks the connected harness for the first agent, honoring the user's chosen default when connected. */
export function pickFirstAgentProvider(
  agents: SetupConnectedAgents,
  defaultProviderId: string | null | undefined,
): string | null {
  if (defaultProviderId === "claude-code" && agents.claude) return "claude-code";
  if (defaultProviderId === "codex" && agents.codex) return "codex";
  if (defaultProviderId && defaultProviderId === agents.other) return agents.other;
  return agents.claude ? "claude-code" : agents.codex ? "codex" : agents.other;
}

function pickReasoningForModel(
  candidate: FirstAgentModelCandidate | undefined,
  preferred: ReasoningLevel,
): ReasoningLevel | undefined {
  const levels = candidate?.reasoningLevels;
  if (levels === undefined) return preferred;
  if (levels.length === 0) return "none";
  if (levels.includes(preferred)) return preferred;
  if (candidate?.defaultReasoning && levels.includes(candidate.defaultReasoning)) {
    return candidate.defaultReasoning;
  }
  for (const level of levels) {
    const parsed = reasoningLevelSchema.safeParse(level);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

/** Picks the newest preferred flagship model from a harness's live model list (never hardcoded versions). */
export function selectFirstAgentModel(
  providerId: string,
  candidates: readonly FirstAgentModelCandidate[],
  preferredReasoning: ReasoningLevel = PREFERRED_REASONING,
): { model: string | undefined; reasoningLevel: ReasoningLevel | undefined } {
  const ids = candidates.map((entry) => entry.model);
  const families = PREFERRED_MODEL_FAMILIES[providerId] ?? [];
  let chosenId: string | null = null;
  for (const family of families) {
    chosenId = newestModel(ids, family);
    if (chosenId !== null) break;
  }
  const chosen =
    (chosenId !== null
      ? candidates.find((entry) => entry.model === chosenId)
      : undefined) ??
    candidates.find((entry) => entry.isDefault) ??
    candidates[0];
  return {
    model: chosen?.model,
    reasoningLevel: pickReasoningForModel(chosen, preferredReasoning),
  };
}

async function loadLocalCandidates(
  queryClient: QueryClient,
  providerId: string,
  localHostId: string | null,
): Promise<FirstAgentModelCandidate[]> {
  const options = await queryClient
    .fetchQuery(
      systemExecutionOptionsQueryOptions({
        ...providerModelsRoute(
          queryClient,
          { hostId: localHostId ?? undefined },
          providerId,
        ),
        providerId,
      }),
    )
    .catch(() => null);
  if (!options) return [];
  return options.models.map((entry) => ({
    model: entry.model,
    isDefault: entry.isDefault,
    reasoningLevels: entry.supportedReasoningEfforts.map(
      (effort) => effort.reasoningEffort,
    ),
    defaultReasoning: entry.defaultReasoningEffort,
  }));
}

async function resolveCandidates(
  queryClient: QueryClient,
  args: {
    providerId: string;
    inCloud: boolean;
    cloud: Awaited<ReturnType<typeof fetchCloudroomConnection>> | undefined;
    localHostId: string | null;
    agyCatalog: string | null;
  },
): Promise<FirstAgentModelCandidate[]> {
  const { providerId, inCloud, cloud, localHostId, agyCatalog } = args;
  if (inCloud) {
    if (providerId === CLOUDROOM_AGENT_ID) {
      return [
        {
          model: "cloudroom/cloudroom-agent",
          isDefault: true,
          reasoningLevels: ["low", "medium", "high"],
        },
      ];
    }
    if (providerId === "acp-antigravity" && !cloud?.selfHosted && agyCatalog) {
      const models = antigravityCloudModels(agyCatalog, PREFERRED_REASONING);
      if (models.length > 0) {
        return models.map((entry) => ({
          model: entry.model,
          isDefault: entry.isDefault,
          reasoningLevels: entry.supportedReasoningEfforts.map(
            (effort) => effort.reasoningEffort,
          ),
          defaultReasoning: entry.defaultReasoningEffort,
        }));
      }
    }
    const profile = cloudHarness(cloud, providerId);
    if (profile?.models && profile.models.length > 0) {
      return profile.models.map((entry) => ({
        model: entry.model,
        isDefault: profile.model === entry.model,
        reasoningLevels: entry.reasoning_levels,
      }));
    }
    const local = await loadLocalCandidates(queryClient, providerId, localHostId);
    if (local.length > 0) return local;
    if (profile?.model) {
      return [
        {
          model: profile.model,
          isDefault: true,
          reasoningLevels: profile.reasoning_levels,
        },
      ];
    }
    return [];
  }
  return loadLocalCandidates(queryClient, providerId, localHostId);
}

/** Call when first-run setup closes, with the agents it connected. Starts nothing a second time. */
export function useStartFirstAgent() {
  const [group, setGroup] = useAtom(groupAtom);
  const setLaunch = useSetAtom(firstAgentLaunchAtom);
  const queryClient = useQueryClient();
  const { localHostId } = useHostDaemon();
  const defaultProviderId = useSystemConfig().data?.generalSettings.defaultProviderId ?? null;
  const store = useStore();
  const navigate = useNavigate();
  const startingRef = useRef(false);

  return useCallback(
    (agents: SetupConnectedAgents) => {
      if (group !== null || startingRef.current) return;
      startingRef.current = true;
      void (async () => {
        const localProviders =
          localHostId !== null
            ? await sdk.system
                .providerStates({ hostId: localHostId })
                .then((states) => states.providers)
                .catch(() => [])
            : [];
        const localClaudeReady = localProviders.some(
          (provider) =>
            provider.providerId === "claude-code" && provider.status === "ready",
        );
        const localCodexReady = localProviders.some(
          (provider) =>
            provider.providerId === "codex" && provider.status === "ready",
        );
        const providerId =
          pickFirstAgentProvider(
            {
              claude: agents.claude || localClaudeReady,
              codex: agents.codex || localCodexReady,
              other: agents.other,
            },
            defaultProviderId,
          ) ??
          (localProviders.some(
            (provider) =>
              provider.providerId === CLOUDROOM_AGENT_ID &&
              provider.status === "ready",
          )
            ? CLOUDROOM_AGENT_ID
            : null);
        if (providerId === null) {
          setGroup("none");
          return reportFirstAgentStep("skipped", "none");
        }
        setGroup("auto");
        reportFirstAgentStep("started", "auto");
        const cloud = await fetchCloudroomConnection(queryClient).catch(
          () => undefined,
        );
        const agyStatus =
          providerId === "acp-antigravity" &&
          cloud?.ready === true &&
          !cloud.selfHosted
            ? await antigravityLogin({ action: "status" }).catch(() => null)
            : null;
        const codexCloudStatus =
          providerId === "codex" && cloud?.ready === true
            ? await sdk.cloudroom.codexAuth().catch(() => null)
            : null;
        const cloudAuthOk =
          providerId === "claude-code"
            ? agents.claude
            : providerId === "codex"
              ? agents.codex && codexCloudStatus?.state === "connected"
              : providerId === "acp-antigravity"
                ? cloud?.selfHosted === true || agyStatus?.connected === true
                : true;
        // Local first: the prompt asks about "my projects and work on this device", and only an agent on this
        // computer can always read it (a Cloud agent can't on Windows). Cloud is for when it isn't ready here.
        const localIsReady =
          localProviders.some(
            (provider) =>
              provider.providerId === providerId && provider.status === "ready",
          ) && !(providerId === CLOUDROOM_AGENT_ID && cloud?.cloudLimit?.kind === "credits");
        let inCloud =
          !localIsReady &&
          cloud?.ready === true &&
          cloud.cloudQueue === null &&
          cloud.cloudCapacity === null &&
          cloud.cloudLimit === null &&
          !cloud.cloudPaused &&
          cloudCanRunHarness(providerId) &&
          cloudAuthOk &&
          !(cloudCatalogKnown(cloud) && !cloudHarness(cloud, providerId));

        let candidates = await resolveCandidates(queryClient, {
          providerId,
          inCloud,
          cloud,
          localHostId,
          agyCatalog: agyStatus?.catalog ?? null,
        });
        let picked = selectFirstAgentModel(providerId, candidates);

        // Cloud requires a concrete model ID; without one there is nowhere to run it (blocked, below).
        if (inCloud && !picked.model) {
          inCloud = false;
          candidates = await resolveCandidates(queryClient, {
            providerId,
            inCloud: false,
            cloud,
            localHostId,
            agyCatalog: null,
          });
          picked = selectFirstAgentModel(providerId, candidates);
        }

        if (!inCloud && !localIsReady) {
          return reportFirstAgentStep("skipped", "blocked");
        }

        const sidebar = queryClient.getQueryData<SidebarBootstrapResponse>(
          sidebarNavigationQueryKey(),
        );
        // Read now, not at render: setup picks the project and closes in the same tick.
        const rootComposeProjectId = store.get(rootComposeProjectIdAtom);
        const matchedProject =
          rootComposeProjectId !== PERSONAL_PROJECT_ID
            ? sidebar?.projects.find(
                (project) => project.id === rootComposeProjectId,
              )
            : undefined;
        const projectId = matchedProject?.id ?? PERSONAL_PROJECT_ID;

        setLaunch({
          id: crypto.randomUUID(),
          projectId,
          providerId,
          model: picked.model,
          reasoningLevel: picked.reasoningLevel,
          inCloud,
          localHostId,
        });
        void navigate(getRootComposeRoutePath());
      })().catch(() => reportFirstAgentStep("skipped", "failed"));
    },
    [
      defaultProviderId,
      group,
      localHostId,
      navigate,
      queryClient,
      setGroup,
      setLaunch,
      store,
    ],
  );
}

/** The first agent's thread: always `origin: "setup"`, with the model and place picked when setup closed. */
export function firstAgentThreadRequest(
  launch: FirstAgentLaunch,
): AppCreateThreadRequest {
  const inCloud = launch.inCloud || launch.localHostId === null;
  const environment =
    inCloud || launch.localHostId === null
      ? { type: "project-default" as const }
      : launch.projectId === PERSONAL_PROJECT_ID
        ? {
            type: "host" as const,
            hostId: launch.localHostId,
            workspace: { type: "personal" as const },
          }
        : {
            type: "provider" as const,
            environmentProviderId: PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
            machine: { type: "existing" as const, hostId: launch.localHostId },
            inputs: {},
          };
  return {
    origin: "setup",
    projectId: launch.projectId,
    providerId: launch.providerId,
    ...(launch.model ? { model: launch.model } : {}),
    ...(launch.reasoningLevel ? { reasoningLevel: launch.reasoningLevel } : {}),
    input: [{ type: "text", text: FIRST_AGENT_PROMPT, mentions: [] }],
    ...(inCloud
      ? {
          executionTarget: "cloud" as const,
          requestId: launch.id,
          permissionMode: "full" as const,
          environment,
        }
      : { environment }),
  };
}

/** The user pressed Send during the count-off. An untouched prompt is still the first agent: it returns that request,
 *  so the prompt Cloudroom wrote never counts as one the user typed. An edited prompt is the user's own: null. */
export function claimFirstAgentSubmit(
  store: ReturnType<typeof useStore>,
  submittedText: string,
): { request: AppCreateThreadRequest; inCloud: boolean } | null {
  const launch = store.get(firstAgentLaunchAtom);
  if (launch === null) return null;
  store.set(firstAgentLaunchAtom, null);
  if (submittedText.trim() !== FIRST_AGENT_PROMPT) {
    reportFirstAgentStep("skipped", "cancelled");
    return null;
  }
  return { request: firstAgentThreadRequest(launch), inCloud: launch.inCloud };
}

/** Runs the short count-off on the new-thread screen and sends the prepared first-agent thread. */
export function useFirstAgentCountdown({
  promptText,
  getPromptText,
  setPromptText,
  clearPromptIfUnchanged,
  selectionKey,
}: {
  promptText: string;
  /** The box's text right now: `promptText` can lag an edit by a moment. */
  getPromptText: () => string;
  setPromptText: (text: string) => void;
  clearPromptIfUnchanged: (expectedText: string) => void;
  /** Cancels the countdown if the user changes agent or project before it fires. */
  selectionKey?: string;
}) {
  const [launch, setLaunch] = useAtom(firstAgentLaunchAtom);
  const store = useStore();
  const [sending, setSending] = useState(false);
  const { mutateAsync: createThread } = useCreateThread();
  const navigate = useNavigate();
  const filledLaunchIdRef = useRef<string | null>(null);
  const sawFilledRef = useRef(false);
  const settledLaunchIdRef = useRef<string | null>(null);
  const initialSelectionKeyRef = useRef<string | undefined>(undefined);
  const mountedRef = useRef(false);

  // Fill the composer with the first prompt once when a new count-off begins (never clobbering typed text).
  useEffect(() => {
    if (!launch) {
      filledLaunchIdRef.current = null;
      sawFilledRef.current = false;
      initialSelectionKeyRef.current = undefined;
      setSending(false);
      return;
    }
    if (filledLaunchIdRef.current === launch.id) return;
    filledLaunchIdRef.current = launch.id;
    sawFilledRef.current = false;
    settledLaunchIdRef.current = null;
    initialSelectionKeyRef.current = selectionKey;
    setSending(false);
    if (promptText.trim().length === 0) {
      setPromptText(FIRST_AGENT_PROMPT);
    } else if (promptText !== FIRST_AGENT_PROMPT) {
      settledLaunchIdRef.current = launch.id;
      setLaunch(null);
      reportFirstAgentStep("skipped", "cancelled");
    }
  }, [launch, promptText, selectionKey, setLaunch, setPromptText]);

  // Cancel if the user switches agent or project during the countdown, so Send honors their new pick.
  // Wait for the first non-empty selectionKey before latching, so async initial load never cancels.
  useEffect(() => {
    if (!launch || sending || filledLaunchIdRef.current !== launch.id) return;
    if (selectionKey === undefined) return;
    if (initialSelectionKeyRef.current === undefined) {
      initialSelectionKeyRef.current = selectionKey;
      return;
    }
    if (selectionKey !== initialSelectionKeyRef.current) {
      settledLaunchIdRef.current = launch.id;
      setLaunch(null);
      reportFirstAgentStep("skipped", "cancelled");
    }
  }, [launch, selectionKey, sending, setLaunch]);

  // If the user edits or clears the prefilled prompt, cancel the timer and keep their edits.
  useEffect(() => {
    if (!launch || sending) return;
    if (filledLaunchIdRef.current !== launch.id) return;
    if (promptText === FIRST_AGENT_PROMPT) {
      sawFilledRef.current = true;
      return;
    }
    if (sawFilledRef.current) {
      settledLaunchIdRef.current = launch.id;
      setLaunch(null);
      reportFirstAgentStep("skipped", "cancelled");
    }
  }, [launch, promptText, sending, setLaunch]);

  const cancel = useCallback(() => {
    if (!launch || sending || settledLaunchIdRef.current === launch.id) return;
    // Already settled somewhere else: the user pressed Send (claimFirstAgentSubmit).
    if (store.get(firstAgentLaunchAtom)?.id !== launch.id) return;
    settledLaunchIdRef.current = launch.id;
    clearPromptIfUnchanged(FIRST_AGENT_PROMPT);
    setLaunch(null);
    reportFirstAgentStep("skipped", "cancelled");
  }, [clearPromptIfUnchanged, launch, sending, setLaunch, store]);

  const sendNow = useCallback(() => {
    if (!launch || sending || settledLaunchIdRef.current === launch.id) return;
    if (store.get(firstAgentLaunchAtom)?.id !== launch.id) return;
    // An edit made a moment ago may not have reached `promptText` yet: never send over it.
    if (getPromptText() !== FIRST_AGENT_PROMPT) return cancel();
    settledLaunchIdRef.current = launch.id;
    setSending(true);
    void (async () => {
      const thread = await createThread(firstAgentThreadRequest(launch));
      clearPromptIfUnchanged(FIRST_AGENT_PROMPT);
      setLaunch(null);
      reportFirstAgentStep("done", launch.inCloud ? "cloud" : "local");
      // Whoever left this screen meanwhile stays where they went; the thread is in the sidebar.
      if (!mountedRef.current) return;
      void navigate(
        getThreadRoutePath({ projectId: thread.projectId, threadId: thread.id }),
      );
    })().catch(() => {
      setSending(false);
      setLaunch(null);
      reportFirstAgentStep("skipped", "failed");
    });
  }, [
    cancel,
    clearPromptIfUnchanged,
    createThread,
    getPromptText,
    launch,
    navigate,
    sending,
    setLaunch,
    store,
  ]);

  // Escape cancels the countdown cleanly.
  useEffect(() => {
    if (!launch || sending) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cancel, launch, sending]);

  // The count-off: one timer, then the prompt sends itself. The ring on the send button is CSS, timed to match.
  const sendNowRef = useRef(sendNow);
  const cancelRef = useRef(cancel);
  useEffect(() => {
    sendNowRef.current = sendNow;
    cancelRef.current = cancel;
  }, [cancel, sendNow]);
  const launchId = launch?.id;
  useEffect(() => {
    if (launchId === undefined) return;
    const timer = window.setTimeout(
      () => sendNowRef.current(),
      FIRST_AGENT_COUNTDOWN_SECONDS * 1000,
    );
    return () => window.clearTimeout(timer);
  }, [launchId]);

  // Leaving the new-thread screen ends the count-off, so it can't start again (and send) on a later visit.
  // Checked a tick later: in development React unmounts and remounts once, which is not leaving.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.setTimeout(() => {
        if (!mountedRef.current) cancelRef.current();
      }, 0);
    };
  }, []);

  return { launch, sending };
}
