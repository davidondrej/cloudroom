import type { RoomPluginApi, PluginAgentToolResult } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { registerWorkflowCli } from "./cli.js";
import {
  coerceJsonValue,
  DEFAULT_SETTINGS,
  SETTING_DESCRIPTORS,
  workflowSettingsSchema,
  workflowUiRpcContract,
  type WorkflowSettings,
} from "./contract.js";
import { WorkflowEngine } from "./engine.js";
import { WORKFLOW_MIGRATIONS, WorkflowStore, adoptV175MigrationHistory } from "./store.js";

const runToolSchema = z
  .object({
    script: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
    scriptPath: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    args: z.unknown().default(null),
    resumeRunId: z.string().min(1).nullable().default(null),
  })
  .strict();

const resultToolSchema = z.object({ value: z.unknown() }).strict();

const toolErr = (msg: string): PluginAgentToolResult => ({ content: [{ type: "text", text: msg }], isError: true });

export default async function registerWorkflowsPlugin(api: RoomPluginApi) {
  const settingsHandle = api.settings.define(SETTING_DESCRIPTORS);
  const db = api.storage.database();
  adoptV175MigrationHistory(db);
  api.storage.migrate(db, [...WORKFLOW_MIGRATIONS]);

  let initial: WorkflowSettings = DEFAULT_SETTINGS;
  try {
    const raw = await settingsHandle.get();
    initial = workflowSettingsSchema.parse({ ...DEFAULT_SETTINGS, ...raw });
  } catch (err) {
    api.status.needsConfiguration(`Invalid workflow settings; using defaults: ${err instanceof Error ? err.message : String(err)}`);
  }

  const store = new WorkflowStore(db);
  const engine = new WorkflowEngine(api, store, initial);

  settingsHandle.onChange((next) => {
    const parsed = workflowSettingsSchema.safeParse({ ...DEFAULT_SETTINGS, ...next });
    if (parsed.success) {
      engine.updateSettings(parsed.data);
    } else {
      api.status.needsConfiguration(`Invalid workflow settings: ${parsed.error.message}`);
    }
  });

  registerWorkflowCli(api, engine);

  const lookupForThread = (threadId: string, runId: string | null) => {
    const row = runId ? engine.getRun(runId) : store.getLatestForOrigin(threadId);
    if (!row) return null;
    if (row.origin_thread_id !== threadId) {
      throw new Error("This workflow run belongs to a different thread");
    }
    return engine.getRunView(row.id);
  };

  api.rpc.register(workflowUiRpcContract, {
    workflowActiveRuns: ({ threadId }) => ({ runs: engine.listActiveViewsForThread(threadId) }),
    workflowRunView: ({ threadId, runId }) => ({ run: lookupForThread(threadId, runId) }),
    async workflowStopRun({ threadId, runId }) {
      const view = lookupForThread(threadId, runId);
      if (!view) throw new Error(`Unknown workflow run ${runId}`);
      const { stopped } = await engine.stop(runId);
      const updated = engine.getRunView(runId);
      if (!updated) throw new Error(`Unknown workflow run ${runId}`);
      return { stopped, run: updated };
    },
  });

  api.agents.registerTool({
    name: "room_workflow_run",
    description:
      "Run a durable workflow script in the background. Returns runId and previewDirective; print previewDirective once on its own line so Cloudroom renders live progress.",
    parameters: runToolSchema,
    async execute(input, ctx) {
      try {
        const resolved = await engine.resolveSource(input, ctx.threadId);
        const run = await engine.start({
          projectId: ctx.projectId,
          originThreadId: ctx.threadId,
          source: resolved.source,
          args: coerceJsonValue(input.args, "args"),
          resumedFromRunId: input.resumeRunId,
        });
        return JSON.stringify(
          { runId: run.id, status: run.status, name: run.name, previewDirective: `::workflow-preview{run="${run.id}"}` },
          null,
          2,
        );
      } catch (err) {
        return toolErr(err instanceof Error ? err.message : String(err));
      }
    },
  });

  api.agents.registerTool({
    name: "room_workflow_result",
    presentation: {
      label: { pending: "Returning structured result", completed: "Returned structured result" },
      icon: { glyph: "Workflow" },
      suppress: true,
    },
    description: 'Submit the final structured output matching the required schema as {"value": ...}.',
    parameters: resultToolSchema,
    async execute({ value }, ctx) {
      try {
        const res = engine.submitStructuredResult(ctx.threadId, coerceJsonValue(value, "value"));
        return res.ok ? JSON.stringify({ accepted: true }) : toolErr(res.error);
      } catch (err) {
        return toolErr(err instanceof Error ? err.message : String(err));
      }
    },
  });

  api.agents.configure((ctx) => {
    const worker = engine.agentConfigForThread(ctx.thread.id);
    if (worker) {
      return {
        tools: worker.terminal || !worker.outputSchema ? [] : ["room_workflow_result"],
        skills: [],
        ...(worker.instructions ? { instructions: worker.instructions } : {}),
      };
    }
    if (ctx.origin.pluginId === api.pluginId) {
      return {
        tools: ["room_workflow_result"],
        skills: [],
        instructions: "You are a Cloudroom workflow worker. Follow the prompt; call room_workflow_result once if structured output is requested.",
      };
    }
    return {
      tools: ["room_workflow_run"],
      skills: ["workflows"],
      instructions:
        "After room_workflow_run succeeds, emit its previewDirective once on its own line. Use `room-cli workflows status <run-id>` and `room-cli workflows history <run-id>` to inspect runs.",
    };
  });

  api.events.on("thread.idle", ({ thread, lastAssistantText }) => engine.onThreadIdle(thread.id, lastAssistantText ?? null));
  api.events.on("thread.failed", ({ thread, error }) => engine.onThreadFailed(thread.id, error ?? "Worker thread failed"));
  api.events.on("thread.deleted", ({ thread }) => engine.onThreadDeleted(thread.id));

  api.background.service("workflow-worker", {
    start: (signal) => engine.runWorkerLoop(signal),
  });
}
