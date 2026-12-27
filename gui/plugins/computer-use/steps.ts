import { z } from "zod";

type Args = Record<string, unknown>;

/** `value` and every object inside it: a run_steps call, its steps, their arguments and checks, and its end read. */
export const nested = (value: unknown): Args[] =>
  value && typeof value === "object" ? [value as Args, ...Object.values(value).flatMap(nested)] : [];

/**
 * Cua lets each step, check and read of a run_steps call pick its own window, and matches apps by part of their name.
 * That could reach an app we never checked, even Cloudroom, so everything stays on the call's own pid: whatever names
 * a window gets that pid too, because Cua needs all of them to match. Returns why the call is refused, or null.
 * Read against batch_tools.rs and batch_tools/locate.rs in Cua 0.84.1. Read them again on each driver update.
 */
export function holdToApp(call: Args): string | null {
  for (const part of nested(call)) {
    if ("window" in part || "window_id" in part) part.pid ??= call.pid;
    const outside = part.app || part.target || part.scope === "desktop" || (part.pid ?? call.pid) !== call.pid;
    if (outside || part.foreground_fallback)
      return "run_steps works in one app: put its pid on the call itself, and leave out app, target, desktop scope, foreground_fallback and any other pid. Use another call for another app.";
  }
  return null;
}

// Reads Cua skips between steps (batch_tools.rs OBSERVATION_TOOLS), plus any tool named like "screenshot".
const READS = new Set(["get_window_state", "get_desktop_state", "get_browser_state", "list_windows", "verify_state", "zoom"]);
const STEP_KEYS = new Set(["tool", "args", "wait_for", "expect", "timeout_ms"]);

function readStep(step: unknown): [string, Args] | null {
  if (!step || typeof step !== "object" || "wait_for" in step || "expect" in step) return null;
  const s = step as Args;
  const keys = Object.keys(s).filter((key) => !STEP_KEYS.has(key));
  const [name, args] = "tool" in s ? [s.tool, s.args] : keys.length === 1 ? [keys[0], s[keys[0]]] : [];
  if (typeof name !== "string") return null;
  const tool = READS.has(name) ? name : name.toLowerCase().includes("screenshot") ? "screenshot" : null;
  return tool ? [tool, args && typeof args === "object" && !Array.isArray(args) ? (args as Args) : {}] : null;
}

// The reads a run_steps call ends with, last first, as batch_tools.rs takes them: only while an action comes before.
function tailReads(call: Args): [string, Args][] {
  let steps: unknown[] = Array.isArray(call.steps) ? call.steps : [];
  const reads: [string, Args][] = [];
  while (steps.slice(0, -1).some((step) => !readStep(step))) {
    const read = readStep(steps.at(-1));
    if (!read) break;
    reads.push(read);
    steps = steps.slice(0, -1);
  }
  return reads;
}

/**
 * The get_window_state arguments of a run_steps call's end read, as Cua builds them: the reads the call ends with become
 * that read. The last get_window_state gives its arguments under `observe`'s, a "screenshot" step asks for a
 * screenshot, and a final zoom needs one to crop.
 */
export function endRead(call: Args): Args {
  let last: Args | undefined;
  let zoom = false;
  for (const [tool, args] of tailReads(call)) {
    if (tool === "zoom") zoom = true;
    else if (tool === "get_window_state") last ??= args;
    else if (tool === "screenshot") last ??= { include_screenshot: true };
  }
  const observe = call.observe && typeof call.observe === "object" ? (call.observe as Args) : {};
  return { ...last, ...observe, ...(zoom && { include_screenshot: true }) };
}

/**
 * Each zoom a run_steps call ends with sends its image inline, after the steps acted. Cua sends at most 8 images in one
 * reply (ring.rs SLOTS) and fails the whole reply past that, so the agent loses what its steps did. The end read can
 * take one slot, so 7 zooms is the most that always fits. Core's `too_many_zooms` refuses the same in Cloud.
 */
export function tooManyZooms(call: Args): string | null {
  return tailReads(call).filter(([tool]) => tool === "zoom").length > 7
    ? "run_steps can end with at most 7 zoom steps: one reply carries at most 8 images, and the end read can take one. Zoom the rest in another call."
    : null;
}

const replySchema = z.object({
  total: z.number(),
  steps: z.array(
    z.object({ index: z.number(), tool: z.string(), ok: z.boolean(), message: z.string().optional(), phase: z.string().optional() }),
  ),
  observation: z.object({ message: z.string().optional(), state: z.record(z.string(), z.unknown()).optional() }).optional(),
  screenshot_file: z.string().optional(),
  hint: z.string().optional(),
});

// By the phase a step stopped in. Any other phase comes before its action.
const FAILED: Record<string, string> = {
  action: "FAILED (it may still have acted)",
  expect: "CHECK FAILED (the step itself ran)",
};

/**
 * A run_steps reply as text: each step, then the window after the last one. From JSON, agents cut the window away and
 * looked again. Core's steps_reply does the same for Cloud: Cua's own --text cuts the window when a step fails.
 */
export function stepsReply(stdout: string): string {
  try {
    const { total, steps, observation, screenshot_file, hint } = replySchema.parse(JSON.parse(stdout));
    const window = observation?.state;
    // The end read's screenshot sits in its window.
    const shot = screenshot_file ?? (typeof window?.screenshot_file === "string" ? window.screenshot_file : undefined);
    return `${[
      ...steps.map(
        ({ index, tool, ok, phase = "", message = "" }) =>
          `${index + 1}. ${tool} ${ok ? "ok" : (FAILED[phase] ?? "DID NOT RUN")}: ${message}`,
      ),
      steps.length < total && `${total - steps.length} more not run`,
      window
        ? `window_id=${window.window_id} pid=${window.pid} title=${JSON.stringify(window.window_title)}. element_token for row [N] = ${window.snapshot_id}:N`
        : `No window to read: ${observation?.message}`,
      shot && `screenshot_file: ${shot}`,
      hint && `hint: ${hint}`,
      window?.tree_markdown ?? window?.tree_diff,
    ]
      .filter(Boolean)
      .join("\n")}\n`;
  } catch {
    return stdout;
  }
}
