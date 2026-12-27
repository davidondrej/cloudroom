import type { ThreadTimelinePendingTodos } from "@cloudroom/domain";
import {
  isRoomUnreachableError,
  RoomRequestTimeoutError,
} from "@cloudroom/sdk";
import type { Command } from "commander";
import { action } from "../action.js";
import { CLI_READ_TIMEOUT_MS, createCliRoomSdk } from "../client.js";
import { resolveContextSnapshot, type ContextSnapshot } from "../context-env.js";
import { fetchEnvironmentInfo, printEnvironmentInfo, type ThreadEnvironmentInfo } from "./environment-helpers.js";
import { outputJson } from "./helpers.js";
import { cloudIssue, cloudIssueText, type CloudIssue } from "./thread/helpers.js";
import { printPendingTodos } from "./thread/pending-todos.js";

interface StatusOutput {
  serverUrl: string;
  dataDir: string | null;
  project: { id: string; name: string } | null;
  thread: {
    id: string;
    status: string;
    title: string | null;
    pinnedAt: number | null;
    archivedAt: number | null;
    parentThreadId: string | null;
    environment: ThreadEnvironmentInfo | null;
  } | null;
  childThreads: Array<{
    id: string;
    status: string;
    title: string | null;
    archivedAt: number | null;
    cloud?: CloudIssue;
  }> | null;
  pendingTodos: ThreadTimelinePendingTodos | null;
  pluginsNeedingAttention: Array<{ id: string; status: string }>;
}

const UNHEALTHY_PLUGIN_STATES = new Set(["incompatible", "error", "missing"]);

export function registerStatusCommand(
  program: Command,
  getUrl: () => string,
  getContext: () => ContextSnapshot = resolveContextSnapshot,
): void {
  program
    .command("status")
    .description("Show current context")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: { json?: boolean }) => {
        const ctx = getContext();
        const sdk = createCliRoomSdk(getUrl(), CLI_READ_TIMEOUT_MS);
        const out: StatusOutput = {
          serverUrl: getUrl(),
          dataDir: null,
          project: null,
          thread: null,
          childThreads: null,
          pendingTodos: null,
          pluginsNeedingAttention: [],
        };

        let online = false;
        try {
          out.dataDir = (await sdk.system.config()).dataDir;
          online = true;
        } catch (err) {
          if (err instanceof RoomRequestTimeoutError) throw err;
          // Nothing answered (a sandbox's EPERM, nothing listening): an empty status would read as no context (#3461).
          if (isRoomUnreachableError(err)) {
            const proxy = await import("../plugin-cli-proxy.js");
            throw new Error(
              proxy.describeUnreachableServer(
                getUrl(),
                err,
                CLI_READ_TIMEOUT_MS,
              ),
            );
          }
        }

        if (online) {
          const { plugins } = await sdk.plugins.list();
          out.pluginsNeedingAttention = plugins
            .filter((p) => p.enabled && !p.isOrphanedBuiltin && UNHEALTHY_PLUGIN_STATES.has(p.status))
            .map((p) => ({ id: p.id, status: p.status }));
        }

        if (ctx.projectId || ctx.threadId) {
          const snap = await sdk.status.get({ projectId: ctx.projectId, threadId: ctx.threadId });
          if (snap.project) {
            out.project = { id: snap.project.id, name: snap.project.name };
            online = true;
          }
          if (snap.thread) {
            const envInfo = snap.thread.environmentId
              ? await fetchEnvironmentInfo({ environmentId: snap.thread.environmentId, sdk })
              : null;
            out.pendingTodos = snap.pendingTodos;
            out.thread = {
              id: snap.thread.id,
              status: snap.thread.status,
              title: snap.thread.title ?? null,
              pinnedAt: snap.thread.pinnedAt,
              archivedAt: snap.thread.archivedAt,
              parentThreadId: snap.thread.parentThreadId ?? null,
              environment: envInfo,
            };
            online = true;

            if (snap.childThreads) {
              out.childThreads = await Promise.all(
                snap.childThreads.map(async (child) => {
                  const needsCloud =
                    child.executionTarget === "cloud" &&
                    (child.status === "pending" || child.status === "starting") &&
                    child.archivedAt == null;
                  const issue = needsCloud
                    ? cloudIssue(await sdk.cloudroom.threadStatus(child.id, AbortSignal.timeout(5_000)).catch(() => null))
                    : null;
                  return {
                    id: child.id,
                    status: child.status,
                    title: child.title ?? null,
                    archivedAt: child.archivedAt ?? null,
                    ...(issue ? { cloud: issue } : {}),
                  };
                }),
              );
            }
          }
        }

        if (outputJson(opts, out)) return;

        console.log(`Cloudroom server: ${out.serverUrl}`);
        console.log("");

        if (online && out.project) console.log(`Project: ${out.project.name} (${out.project.id})`);
        else if (ctx.projectId) console.log(`Project: ${ctx.projectId}`);
        else console.log("Project: (not set)");

        console.log("");

        if (online && out.thread) {
          const t = out.thread;
          console.log(`Thread: ${t.id}`);
          console.log(`  Status: ${t.status}${t.archivedAt !== null ? " (archived)" : ""}`);
          if (t.title) console.log(`  Title: ${t.title}`);
          if (t.pinnedAt !== null) console.log(`  Pinned: ${new Date(t.pinnedAt).toLocaleString()}`);
          if (t.parentThreadId) console.log(`  Parent: ${t.parentThreadId}`);
          if (t.environment) printEnvironmentInfo(t.environment);

          if (out.childThreads && out.childThreads.length > 0) {
            console.log("");
            console.log(`Child threads: ${out.childThreads.length}`);
            for (const c of out.childThreads) {
              const titleText = c.title ? `"${c.title}"` : "";
              const archTag = c.archivedAt !== null ? " (archived)" : "";
              console.log(`  ${c.id}  ${c.status}${archTag}  ${titleText}`);
              const cloudNote = cloudIssueText(c.cloud ?? null);
              if (cloudNote) console.log(`    Cloud: ${cloudNote}`);
            }
          }
          printPendingTodos(out.pendingTodos);
        } else if (ctx.threadId) {
          console.log(`Thread: ${ctx.threadId}`);
        } else {
          console.log("Thread: (not set)");
        }

        if (out.dataDir) {
          console.log("");
          console.log(`Data dir: ${out.dataDir}`);
        }

        const broken = out.pluginsNeedingAttention;
        if (broken.length > 0) {
          console.log("");
          const plural = broken.length === 1 ? "" : "s";
          const summary = broken.map((p) => `${p.id}: ${p.status}`).join(", ");
          console.log(`${broken.length} plugin${plural} not running (${summary}). Run room-cli plugin list.`);
        }

        if (!ctx.projectId && !ctx.threadId) {
          console.log("");
          console.log("Tip: run room-cli guide for help getting started.");
        }
      }),
    );
}
