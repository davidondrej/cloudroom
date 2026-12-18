import { COMPUTER } from "@cloudroom/domain/computer-name";
import { parseGithubRemote } from "@cloudroom/domain/github-remote";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ReactNode } from "react";
import { buildAutomationEditThreadPrompt } from "@cloudroom/shared-ui/resource-edit-prompt";
import {
  definePluginApp,
  experimental_useProviders as useProviders,
  useRoomNavigate,
  useRealtime,
  useRpc,
  useSdk,
  type PluginNavPanelProps,
} from "@cloudroom/plugin-sdk/app";
import type { automationRpcContract } from "./src/rpc.js";
import { toast } from "sonner";
import type {
  AutomationResponse,
  AutomationReadResult,
  AgentExecutionUpdate,
  AutomationRunListResponse,
  AutomationRunResponse,
  AutomationsOverviewResponse,
  ReviewResponse,
} from "@/src/rpc-types";
import {
  automationEnvironmentLabel,
  providerModelRouting,
  ScriptAutomationDefinition,
} from "./detail-view";
import {
  LoopDialog,
  type LoopDialogChanges,
  type LoopDialogContext,
  type LoopDialogLoop,
  type LoopDialogRun,
  type Priority,
} from "./loop-dialog";
import {
  openRunThread,
  replaceWebhookUrl,
  showLoopError,
  stopRunThread,
  useCloudAutomations,
} from "./cloud-view";
import {
  AutomationOverviewView,
  automationProjectLabel,
  CREATE_AUTOMATION_PROMPT,
  type AutomationCollectionMode,
  type FixLoopTarget,
  type LoopReviewState,
} from "./overview-view";
import { PERSONAL_PROJECT_ID } from "./lib/format-schedule";
import { loopsChanged, PausedLoopsLabel, useCloudLoginFixed, usePlanLoopsChanged } from "./paused-notice";
import { ScanCard } from "./scan-card";
import { buildFixLoopPrompt, failurePause } from "./lib/paused.js";
import {
  BUNDLED_LOOP_TEMPLATES_CATALOG,
  newCopySettings,
  offeredAgent,
  type CloudLoopRow,
  type LoopTemplate,
  type LoopTemplatesCatalog,
} from "./templates";
import type {
  LoopTarget,
  LoopTemplatesState,
  TemplateProject,
} from "./templates-view";
import { Button } from "@cloudroom/shared-ui/button";
import { DelayedLoading } from "@cloudroom/shared-ui/delayed-loading";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { ResourceListState } from "@cloudroom/shared-ui/resource-list";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { agentFor, batchModels, cloudLoopId, firstRun, localTemplateInput, readyAgents, templateAgents, templatePermission } from "./lib/template-agents";
import type { TemplateUsage } from "./src/usage.js";

const PANEL_PATH = "automations";
type OverviewEntry = AutomationsOverviewResponse["automations"][number];

const lastLoaded: {
  entries: OverviewEntry[] | null;
  review: ReviewResponse | null;
  plan: string | null | undefined;
  projects: TemplateProject[] | null;
  hiddenProjects: TemplateProject[];
  usage: TemplateUsage | undefined;
  catalog: LoopTemplatesCatalog;
} = {
  entries: null,
  review: null,
  plan: undefined,
  projects: null,
  hiddenProjects: [],
  usage: undefined,
  catalog: BUNDLED_LOOP_TEMPLATES_CATALOG,
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loadErrorText(error: unknown): string {
  return error instanceof Error && Reflect.get(error, "code") === "needs_mac"
    ? error.message
    : "Couldn't load loops.";
}

interface DetailRoute {
  projectId: string;
  automationId: string;
}

interface ParsedDetailRoute {
  route: DetailRoute;
  editing: boolean;
}

function parseSubPath(subPath: string): ParsedDetailRoute | null {
  const parts = subPath.split("/").filter((p) => p.length > 0);
  if (parts.length === 2 || (parts.length === 3 && parts[2] === "edit")) {
    return {
      route: { projectId: parts[0], automationId: parts[1] },
      editing: parts[2] === "edit",
    };
  }
  return null;
}

interface AutomationSignal {
  projectId: string;
  kind: "automations-changed" | "automation-runs-changed";
}

function asSignal(payload: unknown): AutomationSignal | null {
  if (payload === null || typeof payload !== "object") return null;
  const record = payload as { projectId?: unknown; kind?: unknown };
  if (
    typeof record.projectId !== "string" ||
    (record.kind !== "automations-changed" &&
      record.kind !== "automation-runs-changed")
  ) {
    return null;
  }
  return { projectId: record.projectId, kind: record.kind };
}

function useOverview(): {
  entries: OverviewEntry[] | null;
  error: string | null;
  refetch: () => void;
} {
  const rpc = useRpc<typeof automationRpcContract>();
  const [state, setState] = useState<{
    entries: OverviewEntry[] | null;
    error: string | null;
  }>(() => ({ entries: lastLoaded.entries, error: null }));
  const refetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestInFlightRef = useRef(false);
  const trailingRefetchRef = useRef(false);

  const runRefetch = useCallback(
    function requestOverview(showLoading: boolean) {
      if (requestInFlightRef.current) {
        trailingRefetchRef.current = true;
        return;
      }
      requestInFlightRef.current = true;
      if (showLoading) {
        setState({ entries: null, error: null });
      }
      rpc
        .call("automations_overview")
        .then(
          (result) => {
            const data = result as AutomationsOverviewResponse;
            lastLoaded.entries = data.automations;
            setState({ entries: data.automations, error: null });
          },
          (error: unknown) =>
            setState((current) =>
              !showLoading && current.entries !== null
                ? current
                : { entries: null, error: loadErrorText(error) },
            ),
        )
        .finally(() => {
          requestInFlightRef.current = false;
          if (trailingRefetchRef.current) {
            trailingRefetchRef.current = false;
            requestOverview(false);
          }
        });
    },
    [rpc],
  );
  const refetch = useCallback(() => runRefetch(true), [runRefetch]);

  useEffect(() => {
    runRefetch(lastLoaded.entries === null);
  }, [runRefetch]);
  useEffect(
    () => () => {
      if (refetchTimerRef.current !== null) {
        clearTimeout(refetchTimerRef.current);
      }
    },
    [],
  );
  const scheduleRefetch = useCallback(() => {
    if (requestInFlightRef.current) {
      trailingRefetchRef.current = true;
      return;
    }
    if (refetchTimerRef.current !== null) return;
    refetchTimerRef.current = setTimeout(() => {
      refetchTimerRef.current = null;
      runRefetch(false);
    }, 75);
  }, [runRefetch]);
  useRealtime("automations", (payload) => {
    if (asSignal(payload) !== null) scheduleRefetch();
  });
  return { ...state, refetch };
}

function useReview(): LoopReviewState {
  const rpc = useRpc<typeof automationRpcContract>();
  const navigate = useRoomNavigate();
  const [state, setState] = useState<{
    data: ReviewResponse | null;
    error: string | null;
  }>(() => ({ data: lastLoaded.review, error: null }));
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = useCallback(() => {
    rpc.call("automations_review").then(
      (data) => {
        lastLoaded.review = data;
        setState({ data, error: null });
      },
      (error: unknown) =>
        setState((current) =>
          current.data === null
            ? { data: null, error: errorText(error) }
            : current,
        ),
    );
  }, [rpc]);
  useEffect(() => {
    load();
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, [load]);
  useRealtime("automations", (payload) => {
    if (asSignal(payload) === null || timerRef.current !== null) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      load();
    }, 250);
  });
  const onMark = useCallback(
    (itemIds: string[], reviewed: boolean) => {
      setState((current) =>
        current.data === null
          ? current
          : {
              ...current,
              data: {
                ...current.data,
                items: current.data.items.map((item) =>
                  itemIds.includes(item.id)
                    ? { ...item, reviewedAt: reviewed ? Date.now() : null }
                    : item,
                ),
              },
            },
      );
      rpc.call("automations_review_mark", { itemIds, reviewed }).then(
        () => load(),
        (error: unknown) => {
          toast.error(`Couldn't save the review: ${errorText(error)}`);
          load();
        },
      );
    },
    [load, rpc],
  );
  return {
    ...state,
    onRetry: load,
    onOpenThread: (threadId: string) => navigate.toThread(threadId),
    onMark,
  };
}

function useAutomation(route: DetailRoute): {
  automation: AutomationReadResult | null;
  error: string | null;
  refetch: () => void;
} {
  const rpc = useRpc<typeof automationRpcContract>();
  const { projectId, automationId } = route;
  const [state, setState] = useState<{
    automation: AutomationReadResult | null;
    error: string | null;
  }>({ automation: null, error: null });
  const requestRef = useRef(0);

  const refetch = useCallback(() => {
    const requestId = ++requestRef.current;
    setState((current) => ({ ...current, error: null }));
    rpc.call("automations_get", { projectId, automationId }).then(
      (result) => {
        if (requestRef.current !== requestId) return;
        setState({ automation: result, error: null });
      },
      (error: unknown) => {
        if (requestRef.current !== requestId) return;
        setState({ automation: null, error: errorText(error) });
      },
    );
  }, [rpc, projectId, automationId]);

  useEffect(() => {
    setState({ automation: null, error: null });
    refetch();
    return () => {
      requestRef.current += 1;
    };
  }, [refetch]);
  useRealtime("automations", (payload) => {
    const signal = asSignal(payload);
    if (signal !== null && signal.projectId === projectId) refetch();
  });
  return { ...state, refetch };
}

function useRuns(route: DetailRoute): AutomationRunResponse[] | null {
  const rpc = useRpc<typeof automationRpcContract>();
  const { projectId, automationId } = route;
  const [runs, setRuns] = useState<AutomationRunResponse[] | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(() => {
    const requestId = ++requestRef.current;
    rpc.call("automations_runs", { projectId, automationId }).then(
      (result) => {
        if (requestRef.current === requestId)
          setRuns((result as AutomationRunListResponse).runs);
      },
      () => {
        if (requestRef.current === requestId) setRuns([]);
      },
    );
  }, [rpc, projectId, automationId]);

  useEffect(() => {
    load();
  }, [load]);
  useRealtime("automations", (payload) => {
    const signal = asSignal(payload);
    if (
      signal !== null &&
      signal.kind === "automation-runs-changed" &&
      signal.projectId === projectId
    ) {
      load();
    }
  });
  return runs;
}

function localRun(run: AutomationRunResponse): LoopDialogRun[] {
  if (run.status === "skipped") return [];
  const line = (run.error ?? run.output)?.trim().split("\n")[0];
  return [
    {
      id: `run:${run.id}`,
      at: run.startedAt,
      status: run.status === "succeeded" ? "done" : run.status,
      text:
        line ||
        (run.status === "running"
          ? "Running"
          : run.status === "failed"
            ? "Failed"
            : run.runMode === "script"
              ? "Script ran"
              : "Agent run finished"),
      threadId: run.runMode === "agent" ? run.threadId : null,
      output: run.runMode === "script" ? run.output : null,
      error: run.error,
    },
  ];
}

function useMutations() {
  const rpc = useRpc<typeof automationRpcContract>();
  type MutationMethod =
    | "automations_pause"
    | "automations_resume"
    | "automations_run"
    | "automations_delete";
  const call = useCallback(
    async (method: MutationMethod, route: DetailRoute) => {
      const result = await rpc.call(method, route);
      if (method !== "automations_run") loopsChanged();
      return result;
    },
    [rpc],
  );
  return {
    pause: (route: DetailRoute) => call("automations_pause", route),
    resume: (route: DetailRoute) => call("automations_resume", route),
    run: (route: DetailRoute) => call("automations_run", route),
    delete: (route: DetailRoute) => call("automations_delete", route),
    newWebhookUrl: (route: DetailRoute) =>
      rpc.call("automations_new_webhook_url", route),
    update: (route: DetailRoute, agent: AgentExecutionUpdate) =>
      rpc.call("automations_update", { ...route, agent }),
    setPriority: (route: DetailRoute, priority: number) =>
      rpc.call("automations_update", { ...route, priority }),
  };
}

function DeleteAutomationDialog({
  open,
  onOpenChange,
  name,
  pending,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        {open ? (
          <>
            <DialogHeader>
              <DialogTitle>Delete loop?</DialogTitle>
              <DialogDescription>
                &ldquo;{name}&rdquo; and its run history will be permanently
                removed.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={onCancel}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={pending}
                onClick={onConfirm}
              >
                Delete
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

// Templates tab: the repos to pick from, and one Cloud (or Local by default on Free) loop per picked repo.
function useTemplates(onAdded: () => void, pausedCloud: boolean, pausedLocal: boolean): LoopTemplatesState {
  const rpc = useRpc<typeof automationRpcContract>();
  const sdk = useSdk();
  const navigate = useRoomNavigate();
  const { providers } = useProviders();
  const [projects, setProjects] = useState(lastLoaded.projects);
  const [hiddenProjects, setHiddenProjects] = useState(lastLoaded.hiddenProjects);
  const [plan, setPlan] = useState(lastLoaded.plan);
  const [usage, setUsage] = useState(lastLoaded.usage);
  const [catalog, setCatalog] = useState(lastLoaded.catalog);
  const [planAsked, setPlanAsked] = useState(0);
  usePlanLoopsChanged(() => setPlanAsked((count) => count + 1));
  useEffect(() => {
    let cancelled = false;
    rpc.call("templates_catalog", null).then(
      (result) => {
        if (cancelled) return;
        lastLoaded.catalog = result.catalog;
        setCatalog(result.catalog);
        if (!result.refreshing) return;
        rpc.call("templates_catalog", { refresh: true }).then(
          (fresh) => {
            if (cancelled) return;
            lastLoaded.catalog = fresh.catalog;
            setCatalog(fresh.catalog);
          },
          () => {},
        );
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [rpc]);
  useEffect(() => {
    let cancelled = false;
    rpc.call("templates_usage", null).then(
      (result) => {
        lastLoaded.usage = result;
        if (!cancelled) setUsage(result);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, catalog]);
  useEffect(() => {
    let cancelled = false;
    rpc.call("account_plan", null).then(
      (result) => {
        lastLoaded.plan = result.plan;
        if (!cancelled) setPlan(result.plan);
      },
      () => !cancelled && setPlan(null),
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, planAsked]);
  useEffect(() => {
    let cancelled = false;
    // Hidden projects' loops keep running, so the views still name them; only visible ones are offered to add to.
    // A failed hidden list only costs those names.
    Promise.all([sdk.projects.list(), sdk.projects.list({ hidden: true }).catch(() => [])]).then(
      ([list, hidden]) => {
        const toTemplateProjects = (items: typeof list) => items
          .filter((project) => project.id !== PERSONAL_PROJECT_ID)
          .map((project) => ({
            id: project.id,
            name: project.name,
            path:
              (
                project.sources.find((source) => source.isDefault) ??
                project.sources[0]
              )?.path ?? null,
            github: parseGithubRemote(project.gitRemoteUrl),
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        lastLoaded.projects = toTemplateProjects(list);
        // An older server (or the phone's Mac-off one) ignores `hidden` and answers with the visible list.
        const visibleIds = new Set(list.map((project) => project.id));
        lastLoaded.hiddenProjects = toTemplateProjects(hidden.filter((project) => !visibleIds.has(project.id)));
        if (cancelled) return;
        setProjects(lastLoaded.projects);
        setHiddenProjects(lastLoaded.hiddenProjects);
      },
      () => {
        lastLoaded.hiddenProjects = [];
        if (!cancelled) {
          setProjects([]);
          setHiddenProjects([]);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sdk]);
  const [loginVersion, refreshAgents] = useReducer(n => n + 1, 0);
  useCloudLoginFixed(refreshAgents, 0);
  useEffect(() => {
    window.addEventListener("focus", refreshAgents);
    return () => window.removeEventListener("focus", refreshAgents);
  }, []);
  const check = useCallback((cloud: boolean) => readyAgents(sdk, cloud, {}, () =>
    rpc.call("cloud_automations", { action: "experimental_agents" }) as Promise<{ connected: string[] }>), [rpc, sdk]);
  const [available, setAvailable] = useState<{ cloud?: Set<string>; local?: Set<string> }>({});
  useEffect(() => {
    let stale = false;
    void Promise.all([
      pausedCloud ? check(true).catch(() => undefined) : undefined,
      pausedLocal ? check(false).catch(() => undefined) : undefined,
    ]).then(([cloud, local]) => { if (!stale) setAvailable({ cloud, local }); });
    return () => { stale = true; };
  }, [pausedCloud, pausedLocal, check, planAsked, loginVersion]);

  const repair: LoopTemplatesState["repair"] = loop => {
    const cloud = "thread_id" in loop;
    const saved = cloud ? loop.agent : loop.execution.mode === "agent" ? loop.execution : null;
    const ready = cloud ? available.cloud : available.local;
    if (!ready || !saved?.providerId || loop.enabled) return;
    if (cloud ? !loop.new_thread || !loop.cron || loop.agents?.length || !loop.last_error?.includes("disconnected in Cloud")
      : loop.pause?.reason !== "sign_in" || loop.execution.mode !== "agent" || loop.execution.agents ||
        loop.execution.targetThreadId || loop.execution.environment.type !== "project-default" || loop.trigger.triggerType !== "schedule") return;
    // The failed login may still appear in the host's saved accounts.
    const alternatives = new Set(ready);
    alternatives.delete(saved.providerId);
    const pick = agentFor({ providerId: saved.providerId, model: saved.model ?? "", reasoningLevel: "high" }, alternatives, null);
    if (!pick) return;
    const projectId = cloud ? loop.project_id ?? loop.thread_id : loop.projectId;
    return {
      label: `Use ${providers.find(p => p.id === pick.providerId)?.displayName ?? pick.providerId}`,
      switchAgent: async () => {
        try {
          const agent = await offeredAgent(pick, providerId => sdk.providers.models({ providerId, projectId }));
          if (!(await check(cloud)).has(agent.providerId)) throw new Error("Agent disconnected. Check Settings → Agents.");
          if (cloud) {
            await rpc.call("cloud_automations", { action: "update", id: loop.id, enabled: true, experimental_template: true,
              harness: agent.providerId, model: agent.model, reasoning: agent.reasoningLevel });
            await firstRun(rpc.call("cloud_automations", { action: "run", id: loop.id }));
          } else {
            const route = { projectId, automationId: loop.id };
            const current = await rpc.call("automations_get", route);
            if ("problem" in current || current.enabled || current.pause?.reason !== "sign_in" || current.execution.mode !== "agent" ||
                JSON.stringify(current.execution) !== JSON.stringify(loop.execution))
              throw new Error("This loop changed. Check it before switching agents.");
            const permissionMode = templatePermission(providers, agent, current.execution.permissionMode);
            await rpc.call("automations_update", { ...route, agent: { ...agent, permissionMode, serviceTier: null } });
            await rpc.call("automations_resume", route);
            await firstRun(rpc.call("automations_run", route));
          }
          loopsChanged();
        } catch (error) {
          refreshAgents();
          toast.error(errorText(error));
        } finally {
          onAdded();
        }
      },
    };
  };

  const preview = useCallback<NonNullable<LoopTemplatesState["preview"]>>(
    async (batch, projectIds, target) => {
      const checks = new Map<boolean, Promise<Set<string>>>();
      const selections = await Promise.all(projectIds.map(async projectId => {
        const defaults = await sdk.projects.defaultExecutionOptions({ projectId });
        const models = batchModels(providerId => sdk.providers.models({ providerId, projectId }));
        const rows = await Promise.all(batch.map(async template => {
          const cloud = target === "cloud" && !template.localOnly;
          const ready = checks.get(cloud) ?? check(cloud);
          checks.set(cloud, ready);
          const agent = await templateAgents(template, await ready, defaults, models);
          const label = providers.find(p => p.id === agent.providerId)?.displayName ?? agent.providerId;
          const permissionMode = cloud ? "full" : templatePermission(providers, agent, defaults?.permissionMode);
          return [template.id, { agent, label, permissionMode }] as const;
        }));
        return [projectId, new Map(rows)] as const;
      }));
      const byProject = new Map(selections);
      return (template, project) => byProject.get(project)!.get(template.id)!;
    }, [check, sdk, providers],
  );

  const add = useCallback(async (
    batch: readonly LoopTemplate[], ids: string[], target: LoopTarget, shown?: Awaited<ReturnType<typeof preview>>,
  ) => {
    let saved = false;
    try {
      const choices = await preview(batch, ids, target);

      if (shown && ids.some(id => batch.some(t =>
        JSON.stringify(shown(t, id)) !== JSON.stringify(choices(t, id))))) {
        throw new Error("Connected agents changed. Check the selection and try again.");
      }
      // A repo added later runs on the schedule and priority of the template's other copies (newCopySettings). Both
      // lists are read now, not taken from the panel, which may be loading or older than an edit made elsewhere.
      // A list that can't be read counts as empty.
      const [local, cloud] = await Promise.all([
        rpc.call("automations_overview").then(o => o.automations.map(entry => entry.automation), () => []),
        rpc.call("cloud_automations", { action: "list" }).then(
          r => (r as { automations?: CloudLoopRow[] }).automations ?? [], () => []),
      ]);
      const settings = new Map(batch.map(template => [template.id, newCopySettings(template, {
        local, cloud, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      })]));
      const create = async (template: LoopTemplate, projectId: string) => {
        const { agent, permissionMode } = choices(template, projectId);
        const { cron, priority, timezone } = settings.get(template.id)!;
        if (target === "cloud" && !template.localOnly) {
          const { name, prompt, ifChanged, backoff, maxInterval, secrets } = template;
          const created = await rpc.call("cloud_template_add", {
            projectId, name, prompt, cron, priority, timezone, ...agent, ifChanged, backoff, maxInterval,
            ...(secrets ? { secrets: [...secrets] } : {}),
          });
          const id = cloudLoopId(created);
          saved = true;
          return firstRun(rpc.call("cloud_automations", { action: "run", id }));
        }
        const loop = localTemplateInput({ ...template, cron, priority }, agent, projectId, permissionMode, timezone);
        const created = await rpc.call("automations_create", loop);
        saved = true;
        return firstRun(rpc.call("automations_run", { projectId, automationId: created.id }));
      };
      const results = await Promise.allSettled(ids.flatMap(id => batch.map(template => create(template, id))));
      const failed = results.filter(r => r.status === "rejected");
      const added = results.length - failed.length;
      if (added) toast.success(added === 1 ? "Loop enabled. First run requested." : `Enabled ${added} loops. First runs requested.`);
      if (failed.length) throw new Error(`Couldn't start ${failed.length} loop${failed.length === 1 ? "" : "s"}. ${errorText(failed[0]!.reason)}`);
    } catch (error) {
      refreshAgents();
      showLoopError(errorText(error), () => navigate.openUrl("https://www.cloudroom.dev/billing?from=loops"));
      if (!saved) return false as const;
    } finally {
      onAdded();
    }
  }, [preview, rpc, navigate, onAdded]);
  const onAddProject = useCallback(() => {
    // Older apps (SDK < 0.6.55) lack this method.
    if (typeof navigate.experimental_openAddProject !== "function")
      toast.error("Use New project in the sidebar to add a project.");
    else if (!navigate.experimental_openAddProject())
      toast.error("Can't add a project: no machine is connected.");
  }, [navigate]);
  return {
    projects,
    hiddenProjects,
    catalog,
    preview,
    loginVersion,
    repair,
    onAdd: (template, ids, target, shown) => add([template], ids, target, shown),
    onAddMany: (batch, id, target, shown) => add(batch, [id], target, shown),
    freePlan: plan === "free",
    usage,
    onAddProject,
  };
}

function OverviewView({
  onOpenDetail,
  activeMode,
  onModeChange,
  openRoute,
  onCloseRoute,
}: {
  onOpenDetail: (route: DetailRoute, options?: { editing?: boolean }) => void;
  activeMode: AutomationCollectionMode;
  onModeChange: (mode: AutomationCollectionMode) => void;
  openRoute: DetailRoute | null;
  onCloseRoute: () => void;
}) {
  const navigate = useRoomNavigate();
  const sdk = useSdk();
  const { entries, error, refetch } = useOverview();
  const cloud = useCloudAutomations();
  const review = useReview();
  const mutations = useMutations();
  const [fixingKey, setFixingKey] = useState<string | null>(null);
  const reloadCloud = cloud.reload;
  const templates = useTemplates(
    useCallback(() => {
      refetch();
      void reloadCloud();
    }, [refetch, reloadCloud]),
    cloud.rows.some(loop => !loop.enabled && loop.last_error?.includes("disconnected in Cloud")),
    entries?.some(({ automation }) => !("problem" in automation) && automation.pause?.reason === "sign_in") ?? false,
  );

  const fixLoop = useCallback(
    (target: FixLoopTarget) => {
      if (fixingKey !== null) return;
      const knownProjects = new Set<string>([
        ...(entries ?? []).map((entry) => entry.project.id),
        ...(templates.projects ?? []).map((project) => project.id),
      ]);
      const projectId =
        target.projectId &&
        (target.projectId === PERSONAL_PROJECT_ID ||
          knownProjects.has(target.projectId))
          ? target.projectId
          : PERSONAL_PROJECT_ID;
      setFixingKey(target.key);
      void sdk.threads
        .spawn({
          projectId,
          executionTarget: "local",
          environment: { type: "project-default" },
          title: `Fix: ${target.name}`,
          prompt: buildFixLoopPrompt(target),
        })
        .then(
          (thread) => {
            onCloseRoute();
            navigate.toThread(thread.id);
          },
          (spawnError: unknown) => {
            toast.error(`Couldn't start fix thread: ${errorText(spawnError)}`);
          },
        )
        .finally(() => {
          setFixingKey((current) => (current === target.key ? null : current));
        });
    },
    [entries, fixingKey, navigate, onCloseRoute, sdk, templates.projects],
  );

  const changeEnabled = useCallback(
    async (enabled: boolean, route: DetailRoute) => {
      const method = enabled ? "resume" : "pause";
      try {
        await mutations[method](route);
      } catch (rpcError: unknown) {
        toast.error(`Failed to ${method} loop: ${errorText(rpcError)}`);
      }
    },
    [mutations],
  );

  const changePriority = useCallback(
    async (route: DetailRoute, priority: number) => {
      try {
        await mutations.setPriority(route, priority);
      } catch (rpcError: unknown) {
        toast.error(`Couldn't change the priority: ${errorText(rpcError)}`);
        throw rpcError;
      }
      refetch();
    },
    [mutations, refetch],
  );

  const createViaChat = useCallback(
    (prompt?: string) => {
      navigate.toCompose({
        focusPrompt: true,
        initialPrompt: prompt ?? CREATE_AUTOMATION_PROMPT,
      });
    },
    [navigate],
  );

  return (
    <AutomationOverviewView
      entries={entries}
      error={error}
      onRetry={refetch}
      onOpenDetail={onOpenDetail}
      onEnabledChange={changeEnabled}
      onPriorityChange={changePriority}
      onFixLoop={fixLoop}
      fixingKey={fixingKey}
      onCreateViaChat={createViaChat}
      activeMode={activeMode}
      onModeChange={onModeChange}
      cloud={cloud}
      review={review}
      templates={templates}
      localDialog={
        openRoute === null
          ? undefined
          : {
              projectId: openRoute.projectId,
              automationId: openRoute.automationId,
              render: (priority, onPriorityChange, context) => (
                <LocalLoopDialog
                  key={openRoute.automationId}
                  route={openRoute}
                  context={context}
                  priority={priority}
                  onPriorityChange={onPriorityChange}
                  onFixLoop={fixLoop}
                  fixingKey={fixingKey}
                  onClose={onCloseRoute}
                />
              ),
            }
      }
    />
  );
}

const PERMISSION_LABELS: Record<string, string> = {
  auto: "Auto",
  "accept-edits": "Accept edits",
  full: "Full access",
};

function localLoop(automation: AutomationResponse): LoopDialogLoop {
  const { execution, trigger } = automation;
  const agent = execution.mode === "agent";
  return {
    name: automation.name,
    enabled: automation.enabled,
    cloud: false,
    nextRunAt: automation.nextRunAt,
    runs: automation.runCount,
    ...(agent ? { prompt: execution.prompt } : {}),
    cron: trigger.triggerType === "schedule" ? trigger.cron : null,
    intervalSeconds:
      trigger.triggerType === "interval" ? trigger.intervalSeconds : null,
    allowIntervals: execution.mode === "script",
    timezone: trigger.triggerType === "schedule" ? trigger.timezone : "UTC",
    webhook: trigger.triggerType === "webhook",
    agent: agent
      ? {
          providerId: execution.providerId,
          model: execution.model,
          reasoningLevel: execution.reasoningLevel,
          ...(execution.serviceTier ? { serviceTier: execution.serviceTier } : {}),
        }
      : null,
    ...(agent && execution.agents
      ? {
          agents: execution.agents.map((each) => ({
            providerId: each.providerId,
            model: each.model,
            reasoningLevel: each.reasoningLevel ?? "medium",
            ...(each.serviceTier ? { serviceTier: each.serviceTier } : {}),
          })),
        }
      : {}),
    agentEditable: true,
    agentsEditable: !agent || execution.targetThreadId === undefined,
    ...(agent
      ? { agentRouting: providerModelRouting(execution.environment) }
      : {}),
    ...(agent &&
    !execution.agents &&
    (execution.targetThreadId === undefined ||
      trigger.triggerType === "schedule" ||
      trigger.triggerType === "interval")
      ? { fallback: execution.fallback !== false }
      : {}),
    runsOn: agent
      ? `${
          execution.targetThreadId !== undefined
            ? "Existing thread"
            : automationEnvironmentLabel(execution)
        } · ${PERMISSION_LABELS[execution.permissionMode] ?? execution.permissionMode}`
      : "Local · script",
    secrets: { fixed: `Everything on this ${COMPUTER}` },
    ...(agent ? { usageKey: { automationId: automation.id } } : {}),
    ...(agent && execution.ifChanged
      ? { ifChanged: execution.ifChanged.branch ?? true }
      : {}),
    ...(agent && execution.backoff
      ? { backoff: { maxMs: execution.backoff.maxMs, streak: execution.backoff.streak ?? 0 } }
      : {}),
    paused: failurePause(
      {
        enabled: automation.enabled,
        lastError: automation.lastError,
        at: automation.updatedAt,
        pause: automation.pause ?? null,
      },
      Date.now(),
    ),
    ...(automation.waitingReason ? { waiting: automation.waitingReason } : {}),
  };
}

function LocalLoopDialog({
  route,
  context,
  priority,
  onPriorityChange,
  onFixLoop,
  fixingKey,
  onClose,
}: {
  route: DetailRoute;
  context: LoopDialogContext;
  priority: Priority;
  onPriorityChange: (priority: Priority) => void;
  onFixLoop: (target: FixLoopTarget) => void;
  fixingKey: string | null;
  onClose: () => void;
}) {
  const rpc = useRpc<typeof automationRpcContract>();
  const navigate = useRoomNavigate();
  const { automation, error, refetch } = useAutomation(route);
  const ownRuns = useRuns(route);
  const mutations = useMutations();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const readable =
    automation !== null && !("problem" in automation) ? automation : null;
  const loop = useMemo(
    () => (readable === null ? null : localLoop(readable)),
    [readable],
  );
  const dialogRuns = useMemo(() => {
    const byId = new Map((ownRuns ?? []).map((run) => [run.id, run]));
    if (context.runs?.length) {
      return context.runs.map((item) => {
        if (item.threadId !== null || !item.id.startsWith("run:")) return item;
        const raw = byId.get(item.id.slice(4));
        if (!raw) return item;
        return {
          ...item,
          text: raw.error ?? item.text,
          output: raw.output,
          error: raw.error,
        };
      });
    }
    return ownRuns ? ownRuns.flatMap(localRun) : context.runs;
  }, [context.runs, ownRuns]);

  useEffect(() => stopRunThread, []);

  const runAction = (method: "pause" | "resume" | "run") =>
    mutations[method](route).then(
      (result) => {
        if (method !== "run") return;
        toast.success("Run started");
        // Run now puts the user in the run's thread once it has one.
        const runId = (result as { run?: { id?: string } }).run?.id;
        if (runId)
          void openRunThread(
            () =>
              rpc
                .call("automations_runs", route)
                .then((value) => {
                  const run = (value as AutomationRunListResponse).runs.find(
                    (each) => each.id === runId,
                  );
                  // A run that ended with no thread opens nothing.
                  if (run?.threadId) return run.threadId;
                  return run && run.status !== "running" ? false : null;
                }),
            navigate.toThread,
          );
      },
      (rpcError: unknown) =>
        toast.error(`Failed to ${method} loop: ${errorText(rpcError)}`),
    );

  const save = async (changes: LoopDialogChanges) => {
    if (readable === null) return false;
    const agent: AgentExecutionUpdate = {};
    if (changes.prompt !== undefined) agent.prompt = changes.prompt;
    if (changes.fallback !== undefined) agent.fallback = changes.fallback;
    if (changes.agent !== undefined) {
      agent.providerId = changes.agent.providerId;
      agent.model = changes.agent.model;
      agent.reasoningLevel = changes.agent.reasoningLevel;
      agent.serviceTier = changes.agent.serviceTier ?? null;
    }
    if (changes.agents !== undefined)
      agent.agents = changes.agents.map((each) => ({
        providerId: each.providerId,
        model: each.model,
        ...(each.reasoningLevel ? { reasoningLevel: each.reasoningLevel } : {}),
        ...(each.serviceTier && each.serviceTier !== "default"
          ? { serviceTier: each.serviceTier }
          : {}),
      }));
    try {
      await rpc.call("automations_update", {
        ...route,
        ...(Object.keys(agent).length > 0 ? { agent } : {}),
        ...(changes.intervalSeconds !== undefined
          ? {
              trigger: {
                triggerType: "interval" as const,
                intervalSeconds: changes.intervalSeconds,
              },
            }
          : changes.cron !== undefined &&
              (readable.trigger.triggerType === "schedule" ||
                readable.trigger.triggerType === "interval")
            ? {
                trigger: {
                  triggerType: "schedule" as const,
                  cron: changes.cron,
                  timezone:
                    readable.trigger.triggerType === "schedule"
                      ? readable.trigger.timezone
                      : Intl.DateTimeFormat().resolvedOptions().timeZone,
                },
              }
            : {}),
      });
      toast.success("Saved");
      refetch();
      return true;
    } catch (rpcError: unknown) {
      toast.error(`Failed to update loop: ${errorText(rpcError)}`);
      return false;
    }
  };

  const confirmDelete = () => {
    setDeleting(true);
    mutations
      .delete(route)
      .then(
        () => {
          toast.success("Loop deleted");
          setDeleteOpen(false);
          onClose();
        },
        (rpcError: unknown) =>
          toast.error(`Failed to delete loop: ${errorText(rpcError)}`),
      )
      .finally(() => setDeleting(false));
  };

  const deleteDialog = (
    <DeleteAutomationDialog
      open={deleteOpen}
      onOpenChange={setDeleteOpen}
      name={automation?.name ?? "this loop"}
      pending={deleting}
      onConfirm={confirmDelete}
      onCancel={() => setDeleteOpen(false)}
    />
  );

  if (error !== null) {
    return (
      <LoopStatusDialog
        title="Couldn't load this loop"
        message={error}
        onClose={onClose}
      >
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
        <Button type="button" onClick={refetch}>
          Retry
        </Button>
      </LoopStatusDialog>
    );
  }
  if (automation !== null && "problem" in automation) {
    return (
      <>
        <LoopStatusDialog
          title={automation.name}
          message="The stored loop configuration cannot be read."
          onClose={onClose}
        >
          <Button
            type="button"
            variant="destructive"
            disabled={deleting}
            onClick={() => setDeleteOpen(true)}
          >
            Delete loop
          </Button>
        </LoopStatusDialog>
        {deleteDialog}
      </>
    );
  }
  if (readable === null || loop === null) {
    return (
      <DelayedLoading>
        <LoopStatusDialog
          title="Loading loop…"
          message="One moment."
          onClose={onClose}
        />
      </DelayedLoading>
    );
  }

  return (
    <>
      <LoopDialog
        loop={loop}
        context={{
          ...context,
          runs: dialogRuns,
        }}
        priority={priority}
        onPriorityChange={onPriorityChange}
        onEnabledChange={(enabled) => void runAction(enabled ? "resume" : "pause")}
        onRun={() => void runAction("run")}
        {...(loop.paused
          ? {
              onFix: () =>
                onFixLoop({
                  key: `local:${readable.id}`,
                  id: readable.id,
                  name: readable.name,
                  cloud: false,
                  projectId: readable.projectId,
                  reason: loop.paused!.reason,
                }),
              fixing: fixingKey === `local:${readable.id}`,
            }
          : {})}
        onDelete={() => setDeleteOpen(true)}
        onSave={save}
        onClose={onClose}
        {...(readable.execution.mode === "script"
          ? {
              script: (
                <ScriptAutomationDefinition execution={readable.execution} />
              ),
            }
          : {})}
      />
      {deleteDialog}
    </>
  );
}

function LoopStatusDialog({
  title,
  message,
  onClose,
  children,
}: {
  title: string;
  message: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{message}</DialogDescription>
        </DialogHeader>
        {children ? <DialogFooter>{children}</DialogFooter> : null}
      </DialogContent>
    </Dialog>
  );
}

function AutomationsPageFrame({
  fill,
  children,
}: {
  fill: boolean;
  children: ReactNode;
}) {
  return (
    // The Loops page renders at 90% on desktop, a step less zoomed in than the rest of the app.
    <div className="loops-page h-full min-h-0 flex-1 overflow-y-auto md:[zoom:0.9]">
      <div
        className={cn(
          "mx-auto box-border min-h-full w-full max-w-5xl px-4 pb-4 pt-3 md:px-10 md:pt-4",
          fill && "h-full",
        )}
      >
        {children}
      </div>
    </div>
  );
}

function AutomationsPanel({ subPath }: PluginNavPanelProps) {
  const navigate = useRoomNavigate();
  const parsedRoute = useMemo(() => parseSubPath(subPath), [subPath]);
  const collectionMode: AutomationCollectionMode =
    subPath === "review" || subPath === "templates" || subPath === "scans"
      ? subPath
      : subPath === "browse"
        ? "templates"
        : "installed";
  const openDetail = useCallback(
    (next: DetailRoute, options?: { editing?: boolean }) => {
      navigate.toPluginPanel(PANEL_PATH, {
        subPath: `${next.projectId}/${next.automationId}${
          options?.editing ? "/edit" : ""
        }`,
      });
    },
    [navigate],
  );
  const backToList = useCallback(() => {
    navigate.toPluginPanel(PANEL_PATH, { subPath: "" });
  }, [navigate]);
  const changeCollectionMode = useCallback(
    (mode: AutomationCollectionMode) => {
      navigate.toPluginPanel(PANEL_PATH, {
        subPath: mode === "installed" ? "" : mode,
      });
    },
    [navigate],
  );
  return (
    <AutomationsPageFrame fill>
      <OverviewView
        onOpenDetail={openDetail}
        activeMode={collectionMode}
        onModeChange={changeCollectionMode}
        openRoute={parsedRoute?.route ?? null}
        onCloseRoute={backToList}
      />
    </AutomationsPageFrame>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "automations",
    title: "Loops",
    icon: "Repeat",
    path: PANEL_PATH,
    component: AutomationsPanel,
    experimental_sidebarLabel: PausedLoopsLabel,
  });
  app.slots.experimental_appOverlay({ id: "scan-card", component: ScanCard });
});
