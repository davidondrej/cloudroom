import {
  automationListResponseSchema,
  automationReadResultSchema,
  automationResponseSchema,
  automationRunListResponseSchema,
  automationRunRpcResponseSchema,
  automationRunsInputSchema,
  automationsOverviewResponseSchema,
  type AutomationAgentSummary,
  createAutomationInputSchema,
  linkThreadInputSchema,
  listAutomationsInputSchema,
  loopAgentSchema,
  loopPrioritySchema,
  MAX_LOOP_AGENTS,
  projectAutomationInputSchema,
  reasoningLevelSchema,
  reviewMarkInputSchema,
  reviewResponseSchema,
  runAutomationInputSchema,
  updateAutomationInputSchema,
} from "./rpc-types.js";
import { z } from "zod";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import type { AutomationService } from "./service.js";
import {
  getStartingRun,
  hasTargetAutomation,
  isAutomationSpawnedThread,
  listRunningAutomationRunsByThread,
  listWaitingWakes,
  type Db,
} from "./data.js";
import type { TrackScan } from "./rpc-types.js";
import { cloudLoopUsage, localLoopUsage, templateUsage } from "./usage.js";
import { enablePlanLoops, planLoops, planLoopsEnableInputSchema, planLoopsEnableOutputSchema, planLoopsEventInputSchema, planLoopsEvent, planLoopsInputSchema, planLoopsSchema, type PlanLoopsDeps } from "./plan-loops.js";
import { agentSessions, agentSessionsSchema } from "./agent-sessions.js";
import { cheapScanPlanSchema, readCheapScanPlan } from "./scan-plan.js";
import { bundledTemplatesCatalog, type TemplatesCatalogReader } from "./templates-catalog.js";
import { offeredAgent } from "../templates.js";
import { readyAgents, UNCENSORED_DEEPSEEK_1214 } from "../lib/template-agents.js";
import { cloudWakes, wakeText, type CloudWakeRow } from "../wake-events.js";
import {
  dropLiftedLimits,
  forgetCloud,
  loopThreads,
  newestLoopAt,
  pausedCloud,
  pausedLocal,
  pausedLoopSchema,
} from "./paused.js";

const cloudAutomationInputSchema = z
  .object({
    // "history": a Jev loop's runs for its dialog; they start no thread, so Review has none of them.
    action: z.enum(["list", "create", "update", "run", "delete", "hook", "settings", "history", "experimental_agents"]),
  })
  .passthrough();

const loopUsageInputSchema = z
  .object({
    automationId: z.string().min(1).optional(),
    cloudId: z.string().min(1).optional(),
    crons: z.array(z.string().min(1).max(120)).min(1).max(20),
  })
  .strict();

const cloudTemplateInputSchema = z
  .object({
    projectId: z.string().min(1),
    name: z.string().min(1),
    prompt: z.string().min(1),
    cron: z.string().min(1),
    timezone: z.string().min(1),
    providerId: z.string().min(1),
    model: z.string().min(1),
    reasoningLevel: reasoningLevelSchema,
    priority: loopPrioritySchema,
    secrets: z.array(z.string().min(1)).optional(),
    agents: z.array(loopAgentSchema).min(2).max(MAX_LOOP_AGENTS).optional(),
    ifChanged: z.union([z.literal(true), z.string().min(1).max(200)]).optional(),
    backoff: z.literal(true).optional(),
    maxInterval: z.string().min(1).max(40).optional(),
  })
  .strict();

const templatesCatalogOutputSchema = z
  .object({
    catalog: z
      .object({
        version: z.literal(1),
        categories: z
          .array(
            z.object({ id: z.string(), label: z.string(), icon: z.string(), color: z.string() }).strict(),
          )
          .readonly(),
        collections: z
          .object({
            starter: z.array(z.string()).readonly(),
            featured: z.array(z.string()).readonly(),
            essential: z.array(z.string()).readonly(),
            planPopup: z.array(z.string()).readonly(),
          })
          .strict(),
        templates: z
          .array(
            z
              .object({
                id: z.string(),
                name: z.string(),
                description: z.string(),
                category: z.string(),
                priority: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
                icon: z.string(),
                cron: z.string(),
                providerId: z.string(),
                model: z.string(),
                reasoningLevel: reasoningLevelSchema,
                prompt: z.string(),
                badge: z.string().optional(),
                previousNames: z.array(z.string()).readonly().optional(),
                tokensPerRun: z.number().optional(),
                localOnly: z.literal(true).optional(),
                secrets: z.array(z.string()).readonly().optional(),
                agents: z.array(loopAgentSchema).readonly().optional(),
                ifChanged: z.union([z.literal(true), z.string()]).optional(),
                backoff: z.literal(true).optional(),
                maxInterval: z.string().optional(),
                minAppVersion: z.string().optional(),
              })
              .strict(),
          )
          .readonly(),
      })
      .strict(),
    refreshing: z.boolean(),
  })
  .strict();

/** Which scan to start; null is the Workflow scan (older apps send null). */
/** `source`: the one-click scans under the new-thread box. The Scans tab sends none. */
const scanSourceSchema = z.literal("new_thread").optional();
const scanKindSchema = z.enum(["workflow", "cyber"]);
const scanStartInputSchema = z.object({ kind: scanKindSchema, source: scanSourceSchema }).strict().nullable();
/** Per kind: the last scan thread started on this computer, if it still exists, whether it is still running,
 *  and whether one ever started here. */
const scanStateSchema = z.object({ thread: z.string().nullable(), running: z.boolean(), used: z.boolean() }).strict();

export const automationRpcContract = defineRpcContract({
  running_in_thread: { input: z.object({ threadId: z.string() }), output: z.boolean() },
  loop_grant: {
    input: z.object({
      threadId: z.string(),
      route: z.enum(["report", "archive"]),
    }),
    output: z.boolean(),
  },
  automations_overview: {
    input: z.null(),
    output: automationsOverviewResponseSchema,
  },
  automations_list: {
    input: listAutomationsInputSchema,
    output: automationListResponseSchema,
  },
  automations_get: {
    input: projectAutomationInputSchema,
    output: automationReadResultSchema,
  },
  automations_create: {
    input: createAutomationInputSchema,
    output: automationResponseSchema,
  },
  automations_update: {
    input: updateAutomationInputSchema,
    output: automationResponseSchema,
  },
  automations_delete: {
    input: projectAutomationInputSchema,
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  automations_pause: {
    input: projectAutomationInputSchema,
    output: automationResponseSchema,
  },
  automations_resume: {
    input: projectAutomationInputSchema,
    output: automationResponseSchema,
  },
  automations_run: {
    input: runAutomationInputSchema,
    output: automationRunRpcResponseSchema,
  },
  // A webhook loop's new secret URL (ADR 0262), shown once.
  automations_new_webhook_url: {
    input: projectAutomationInputSchema,
    output: automationResponseSchema,
  },
  automations_runs: {
    input: automationRunsInputSchema,
    output: automationRunListResponseSchema,
  },
  automations_review: {
    input: z.null(),
    output: reviewResponseSchema,
  },
  automations_review_mark: {
    input: reviewMarkInputSchema,
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  automations_link_thread: {
    input: linkThreadInputSchema,
    output: z.object({ linked: z.boolean() }).strict(),
  },
  // The server calls this when the user's time zone changes (services/system/time-zone.ts).
  move_my_time: { input: z.null(), output: z.null() },
  // "Fresh thread" (ADR 20270101-193103): what prompted thread `from` prompts `to` now.
  hand_over: { input: z.object({ from: z.string(), to: z.string() }).strict(), output: z.null() },
  // Cloud automations (ADR 0212) live on the website; the app passes requests through.
  cloud_automations: {
    input: cloudAutomationInputSchema,
    output: z.unknown(),
  },
  // The API key names of the Cloud environment a loop's runs start in, for its Secrets picker (ADR 0342, #5425).
  cloud_keys: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ names: z.array(z.string()) }).strict(),
  },
  // Loops their own failures paused, local and Cloud, for the sidebar's paused label (ADR 20261101-191413).
  paused_loops: {
    input: z
      .object({
        fresh: z.literal(true).optional(),
        // The open threads the sidebar shows: only they are looked up for loop names (#1136).
        threads: z.array(z.string()).optional(),
        // Only the loop names, when those threads changed: the paused loops aren't read again (no `loops` back).
        iconsOnly: z.literal(true).optional(),
      })
      .strict()
      .nullable(),
    output: z
      .object({
        loops: z.array(pausedLoopSchema).optional(),
        // Loop names for the purpose cards, per thread (#1136).
        threads: z.record(z.string(), z.string()),
      })
      .strict(),
  },
  // A thread's wake events still waiting, for the line under its last message (docs/scopes/wake-events.md).
  wake_events: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.array(
      z.object({ id: z.string(), projectId: z.string().nullable(), at: z.number().nullable(), text: z.string() }).strict(),
    ),
  },
  // Usage estimates (docs/scopes/loops.md): each schedule's rough share of the weekly Claude or Codex limit.
  automations_usage: {
    input: loopUsageInputSchema,
    output: z
      .object({ limit: z.string(), percents: z.record(z.string(), z.number()) })
      .strict()
      .nullable(),
  },
  templates_catalog: {
    input: z.object({ refresh: z.boolean().optional() }).strict().nullable(),
    output: templatesCatalogOutputSchema,
  },
  templates_usage: {
    input: z.null(),
    output: z.record(z.string(), z.object({ limit: z.string(), percent: z.number() }).strict()),
  },
  cloud_template_add: {
    input: cloudTemplateInputSchema,
    output: z.unknown(),
  },
  account_plan: {
    input: z.null(),
    output: z.object({ plan: z.string().nullable() }).strict(),
  },
  scans_agent_sessions: {
    input: z.object({ source: scanSourceSchema }).strict().nullable(),
    output: agentSessionsSchema,
  },
  scans_start: {
    input: scanStartInputSchema,
    output: z.object({ threadId: z.string(), readersReason: z.enum(["region", "quota"]).optional() }).strict(),
  },
  scans_upgrade_clicked: {
    input: z.null(),
    output: z.null(),
  },
  scans_state: {
    input: z.null(),
    output: z
      .object({
        workflow: scanStateSchema,
        cyber: scanStateSchema,
        cheapPlan: cheapScanPlanSchema.nullable().optional(),
        /** Whether the Cyber scan checks this computer too: collect.py's computer checks run on macOS only (#3758). */
        computerChecks: z.boolean().optional(),
      })
      .strict(),
  },
  scans_card: {
    input: z.null(),
    output: z.object({ show: z.boolean() }).strict(),
  },
  // The pop-up after buying a plan (plan-loops.ts): what it shows or null, turning its loops on, and its stats.
  plan_loops: { input: planLoopsInputSchema, output: planLoopsSchema.nullable() },
  plan_loops_enable: { input: planLoopsEnableInputSchema, output: planLoopsEnableOutputSchema },
  plan_loops_event: { input: planLoopsEventInputSchema, output: z.null() },
});

type Sdk = Pick<RoomPluginApi["sdk"], "cloudroom" | "system" | "threads"> &
  Partial<Pick<RoomPluginApi["sdk"], "plugins">>;
type Cloud = Sdk["cloudroom"];
type CloudAutomation = NonNullable<
  Awaited<ReturnType<Cloud["automations"]>>["automation"]
>;

type CloudThread = Awaited<ReturnType<Sdk["threads"]["get"]>>;

async function cloudThreadAgent(
  threads: Sdk["threads"],
  thread: CloudThread,
): Promise<AutomationAgentSummary | null> {
  try {
    const options = await threads.defaultExecutionOptions({
      threadId: thread.id,
    });
    return {
      providerId: "providerId" in thread ? thread.providerId : null,
      model: options?.model ?? null,
      reasoningLevel: options?.reasoningLevel ?? null,
    };
  } catch {
    return null;
  }
}

async function withCloudAgents(threads: Sdk["threads"], result: unknown) {
  const { automations = [] } = result as {
    automations?: (Pick<CloudAutomation, "kind" | "thread_id" | "session_id" | "session_thread_id" | "agent" | "agents"> & {
      thread_agent?: CloudAutomation["agent"];
      project_id?: string | null;
    })[];
  };
  return {
    ...(result as object),
    // A fresh-thread loop's own saved agent; otherwise its thread's, which it uses. Its project is its thread's, or the website's once that thread is deleted.
    automations: await Promise.all(
      // The Loops panel shows only loops.
      automations.filter((automation) => automation.kind !== "wake").map(async (automation) => {
        const summary = (agent: NonNullable<CloudAutomation["agent"]>) => ({
          providerId: agent.provider,
          model: agent.model,
          reasoningLevel: agent.reasoning,
        });
        // A project loop's home is its project (no thread hosts it).
        const home = automation.thread_id.startsWith("proj_") ? automation.thread_id : null;
        // A shared child's loop is filed under its parent. Until the child syncs, only the project is known.
        const threadId = automation.session_thread_id ?? automation.thread_id;
        const unsyncedChild = !automation.session_thread_id && automation.session_id?.startsWith("cr_child_");
        const thread = home
          ? null
          : await threads.get({ threadId }).catch(() => null);
        return {
          ...automation,
          project_id:
            home ??
            (thread && "projectId" in thread
              ? thread.projectId
              : (automation.project_id ?? null)),
          // A loop with several agents lists them in turn order.
          ...(automation.agents?.length
            ? { agents: automation.agents.map(summary) }
            : {}),
          agent: (automation.agent ?? automation.thread_agent)
            ? summary((automation.agent ?? automation.thread_agent)!)
            : thread && !unsyncedChild
              ? await cloudThreadAgent(threads, thread)
              : null,
        };
      }),
    ),
  };
}

const connected = (auth: { state: string } | null) =>
  auth?.state === "connected" || auth?.state === "limited";

type Kv = RoomPluginApi["storage"]["kv"];
const SCAN_TITLE = "Workflow scan";
/** Cloud readers a Free plan's scan may start: about 300 chats, leaving most of its 10 threads a month (#2645). */
const FREE_SCAN_READERS = 3;
const LAST_SCAN_KEY = "scans.lastStartedAt";
/** The top-right Scan card wants to show when no scan started on this computer for this long (docs/scopes/corner-cards.md). */
const SCAN_CARD_DAYS = 45;
/** And when no new loop was created for this long: someone who just made a loop needs no nudge (David, 2026-11-16). */
const NO_NEW_LOOP_DAYS = 10;

type ScanKind = z.output<typeof scanKindSchema>;
/** The last scan thread of each kind started here. Its presence also means a Free plan's one free scan of that kind
 *  is used (David, 2026-11-19: "the first scan of each kind is free"). Per computer. */
const scanThreadKey = (kind: ScanKind) => `scans.thread.${kind}`;

async function scanState(sdk: Sdk, kv: Kv, kind: ScanKind): Promise<z.output<typeof scanStateSchema>> {
  const id = await kv.get<string>(scanThreadKey(kind)).catch(() => undefined);
  if (typeof id !== "string") return { thread: null, running: false, used: false };
  const status = await sdk.threads.get({ threadId: id }).then((thread) => thread.status, () => null);
  return { thread: status === null ? null : id, running: status === "starting" || status === "active", used: true };
}

/** When the last Workflow scan started on this computer, or 0. A scan from before this was saved is found once, by its thread. */
async function lastScanAt(sdk: Sdk, kv: Kv, pluginId: string): Promise<number> {
  const saved = await kv.get<number>(LAST_SCAN_KEY).catch(() => undefined);
  if (typeof saved === "number") return saved;
  const threads = z
    .array(z.object({ title: z.string().nullable(), createdAt: z.number() }).passthrough())
    .catch([])
    .parse(await sdk.threads.list({ projectId: PERSONAL_PROJECT_ID, originPluginId: pluginId, executionTarget: "local", sort: "created", limit: 50 }).catch(() => []));
  const found = threads.find((thread) => thread.title === SCAN_TITLE)?.createdAt ?? 0;
  await kv.set(LAST_SCAN_KEY, found).catch(() => {});
  return found;
}

export function createRpcHandlers(
  service: AutomationService,
  sdk?: Sdk,
  db?: Db,
  trackScan: TrackScan = () => {},
  scans?: { kv: Kv; pluginId: string },
  plan?: PlanLoopsDeps,
  catalog: TemplatesCatalogReader = bundledTemplatesCatalog,
) {
  return {
    async running_in_thread({ threadId }: { threadId: string }) {
      return !!db && listRunningAutomationRunsByThread(db, threadId).length > 0;
    },
    // The server's loop grant (#5023): a report exactly when `loop report` finds a Local run here; an archive only
    // while the run that started this thread runs, in a thread no loop prompts again.
    async loop_grant({
      threadId,
      route,
    }: {
      threadId: string;
      route: "report" | "archive";
    }) {
      if (route === "report") return service.hasReportRun(threadId);
      return (
        !!db &&
        getStartingRun(db, threadId)?.status === "running" &&
        isAutomationSpawnedThread(db, threadId) &&
        !hasTargetAutomation(db, threadId)
      );
    },
    async move_my_time() {
      await service.moveMyTime();
      return null;
    },
    async hand_over({ from, to }: { from: string; to: string }) {
      service.handOver(from, to);
      return null;
    },
    async plan_loops(input: z.output<typeof planLoopsInputSchema>) {
      return plan ? planLoops(plan, input) : null;
    },
    async plan_loops_enable(input: z.output<typeof planLoopsEnableInputSchema>) {
      if (!plan) throw new Error("Cloud loops are unavailable.");
      return enablePlanLoops(plan, input);
    },
    async plan_loops_event(input: z.output<typeof planLoopsEventInputSchema>) {
      return plan ? planLoopsEvent(plan, input) : null;
    },
    async automations_usage(input: z.output<typeof loopUsageInputSchema>) {
      if (!sdk) return null;
      if (input.cloudId) return cloudLoopUsage(sdk, input.cloudId, input.crons);
      if (input.automationId && db)
        return localLoopUsage(sdk, db, input.automationId, input.crons);
      return null;
    },
    async templates_catalog(input: { refresh?: boolean } | null) {
      return catalog.get({ refresh: input?.refresh === true });
    },
    async templates_usage() {
      return sdk ? templateUsage(sdk, catalog) : {};
    },
    async cloud_automations(
      input: z.output<typeof cloudAutomationInputSchema>,
    ) {
      if (!sdk) throw new Error("Cloud automations are unavailable.");
      // The label reads again after this: the page just read a newer list, or a loop changed, also when it answers with an
      // error (a Resume that failed again).
      const result = await sdk.cloudroom
        .automations(input as Parameters<Cloud["automations"]>[0])
        .finally(() => {
          if (input.action !== "experimental_agents") forgetCloud();
        });
      return input.action === "list"
        ? withCloudAgents(sdk.threads, await dropLiftedLimits(sdk.cloudroom, result))
        : result;
    },
    async cloud_keys({ id }: { id: string }) {
      if (!sdk) throw new Error("Cloud loops are unavailable.");
      // The website knows where its runs start: its pinned environment, or the one its repo auto-matches.
      const { names } = await sdk.cloudroom.automations({
        action: "loop_keys",
        id,
      });
      if (!Array.isArray(names)) throw new Error("API keys are unavailable.");
      return { names };
    },
    async paused_loops(
      input: { fresh?: true; threads?: string[]; iconsOnly?: true } | null,
    ) {
      // The user opened the label's list, or a reconnect made the website retry its paused loops: no saved copy.
      if (input?.fresh) forgetCloud();
      const now = Date.now();
      const cloud = sdk
        ? await pausedCloud(sdk.cloudroom, now, input?.fresh)
        : { loops: [], woken: [] };
      const threads = loopThreads(db, cloud.woken, input?.threads ?? [], now);
      if (input?.iconsOnly) return { threads };
      const loops = [...(db ? pausedLocal(db, now) : []), ...cloud.loops];
      return { loops: loops.sort((a, b) => b.at - a.at), threads };
    },
    async wake_events({ threadId }: { threadId: string }) {
      const local = (db ? listWaitingWakes(db, threadId) : []).map((row) => ({
        id: row.id,
        projectId: row.projectId,
        at: row.nextRunAt,
        text: wakeText(row.name, (JSON.parse(row.execution) as { prompt: string }).prompt),
      }));
      const thread = await sdk?.threads.get({ threadId }).catch(() => null);
      if (!sdk || !thread || !("executionTarget" in thread) || thread.executionTarget !== "cloud") return local;
      const { automations = [] } = await sdk.cloudroom.automations({ action: "list", thread: threadId }).catch(() => ({ automations: [] }));
      return [...local, ...cloudWakes(automations as CloudWakeRow[], threadId)];
    },
    async cloud_template_add(
      input: z.output<typeof cloudTemplateInputSchema>,
    ) {
      if (!sdk) throw new Error("Cloud loops are unavailable.");
      const agentFields = input.agents?.length
        ? {
            agents: input.agents.map((agent) => ({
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
      return sdk.cloudroom.automations({
        action: "create", experimental_template: true,
        // A Cloud loop belongs to its project; no thread hosts it (ADR 20261101-004659).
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
    },
    // The Scans tab asks for these once each time it opens.
    async scans_agent_sessions(input: { source?: "new_thread" } | null) {
      const sessions = await agentSessions();
      trackScan("viewed", {
        ...(input?.source ? { source: input.source } : {}),
        agents: sessions.agents.length,
        sessions: sessions.agents.reduce((sum, agent) => sum + agent.sessions, 0),
      });
      return sessions;
    },
    scans_upgrade_clicked() {
      trackScan("upgrade_clicked");
      return null;
    },
    async scans_state() {
      const none = { thread: null, running: false, used: false };
      const computerChecks = process.platform === "darwin";
      if (!sdk || !scans) return { workflow: none, cyber: none, cheapPlan: null, computerChecks };
      const [workflow, cyber] = await Promise.all([scanState(sdk, scans.kv, "workflow"), scanState(sdk, scans.kv, "cyber")]);
      const cheapPlan = workflow.running && cyber.running ? null : await readCheapScanPlan(sdk).catch(() => null);
      return { workflow, cyber, cheapPlan, computerChecks };
    },
    async scans_start(input: z.output<typeof scanStartInputSchema>) {
      if (!sdk) throw new Error("Scans are unavailable.");
      const kind = input?.kind ?? "workflow";
      const cyber = kind === "cyber";
      const source: { source?: string } = input?.source ? { source: input.source } : {};
      const status = await sdk.cloudroom.status().catch(() => null);
      const plan = status?.plan;
      const freeScan = plan === "free" && scans !== undefined && (await scans.kv.get(scanThreadKey(kind)).catch(() => "unknown")) == null;
      if (!plan || (plan === "free" && !freeScan)) {
        trackScan("start_failed", { reason: plan ? "free" : "no_plan", kind, ...source });
        throw new Error(
          "Scans need a paid plan. Upgrade at https://www.cloudroom.dev/billing",
        );
      }
      // Workflow scan readers are Cloud threads: in a blocked region they never start, so don't use up the free scan
      // (#2515). Not when they land on the user's own VPS (ADR 0319). A Cyber scan without GitHub repos has no readers.
      // One VPS read per start, so the cap and its reason agree. `ready`: online now; an older website without
      // `state` counts only with a health report and no busy reason (#3208).
      let read: Promise<{ on: boolean; ready: boolean }> | undefined;
      const vps = () => (read ??= sdk.cloudroom.vps().then(
        (v) => {
          const on = v.connected && v.useForCloud;
          return { on, ready: on && (v.state !== undefined ? v.state === "online" : v.health != null && !v.busy) };
        },
        () => ({ on: false, ready: false }),
      ));
      if (!cyber && status?.cloudQueue?.regionBlocked && !(await vps()).on) {
        trackScan("start_failed", { reason: "region", kind, ...source });
        throw new Error(
          "Scans need Cloud threads, which aren't available in your region yet. Nothing was used up, so try again once Cloud reaches your region.",
        );
      }
      // Free: each reader is one of the month's 10 new Cloud threads (ADR 20261124-160120), so a scan reads what fits in
      // at most 3, and its loops are Local, since a Cloud loop run is a new thread too (#2645). Uncapped on the user's VPS.
      // Free's month and rolling hour both cap new threads (threadCap); credits lift only the month.
      // A Free Cyber scan in a blocked region gets no readers, unless the user's VPS takes them right now (#3208).
      // Only on a region answer under 10 minutes old; an older one keeps the usual Free cap.
      const recent = Date.now() - (status?.cloudQueueAt ?? 0) < 10 * 60_000;
      const region = cyber && plan === "free" && recent && status?.cloudQueue?.regionBlocked && !(await vps()).ready;
      const usage = status?.planUsage, month = status?.cloudLimit ? 0 : usage?.threadsLeft ?? FREE_SCAN_READERS;
      const readers = region ? 0 : plan === "free" && !(await vps()).on ? Math.min(FREE_SCAN_READERS, month, usage?.threadsHourLeft ?? FREE_SCAN_READERS) : null;
      const readersReason = readers === 0 ? (region ? "region" as const : "quota" as const) : undefined;
      if (!cyber && readers === 0) {
        trackScan("start_failed", { reason: month === 0 ? "threads" : "threads_hour", kind, ...source });
        const reset = Date.parse(usage?.resetsAt ?? "");
        const when = month > 0 ? "in about an hour (Free starts 5 Cloud threads an hour)"
          : Number.isFinite(reset) ? `after ${new Date(reset).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : null;
        throw new Error(when
          ? `Your free Workflow scan needs Cloud threads, and none are left right now. Your free scan is still unused: try again ${when}, or upgrade at https://www.cloudroom.dev/billing`
          : "Your free Workflow scan needs Cloud threads, and none are left right now. Your free scan is still unused: add credits or upgrade at https://www.cloudroom.dev/billing");
      }
      const free = readers === null ? "" : ` Free plan: at most ${readers} readers, and Local loops.`;
      const [claude, codex] = await Promise.all([
        sdk.cloudroom.claudeAuth().catch(() => null),
        sdk.cloudroom.codexAuth().catch(() => null),
      ]);
      // Prefer frontier models (Claude Code → Codex → Antigravity); fall back to Uncensored DeepSeek 1214 or built-in Cloudroom only if none is ready (ADR 20261215-173216).
      let preferred: { providerId: string; model: string; reasoningLevel: "high" | "xhigh" };
      if (connected(claude)) {
        preferred = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "xhigh" };
      } else if (connected(codex)) {
        preferred = { providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "xhigh" };
      } else {
        const ready = await readyAgents(sdk, false).catch(() => new Set<string>());
        preferred = ready.has("acp-antigravity")
          ? { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "xhigh" }
          : ready.has("uncensored")
            ? { providerId: UNCENSORED_DEEPSEEK_1214.providerId, model: UNCENSORED_DEEPSEEK_1214.model, reasoningLevel: "high" }
            : ready.has("cloudroom-agent")
              ? { providerId: "cloudroom-agent", model: "cloudroom/deepseek-v4.1-flash-1214", reasoningLevel: "high" }
              : { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "xhigh" };
      }
      const lead = await offeredAgent(
        preferred,
        (providerId) => sdk.system.executionOptions({ providerId }),
      );
      const computerChecks = process.platform === "darwin";
      const spawned = await sdk.threads.spawn({
          projectId: PERSONAL_PROJECT_ID,
          executionTarget: "local",
          environment: { type: "project-default" },
          ...lead,
          title: cyber ? "Cyber scan" : SCAN_TITLE,
          prompt: (cyber
            ? computerChecks
              ? "Run a cyber scan of my computer and active repos. Follow the cyber-scan skill."
              : "Run a cyber scan of my active repos. Follow the cyber-scan skill."
            : "Scan my workflow. Follow the workflow-scan skill.") + free,
          // Both scans share the progress card's metadata; `kind` picks the Cyber scan's labels, and
          // `computerChecks` tells ScanProgress whether this host runs computer checks (#3758).
          // `maxReaders`: readers.py starts no more than this (#2645), whatever the lead passes to the slicers.
          pluginMetadata: { workflowScan: { stage: "finding", ...(cyber ? { kind, computerChecks } : {}), ...(readers === null ? {} : { maxReaders: readers }), ...(readersReason ? { readersReason } : {}) } },
        }).catch((error: unknown) => {
          trackScan("start_failed", { reason: "spawn", kind, ...source });
          throw error;
        });
      const thread = z.object({ id: z.string() }).passthrough().parse(spawned);
      trackScan("started", { lead: lead.providerId, kind, ...source, ...(freeScan ? { free: true } : {}) });
      await scans?.kv.set(scanThreadKey(kind), thread.id).catch(() => {});
      await sdk.threads.pin({ threadId: thread.id }).catch(() => null);
      if (!cyber) await scans?.kv.set(LAST_SCAN_KEY, Date.now()).catch(() => {});
      return { threadId: thread.id, ...(readersReason ? { readersReason } : {}) };
    },
    /** Whether the top-right Scan card wants to show: signed in, on any plan, no scan started here in the last
     *  45 days, and no new loop (Local or Cloud) in the last 10 days. Free plans see it too: the Scans tab then
     *  asks them to upgrade (David, 2026-11-16). Unknown Cloud loops count as a no. */
    async scans_card() {
      if (!sdk || !scans || !db) return { show: false };
      const plan = (await sdk.cloudroom.status().catch(() => null))?.plan;
      if (!plan) return { show: false };
      const now = Date.now(), day = 86_400_000;
      if (now - (await lastScanAt(sdk, scans.kv, scans.pluginId)) <= SCAN_CARD_DAYS * day) return { show: false };
      const newest = await newestLoopAt(db, sdk.cloudroom, now);
      return { show: newest !== null && now - newest > NO_NEW_LOOP_DAYS * day };
    },
    async account_plan() {
      const status = await sdk?.cloudroom.status().catch(() => null);
      return { plan: status?.plan ?? null };
    },
    automations_overview() {
      return service.overview();
    },
    automations_list(input: z.output<typeof listAutomationsInputSchema>) {
      return service.list(input);
    },
    automations_get(input: z.output<typeof projectAutomationInputSchema>) {
      return service.get(input);
    },
    automations_create(input: z.output<typeof createAutomationInputSchema>) {
      return service.create(input);
    },
    automations_update(input: z.output<typeof updateAutomationInputSchema>) {
      return service.update(input);
    },
    automations_delete(input: z.output<typeof projectAutomationInputSchema>) {
      return service.delete(input);
    },
    automations_pause(input: z.output<typeof projectAutomationInputSchema>) {
      return service.pause(input);
    },
    automations_resume(input: z.output<typeof projectAutomationInputSchema>) {
      return service.resume(input);
    },
    automations_run(input: z.output<typeof runAutomationInputSchema>) {
      return service.run(input);
    },
    automations_new_webhook_url(
      input: z.output<typeof projectAutomationInputSchema>,
    ) {
      return service.newWebhookUrl(input);
    },
    automations_runs(input: z.output<typeof automationRunsInputSchema>) {
      return service.runs(input);
    },
    automations_review() {
      return service.review();
    },
    automations_review_mark(input: z.output<typeof reviewMarkInputSchema>) {
      return service.markReviewed(input);
    },
    automations_link_thread(input: z.output<typeof linkThreadInputSchema>) {
      return service.linkThread(input);
    },
  };
}
