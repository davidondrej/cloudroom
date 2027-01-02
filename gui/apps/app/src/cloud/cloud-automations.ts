import { COMPUTER, PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import {
  BUNDLED_LOOP_TEMPLATES_CATALOG,
  parseLoopTemplatesCatalog,
  type LoopTemplatesCatalog,
} from "room-plugin-automations/templates";
import { cloudWakes, type CloudWakeRow } from "room-plugin-automations/wake-events";
import { cloudApi, type CloudThreadSummary } from "./cloud-api";

type Json = Record<string, unknown>;

const REVIEW_STORAGE_KEY = "cloudroom:mac-off-review-v1";
const TEMPLATES_STORAGE_KEY = "cloudroom:loop-templates-v1";
const TEMPLATES_FEED_URL = "https://www.cloudroom.dev/loops/templates.json";
const TEMPLATES_CACHE_MS = 60_000;
const REVIEW_MAX_ENTRIES = 500;
const LIST_CACHE_MS = 60_000;
const QUIET_AFTER_MS = 7 * 86_400_000;
const REPORT_MAX = 400;
const CLOUD_PAUSE_RE =
  /^Paused after (\d+) failed runs\.\s*(?:Last error: |The last run failed: )?/u;
const CLOUD_RUN_TITLES = new Set(["Automation run", "Loop run"]);

interface CloudLoopRow extends CloudWakeRow {
  project_id?: string | null;
  new_thread?: boolean;
  last_run_at?: string | null;
  last_error?: string | null;
  created_at: string;
  agent?: {
    provider?: string | null;
    model?: string | null;
    reasoning?: string | null;
  } | null;
  agents?: Array<{
    provider?: string | null;
    model?: string | null;
    reasoning?: string | null;
  }> | null;
}

interface ReviewRunRow {
  id: string;
  automation_id: string | null;
  thread_id: string | null;
  started_at: string;
  ended_at: string | null;
  outcome: "done" | "acted" | "needs_you" | "failed" | null;
  reason: string | null;
  thread_title: string | null;
  thread_state: string | null;
  turn_state: string | null;
  project_id: string | null;
  project_name: string | null;
}

interface CloudAutomationsDeps {
  getThreadSummary: (threadId: string) => CloudThreadSummary | undefined;
  getProjectName: (projectId: string) => string | null;
}

const ok = (result: unknown) =>
  new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const rpcError = (code: string, message: string, status = 422) =>
  new Response(JSON.stringify({ ok: false, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });

function loadReviewedMap(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(REVIEW_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveReviewedMap(map: Record<string, number>): void {
  try {
    const entries = Object.entries(map);
    const trimmed =
      entries.length > REVIEW_MAX_ENTRIES
        ? Object.fromEntries(
            entries.sort((a, b) => b[1] - a[1]).slice(0, REVIEW_MAX_ENTRIES),
          )
        : map;
    window.localStorage.setItem(REVIEW_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage errors (private mode / quota).
  }
}

function clip(text: string | null | undefined): string | null {
  const value = text?.trim();
  if (!value) return null;
  return value.length > REPORT_MAX ? `${value.slice(0, REPORT_MAX - 1)}…` : value;
}

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toAgentSummary(
  agent: {
    provider?: string | null;
    model?: string | null;
    reasoning?: string | null;
  } | null | undefined,
) {
  if (!agent) return null;
  return {
    providerId: agent.provider ?? null,
    model: agent.model ?? null,
    reasoningLevel: agent.reasoning ?? null,
  };
}

/** Handles Automations plugin RPCs in Mac-off mode over `/__cloud/automations`. */
export class CloudAutomations {
  private cachedList: { at: number; data: { automations: CloudLoopRow[] } } | null =
    null;
  private cachedTemplates: { at: number; catalog: LoopTemplatesCatalog } | null =
    null;
  private templatesRefresh: Promise<LoopTemplatesCatalog> | null = null;

  private loadStoredTemplates(): LoopTemplatesCatalog {
    if (this.cachedTemplates) return this.cachedTemplates.catalog;
    try {
      const raw = window.localStorage.getItem(TEMPLATES_STORAGE_KEY);
      const parsed = raw ? parseLoopTemplatesCatalog(JSON.parse(raw)) : null;
      const catalog = parsed ?? BUNDLED_LOOP_TEMPLATES_CATALOG;
      this.cachedTemplates = { at: 0, catalog };
      return catalog;
    } catch {
      this.cachedTemplates = { at: 0, catalog: BUNDLED_LOOP_TEMPLATES_CATALOG };
      return BUNDLED_LOOP_TEMPLATES_CATALOG;
    }
  }

  private refreshTemplates(): Promise<LoopTemplatesCatalog> {
    if (this.templatesRefresh) return this.templatesRefresh;
    const run = (async () => {
      let result = this.loadStoredTemplates();
      try {
        const res = await fetch(TEMPLATES_FEED_URL);
        if (res.ok) {
          const parsed = parseLoopTemplatesCatalog(await res.json());
          if (parsed) {
            result = parsed;
            try {
              window.localStorage.setItem(TEMPLATES_STORAGE_KEY, JSON.stringify(parsed));
            } catch {
              // Ignore storage errors (private mode / quota).
            }
          }
        }
      } catch {
        // Keep stored/bundled catalog on network errors.
      } finally {
        this.cachedTemplates = { at: Date.now(), catalog: result };
        this.templatesRefresh = null;
      }
      return result;
    })();
    this.templatesRefresh = run;
    return run;
  }

  private async getTemplatesCatalog(refresh: boolean): Promise<{
    catalog: LoopTemplatesCatalog;
    refreshing: boolean;
  }> {
    const current = this.loadStoredTemplates();
    const stale =
      !this.cachedTemplates?.at ||
      Date.now() - this.cachedTemplates.at >= TEMPLATES_CACHE_MS;
    if (!stale && !this.templatesRefresh) {
      return { catalog: current, refreshing: false };
    }
    const pending = this.refreshTemplates();
    if (refresh) return { catalog: await pending, refreshing: false };
    void pending;
    return { catalog: current, refreshing: true };
  }

  constructor(private readonly deps: CloudAutomationsDeps) {}

  private invalidateList(): void {
    this.cachedList = null;
  }

  private async fetchList(fresh = false): Promise<{ automations: CloudLoopRow[] }> {
    const now = Date.now();
    if (!fresh && this.cachedList && now - this.cachedList.at < LIST_CACHE_MS) {
      return this.cachedList.data;
    }
    const raw = await cloudApi.automations<{ automations?: CloudLoopRow[] }>({
      action: "list",
    });
    const data = { automations: Array.isArray(raw.automations) ? raw.automations : [] };
    this.cachedList = { at: now, data };
    return data;
  }

  private enrichList(raw: Record<string, unknown>): Record<string, unknown> {
    const list = Array.isArray(raw.automations)
      ? (raw.automations as CloudLoopRow[])
      : [];
    return {
      ...raw,
      automations: list.filter((loop) => loop.kind !== "wake").map((loop) => {
        const home = loop.thread_id.startsWith("proj_") ? loop.thread_id : null;
        const summary = home ? undefined : this.deps.getThreadSummary(loop.thread_id);
        // With the computer off a shared child's thread_id only identifies its parent.
        const threadAgent = summary && !loop.session_id?.startsWith("cr_child_")
          ? {
              providerId: summary.harness ?? null,
              model: summary.model ?? null,
              reasoningLevel: summary.reasoning ?? null,
            }
          : null;
        return {
          ...loop,
          project_id: home ?? summary?.project_id ?? loop.project_id ?? null,
          ...(loop.agents?.length
            ? { agents: loop.agents.map((a) => toAgentSummary(a)) }
            : {}),
          agent: loop.agent ? toAgentSummary(loop.agent) : threadAgent,
        };
      }),
    };
  }

  private async buildPausedLoops(
    input: Json,
  ): Promise<{ loops?: unknown[]; threads: Record<string, string> }> {
    const now = Date.now();
    const { automations } = await this.fetchList(input.fresh === true).catch(
      () => ({ automations: [] as CloudLoopRow[] }),
    );
    const open = new Set(
      Array.isArray(input.threads)
        ? input.threads.filter((id): id is string => typeof id === "string")
        : [],
    );
    const wokenByThread = new Map<string, Set<string>>();
    for (const loop of automations) {
      if (
        loop.new_thread ||
        loop.thread_id.startsWith("proj_") ||
        loop.run_at ||
        (loop.session_id && !loop.session_thread_id)
      ) {
        continue;
      }
      const targetId = loop.session_thread_id ?? loop.thread_id;
      if (!open.has(targetId)) continue;
      const names = wokenByThread.get(targetId) ?? new Set<string>();
      names.add(loop.name);
      wokenByThread.set(targetId, names);
    }
    const threads = Object.fromEntries(
      [...wokenByThread].map(([threadId, names]) => [
        threadId,
        `Woken by loop${names.size > 1 ? "s" : ""}: ${[...names].join(", ")}`,
      ]),
    );
    if (input.iconsOnly === true) return { threads };
    const loops = automations
      .flatMap((loop) => {
        if (loop.enabled || !loop.last_error) return [];
        const at = parseMs(loop.last_run_at ?? loop.created_at);
        if (!(now - at < QUIET_AFTER_MS)) return [];
        const match = CLOUD_PAUSE_RE.exec(loop.last_error);
        if (!match) return [];
        return [
          {
            key: `cloud:${loop.id}:${at}`,
            kind: "cloud" as const,
            id: loop.id,
            projectId: loop.project_id ?? null,
            name: loop.name,
            failures: Number(match[1]),
            reason: loop.last_error.slice(match[0].length),
            at,
          },
        ];
      })
      .sort((a, b) => b.at - a.at);
    return { loops, threads };
  }

  private async buildReview(): Promise<{ items: unknown[]; toReview: number }> {
    const raw = await cloudApi.automations<{
      automations?: CloudLoopRow[];
      runs?: ReviewRunRow[];
    }>({ action: "review" });
    const loops = Array.isArray(raw.automations) ? raw.automations : [];
    const runs = Array.isArray(raw.runs) ? raw.runs : [];
    const loopById = new Map(loops.map((loop) => [loop.id, loop]));
    const reviewed = loadReviewedMap();
    const items: Array<{
      id: string;
      at: number;
      loop: {
        id: string | null;
        name: string;
        projectId: string;
        projectName: string;
        cloud: boolean;
      };
      status: "running" | "needs-you" | "done" | "failed";
      title: string;
      report: string | null;
      threadId: string | null;
      reviewedAt: number | null;
    }> = [];

    const resolveProject = (
      projectId: string | null | undefined,
      projectName: string | null | undefined,
    ) => {
      const pid = projectId || PERSONAL_PROJECT_ID;
      return {
        projectId: pid,
        projectName:
          projectName ||
          this.deps.getProjectName(pid) ||
          (pid === PERSONAL_PROJECT_ID ? "Personal" : "Project"),
      };
    };

    for (const run of runs) {
      if (run.thread_state === "deleted") continue;
      const loop = run.automation_id
        ? loopById.get(run.automation_id)
        : undefined;
      const threadId = run.thread_id ?? null;
      const summary = threadId ? this.deps.getThreadSummary(threadId) : undefined;
      const { projectId, projectName } = resolveProject(
        run.project_id ?? summary?.project_id ?? loop?.project_id,
        run.project_name ?? summary?.project_name,
      );
      let status: "running" | "needs-you" | "done" | "failed";
      if (run.outcome === "failed" || run.turn_state === "error") {
        status = "failed";
      } else if (run.outcome === "needs_you") {
        status = "needs-you";
      } else if (run.outcome === "done" || run.outcome === "acted") {
        status = "done";
      } else if (
        (run.thread_state === "awake" && run.turn_state === "working") ||
        (run.ended_at === null && !run.thread_state)
      ) {
        status = "running";
      } else if (run.thread_state === "archived") {
        status = "done";
      } else if (threadId) {
        status = "needs-you";
      } else {
        status = "done";
      }
      const rawTitle = run.thread_title ?? summary?.title ?? null;
      const title =
        rawTitle && !CLOUD_RUN_TITLES.has(rawTitle)
          ? rawTitle
          : loop?.name ?? "Loop run";
      // Key by run request ID so multiple runs in the same thread keep independent review marks.
      const id = `cloud-run:${run.id}`;
      const at = parseMs(run.ended_at ?? run.started_at);
      items.push({
        id,
        at,
        loop: {
          id: run.automation_id,
          name: loop?.name ?? "Cloud loop",
          projectId,
          projectName,
          cloud: true,
        },
        status,
        title,
        report: clip(run.reason),
        threadId,
        reviewedAt: reviewed[id] ?? null,
      });
    }

    items.sort((a, b) => b.at - a.at);
    // Match desktop review count rules: every unreviewed non-running item counts toward toReview.
    const toReview = items.filter(
      (item) => item.reviewedAt === null && item.status !== "running",
    ).length;
    return { items, toReview };
  }

  async handleRpc(method: string, rawInput: unknown): Promise<Response> {
    const input =
      rawInput !== null && typeof rawInput === "object" && !Array.isArray(rawInput)
        ? (rawInput as Json)
        : {};
    // The computer keeps which loops follow the user (plugins/automations/src/my-time.ts). While it's off, they get this zone.
    if (input.timezone === "mine")
      input.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    try {
      if (method === "automations_overview") {
        return ok({ automations: [] });
      }
      if (method === "cloud_automations") {
        const action = typeof input.action === "string" ? input.action : "";
        // Also after an error: a Resume that failed again changed the loop before it answered.
        const result = await cloudApi.automations(input).finally(() => {
          if (action !== "list" && action !== "experimental_agents") this.invalidateList();
        });
        return ok(action === "list" ? this.enrichList(result) : result);
      }
      if (method === "cloud_keys") {
        const result = await cloudApi.automations<{ names?: string[] }>({
          action: "loop_keys",
          id: input.id,
        });
        if (!Array.isArray(result.names))
          throw new Error("API keys are unavailable.");
        return ok({ names: result.names });
      }
      if (method === "wake_events") {
        const thread = String(input.threadId);
        const { automations = [] } = await cloudApi.automations<{ automations?: CloudLoopRow[] }>({ action: "list", thread });
        return ok(cloudWakes(automations, thread));
      }
      if (method === "paused_loops") {
        return ok(await this.buildPausedLoops(input));
      }
      if (method === "automations_review") {
        return ok(await this.buildReview());
      }
      if (method === "automations_review_mark") {
        const itemIds = Array.isArray(input.itemIds)
          ? input.itemIds.filter((id): id is string => typeof id === "string")
          : [];
        const reviewed = input.reviewed === true;
        const map = loadReviewedMap();
        const now = Date.now();
        for (const id of itemIds) {
          if (reviewed) map[id] = now;
          else delete map[id];
        }
        saveReviewedMap(map);
        return ok({ ok: true });
      }
      if (method === "templates_catalog") {
        return ok(await this.getTemplatesCatalog(input.refresh === true));
      }
      if (method === "cloud_template_add") {
        this.invalidateList();
        const rawAgents = Array.isArray(input.agents)
          ? input.agents.filter(
              (a): a is { providerId: string; model: string; reasoningLevel?: string } =>
                Boolean(a && typeof a === "object" && "providerId" in a && "model" in a),
            )
          : [];
        const agentFields = rawAgents.length
          ? {
              agents: rawAgents.map((agent) => ({
                harness: agent.providerId,
                model: agent.model,
                ...(agent.reasoningLevel ? { reasoning: agent.reasoningLevel } : {}),
              })),
            }
          : {
              harness: input.providerId,
              model: input.model,
              reasoning: input.reasoningLevel,
            };
        const result = await cloudApi.automations({
          action: "create", experimental_template: true,
          project: input.projectId,
          name: input.name,
          prompt: input.prompt,
          cron: input.cron,
          timezone: input.timezone,
          ...agentFields,
          priority: input.priority,
          ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
          ...(input.ifChanged !== undefined ? { if_changed: input.ifChanged } : {}),
          ...(input.backoff ? { backoff: true } : {}),
          ...(input.backoff && input.maxInterval ? { max_interval: input.maxInterval } : {}),
        });
        return ok(result);
      }
      if (method === "automations_usage") return ok(null);
      if (method === "templates_usage") return ok({});
      if (method === "account_plan") return ok({ plan: null });
      if (method === "scans_state") {
        const none = { thread: null, running: false, used: false };
        return ok({ workflow: none, cyber: none });
      }
      if (method === "scans_card") return ok({ show: false });
      if (
        method === "plan_loops" ||
        method === "plan_loops_event" ||
        method === "scans_upgrade_clicked"
      ) {
        return ok(null);
      }
      return rpcError(
        "needs_mac",
        `Local loops need your ${COMPUTER}. Use Cloud loops while your ${COMPUTER} is off.`,
        422,
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Cloud loops request failed.";
      return rpcError("cloud_error", message, 502);
    }
  }
}
