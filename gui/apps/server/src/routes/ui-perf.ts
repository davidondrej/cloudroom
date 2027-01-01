import type { Hono } from "hono";
import { z } from "zod";
import { browserRequestProblem } from "../browser-request-guard.js";
import { resolveRequestAppSurface } from "../request-context.js";
import type { AppDeps } from "../types.js";
import { reportAppReady } from "../services/cloudroom/setup-telemetry.js";
import { isLiteMode } from "../services/system/lite-mode.js";
import type { UiHealthSample } from "../services/system/telemetry.js";

const boundedInt = (max: number) => z.number().int().nonnegative().max(max);

const desktopCpuSchema = z.strictObject({
  desktopCpuPct: z.number().min(0).max(100),
  elapsedMs: boundedInt(45_000).positive(),
  gpuMode: z.enum(["hardware", "software"]).optional(),
  displayServer: z.enum(["wayland", "x11", "other"]).optional(),
});

const uiFreezeCauseSchema = z.enum([
  "thread_open",
  "timeline",
  "sidebar",
  "composer",
  "ws",
  "panel",
  "plugin",
  "terminal",
  "diff",
  "settings",
  "compose",
  "query",
  "react",
  "timer",
  "input",
  "layout",
  "other",
]);

const uiPerfBatchSchema = z
  .object({
    entries: z
      .array(
        z
          .object({
            metric: z.enum([
              "app_ready",
              "thread_open",
              "new_thread_open",
              "ui_freeze",
              "ui_health",
              "ui_crash",
              "sidebar_reveal",
              "sidebar_window_churn",
              "sidebar_scroll_jank",
              "panel_toggle_noop",
              "top_right_window_drag",
              "thread_scroll_jump",
              "thread_scroll_event",
            ]),
            ms: boundedInt(3_600_000),
            threadId: z.string().max(64).optional(),
            fromThreadId: z.string().max(64).optional(),
            detail: z.string().max(600).optional(),
            heapMb: boundedInt(65_536).optional(),
            domNodes: boundedInt(5_000_000).optional(),
            queries: boundedInt(1_000_000).optional(),
            panes: boundedInt(64).optional(),
            kept: boundedInt(64).optional(),
            panel: z.string().max(48).optional(),
            wsMsgs: boundedInt(1_000_000).optional(),
            uptimeMin: boundedInt(1_000_000).optional(),
            freezeCount: boundedInt(100_000).optional(),
            maxFreezeMs: boundedInt(3_600_000).optional(),
            forcedStyleMs: boundedInt(3_600_000).optional(),
            jankMs: boundedInt(3_600_000).optional(),
            pluginCss: boundedInt(256).optional(),
            hidden: z.boolean().optional(),
            scriptMs: boundedInt(3_600_000).optional(),
            layoutMs: boundedInt(3_600_000).optional(),
            jumpPx: boundedInt(1_000_000).optional(),
            cause: uiFreezeCauseSchema.optional(),
            sends: boundedInt(100_000).optional(),
            failedSends: boundedInt(100_000).optional(),
            keys: boundedInt(100_000).optional(),
            slowKeys: boundedInt(100_000).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();

/** What one report adds to the hourly `ui_health` usage event: numbers only, never thread IDs or `detail`. */
function uiHealthSample(entry: z.infer<typeof uiPerfBatchSchema>["entries"][number]): UiHealthSample | null {
  switch (entry.metric) {
    case "ui_health":
      return {
        minutes: 1,
        freezes: entry.freezeCount ?? 0,
        freeze_ms: entry.ms,
        max_freeze_ms: entry.maxFreezeMs ?? 0,
        jank_ms: entry.jankMs ?? 0,
        heap_mb: entry.heapMb ?? 0,
        dom_nodes: entry.domNodes ?? 0,
        sends: entry.sends ?? 0,
        sends_failed: entry.failedSends ?? 0,
        keys: entry.keys ?? 0,
        slow_keys: entry.slowKeys ?? 0,
      };
    case "ui_crash":
      return { crashes: 1 };
    case "ui_freeze":
      if (entry.ms < 1_000) return null;
      if (entry.hidden) return { freezes_1s_hidden: 1 };
      // Ignore compositor/occlusion stalls where the main thread did little actual JS or layout work.
      if (
        entry.scriptMs !== undefined &&
        entry.layoutMs !== undefined &&
        entry.scriptMs + entry.layoutMs < 500
      ) {
        return null;
      }
      return {
        freezes_1s: 1,
        ...(entry.scriptMs !== undefined ? { freeze_script_ms: entry.scriptMs } : {}),
        ...(entry.layoutMs !== undefined ? { freeze_layout_ms: entry.layoutMs } : {}),
        ...(entry.forcedStyleMs !== undefined ? { freeze_forced_style_ms: entry.forcedStyleMs } : {}),
        ...(entry.wsMsgs !== undefined ? { max_freeze_ws_msgs: entry.wsMsgs } : {}),
        ...(entry.cause ? { [`freeze_cause_${entry.cause}`]: 1 } : {}),
      };
    case "app_ready":
      return { page_loads: 1 };
    case "thread_open":
      return { thread_opens: 1, thread_open_ms: entry.ms, thread_open_max_ms: entry.ms };
    case "thread_scroll_jump":
      return entry.jumpPx !== undefined && entry.jumpPx >= 40
        ? { scroll_jumps: 1 }
        : null;
    default:
      return null;
  }
}

export function registerUiPerfRoutes(app: Hono, deps: AppDeps): void {
  app.post("/api/v1/perf", async (context) => {
    const problem = browserRequestProblem(context, deps, {
      requireJsonForMutation: true,
    });
    if (problem)
      return context.json({ message: problem.error }, problem.status);
    const input = await context.req.json().catch(() => null);
    const surface = resolveRequestAppSurface(context);
    if (surface === "desktop" && input?.desktopCpuPct !== undefined) {
      const sample = desktopCpuSchema.safeParse(input);
      if (!sample.success) return context.json({ message: "Invalid CPU sample" }, 400);
      deps.telemetry.recordDesktopCpu(sample.data.desktopCpuPct, sample.data.elapsedMs, {
        ...(sample.data.gpuMode ? { gpu_mode: sample.data.gpuMode } : {}),
        ...(sample.data.displayServer ? { display_server: sample.data.displayServer } : {}),
        lite_mode: isLiteMode(),
      });
      return context.body(null, 204);
    }
    const batch = uiPerfBatchSchema.safeParse(input);
    if (!batch.success)
      return context.json({ message: "Invalid perf batch" }, 400);
    for (const entry of batch.data.entries) {
      deps.logger.info({ ...entry, surface }, "UI perf");
      if (entry.metric === "app_ready") reportAppReady();
      const sample = uiHealthSample(entry);
      if (sample) deps.telemetry.recordUiHealth(sample);
    }
    return context.body(null, 204);
  });
}
