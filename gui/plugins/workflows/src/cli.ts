import type { RoomPluginApi, PluginCliContext, PluginCliResult } from "@cloudroom/plugin-sdk";
import { coerceJsonValue, truncateUtf8 } from "./contract.js";
import type { WorkflowEngine } from "./engine.js";
import type { RunRow } from "./store.js";

const HELP = [
  "Usage:",
  "  room-cli workflows validate [--script CODE | --file PATH | --name NAME]",
  "  room-cli workflows run [--script CODE | --file PATH | --name NAME] [--args JSON] [--resume RUN_ID]",
  "  room-cli workflows status <run-id>",
  "  room-cli workflows history <run-id> [--cursor N] [--limit 1-100]",
  "  room-cli workflows list [--limit 1-50]",
  "  room-cli workflows stop <run-id>",
].join("\n");

const ok = (payload: unknown): PluginCliResult => ({ exitCode: 0, stdout: `${JSON.stringify(payload)}\n` });
const fail = (msg: string): PluginCliResult => ({ exitCode: 1, stderr: `${msg}\n` });

function parseFlags(argv: readonly string[], allowed: readonly string[]) {
  const valid = new Set(allowed);
  const opts = new Map<string, string>();
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (!tok.startsWith("--")) {
      pos.push(tok);
      continue;
    }
    if (!valid.has(tok)) throw new Error(`Unknown flag ${tok}`);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith("--")) throw new Error(`${tok} requires a value`);
    opts.set(tok, val);
    i += 1;
  }
  return { opts, pos };
}

function requireProject(ctx: PluginCliContext): string {
  if (!ctx.projectId) {
    throw new Error("Run this command inside a Cloudroom project context");
  }
  return ctx.projectId;
}

function requireThread(ctx: PluginCliContext): { projectId: string; threadId: string } {
  if (!ctx.projectId || !ctx.threadId) {
    throw new Error("Run this command inside a Cloudroom project thread");
  }
  return { projectId: ctx.projectId, threadId: ctx.threadId };
}

function parseJsonSafe(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function ownedRun(engine: WorkflowEngine, runId: string, projectId: string): RunRow {
  const run = engine.getRun(runId);
  if (!run || run.project_id !== projectId) {
    // Claude Code's own Workflow tool runs in its thread, not here (#1899).
    throw new Error(
      runId.startsWith("wfr_")
        ? `Unknown workflow run ${runId}`
        : `Unknown workflow run ${runId}. room-cli workflows only knows runs started by room-cli workflows run (IDs start with wfr_). A Claude Code Workflow tool run belongs to its thread: room-cli thread show <thread-id> --json counts it in thread.activeWorkflowCount, and room-cli thread stop <thread-id> ends it along with the rest of that thread's work.`,
    );
  }
  return run;
}

export function registerWorkflowCli(api: RoomPluginApi, engine: WorkflowEngine): void {
  api.cli.register({
    name: "workflows",
    summary: "Validate, run, inspect, and stop durable workflows",
    commands: [
      { name: "validate", summary: "Validate a workflow script", usage: "room-cli workflows validate [--script|--file|--name]" },
      { name: "run", summary: "Start a workflow run", usage: "room-cli workflows run [--script|--file|--name] [--args JSON] [--resume ID]" },
      { name: "status", summary: "Compact summary of a workflow run", usage: "room-cli workflows status <run-id>" },
      { name: "history", summary: "Paginated JSONL history of agent calls", usage: "room-cli workflows history <run-id> [--cursor N] [--limit N]" },
      { name: "list", summary: "List recent workflow runs", usage: "room-cli workflows list [--limit N]" },
      { name: "stop", summary: "Cancel an active workflow run", usage: "room-cli workflows stop <run-id>" },
    ],
    async run(argv, ctx) {
      const [sub, ...rest] = argv;
      if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
        return { exitCode: 0, stdout: `${HELP}\n` };
      }

      try {
        if (sub === "validate") {
          const { opts } = parseFlags(rest, ["--script", "--source", "--file", "--name"]);
          const { threadId } = requireThread(ctx);
          const resolved = await engine.resolveSource(
            { script: opts.get("--script"), source: opts.get("--source"), scriptPath: opts.get("--file"), scriptPathBase: ctx.cwd, name: opts.get("--name") },
            threadId,
          );
          return ok(engine.validate(resolved.source));
        }

        if (sub === "run") {
          const { opts } = parseFlags(rest, ["--script", "--source", "--file", "--name", "--args", "--resume"]);
          const { projectId, threadId } = requireThread(ctx);
          const resolved = await engine.resolveSource(
            { script: opts.get("--script"), source: opts.get("--source"), scriptPath: opts.get("--file"), scriptPathBase: ctx.cwd, name: opts.get("--name") },
            threadId,
          );
          const parsedArgs = opts.has("--args") ? coerceJsonValue(JSON.parse(opts.get("--args")!), "--args") : null;
          const run = await engine.start({
            projectId,
            originThreadId: threadId,
            source: resolved.source,
            args: parsedArgs,
            resumedFromRunId: opts.get("--resume") ?? null,
          });
          return ok({ runId: run.id, status: run.status, name: run.name, previewDirective: `::workflow-preview{run="${run.id}"}` });
        }

        if (sub === "status") {
          const { pos } = parseFlags(rest, []);
          const projectId = requireProject(ctx);
          const runId = pos[0];
          if (!runId) return fail("status requires a run ID");
          const run = ownedRun(engine, runId, projectId);
          const calls = engine.listCalls(runId);
          return ok({
            id: run.id,
            runId: run.id,
            name: run.name,
            status: run.status,
            phase: run.phase,
            callsTotal: calls.length,
            callsSucceeded: calls.filter((c) => c.status === "succeeded").length,
            callsCached: calls.filter((c) => c.replayed_from_call_id !== null).length,
            result: run.result_json ? truncateUtf8(run.result_json, 8 * 1024) : null,
            error: run.error ? truncateUtf8(run.error, 4 * 1024) : null,
            createdAt: run.created_at,
            startedAt: run.started_at,
            finishedAt: run.finished_at,
          });
        }

        if (sub === "history") {
          const { opts, pos } = parseFlags(rest, ["--cursor", "--limit"]);
          const projectId = requireProject(ctx);
          const runId = pos[0];
          if (!runId) return fail("history requires a run ID");
          const run = ownedRun(engine, runId, projectId);
          const cursor = Math.max(0, Number.parseInt(opts.get("--cursor") ?? "0", 10) || 0);
          const limit = Math.min(100, Math.max(1, Number.parseInt(opts.get("--limit") ?? "10", 10) || 10));
          const totalCalls = engine.countCalls(runId);
          const page = engine.listCallsPage(runId, cursor, limit + 1);
          const hasMore = page.length > limit;
          const slice = hasMore ? page.slice(0, limit) : page;
          const nextCursor = hasMore ? slice[slice.length - 1]!.call_index + 1 : null;
          const exportedAt = Date.now();

          const runHeader =
            cursor === 0
              ? {
                  type: "run",
                  logVersion: 1,
                  exportedAt,
                  id: run.id,
                  projectId: run.project_id,
                  originThreadId: run.origin_thread_id,
                  environmentId: run.environment_id,
                  name: run.name,
                  status: run.status,
                  phase: run.phase,
                  args: parseJsonSafe(run.args_json),
                  settings: parseJsonSafe(run.settings_json),
                  resultAvailable: run.result_json !== null,
                  result: parseJsonSafe(run.result_json),
                  error: run.error,
                  createdAt: run.created_at,
                  startedAt: run.started_at,
                  finishedAt: run.finished_at,
                }
              : {
                  type: "run_ref",
                  logVersion: 1,
                  exportedAt,
                  id: run.id,
                  name: run.name,
                  status: run.status,
                };

          const callRecords = slice.map((c) => ({
            type: "call",
            logVersion: 1,
            id: c.id,
            runId: c.run_id,
            index: c.call_index,
            status: c.status,
            provider: c.resolved_provider,
            model: c.resolved_model,
            reasoningLevel: c.resolved_reasoning_level,
            permissionMode: c.resolved_permission_mode,
            cached: c.replayed_from_call_id !== null,
            childThreadId: c.child_thread_id,
            prompt: c.prompt,
            result: parseJsonSafe(c.result_json),
            error: c.error,
            createdAt: c.created_at,
            startedAt: c.started_at,
            finishedAt: c.finished_at,
          }));

          const pageFooter = {
            type: "page",
            logVersion: 1,
            runId,
            cursor,
            limit,
            returned: callRecords.length,
            totalCalls,
            hasMore,
            nextCursor,
            exportedAt,
          };

          const records = [runHeader, ...callRecords, pageFooter];
          return { exitCode: 0, stdout: `${records.map((r) => JSON.stringify(r)).join("\n")}\n` };
        }

        if (sub === "list") {
          const { opts } = parseFlags(rest, ["--limit"]);
          const projectId = requireProject(ctx);
          const limit = Math.min(50, Math.max(1, Number.parseInt(opts.get("--limit") ?? "20", 10) || 20));
          const runs = engine.listRuns(projectId, limit).map((r) => ({
            id: r.id,
            runId: r.id,
            name: r.name,
            status: r.status,
            phase: r.phase,
            createdAt: r.created_at,
            finishedAt: r.finished_at,
          }));
          return ok(runs);
        }

        if (sub === "stop") {
          const { pos } = parseFlags(rest, []);
          const projectId = requireProject(ctx);
          const runId = pos[0];
          if (!runId) return fail("stop requires a run ID");
          ownedRun(engine, runId, projectId);
          const res = await engine.stop(runId);
          return ok({ runId, stopped: res.stopped, status: res.run?.status ?? null });
        }

        return fail(`Unknown subcommand "${sub}".\n${HELP}`);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  });
}
