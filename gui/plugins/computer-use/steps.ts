import { z } from "zod";

type Args = Record<string, unknown>;

const isArgs = (value: unknown): value is Args => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** `value` and every object inside it: a run_steps call, its steps, their arguments, and its end read. */
export const nested = (value: unknown): Args[] =>
  value && typeof value === "object" ? [value as Args, ...Object.values(value).flatMap(nested)] : [];

/**
 * A run_steps step's tool and arguments, in the three forms Cua takes ({tool,args}, {tool,...args}, {<tool>:args}),
 * as batch_tools.rs split_step reads them. The arguments are the step's own object, so a change reaches the driver.
 * Null for any other shape, which Cua refuses too.
 */
function splitStep(step: unknown): [string, Args] | null {
  if (!isArgs(step)) return null;
  const { tool, args, ...rest } = step;
  if ("tool" in step) {
    if (typeof tool !== "string") return null;
    return args == null ? [tool, step] : isArgs(args) ? [tool, args] : null;
  }
  const fields = Object.keys(rest).filter((key) => rest[key] != null);
  const only = fields.length === 1 && args == null ? rest[fields[0]!] : null;
  return isArgs(only) ? [fields[0]!, only] : null;
}

const ONE_WINDOW =
  "run_steps works in one window of one app: put its pid and window_id on the call itself, and leave out app, target, desktop scope, foreground_fallback and any other pid. Use another call for another app.";

/**
 * Cua lets each step and the end read pick its own window, and since 0.87 runs a step that names no pid in the window
 * of its element_token, whatever app that is. That could reach an app we never checked, even Cloudroom, so everything
 * stays on the call's pid: a step that names none gets it, with the window it would otherwise inherit, and whatever
 * names a window gets that pid too, because Cua needs them to match. Returns why the call is refused, or null.
 * Read against batch_tools.rs in Cua 0.88.0. Read it again on each driver update.
 */
export function holdToApp(call: Args): string | null {
  // The end read needs a window too: Cua refuses the whole call without one.
  // Cua sends a window ID above 2^53 as its decimal string, and takes either form back.
  if (typeof call.window_id !== "number" && !/^\d+$/.test(String(call.window_id))) return ONE_WINDOW;
  let window: unknown = call.window_id;
  for (const step of Array.isArray(call.steps) ? call.steps : []) {
    const args = splitStep(step)?.[1];
    if (!args) return 'Write each run_steps step as {"tool":"click","args":{...}} or {"click":{...}}.';
    if (args.pid == null) {
      args.pid = call.pid;
      args.window_id ??= window;
    }
    window = args.window_id ?? window;
  }
  for (const part of nested(call)) {
    if ("window" in part || "window_id" in part) part.pid ??= call.pid;
    const outside = part.app || part.target || part.scope === "desktop" || (part.pid ?? call.pid) !== call.pid;
    if (outside || part.foreground_fallback) return ONE_WINDOW;
  }
  return null;
}

/**
 * The get_window_state arguments of a run_steps call's end read, as Cua builds them: a final get_window_state step
 * after at least one action becomes that read, under `observe`'s arguments.
 */
export function endRead(call: Args): Args {
  const steps: unknown[] = Array.isArray(call.steps) ? call.steps : [];
  const last = steps.length > 1 ? splitStep(steps.at(-1)) : null;
  const read = last?.[0] === "get_window_state" ? last[1] : {};
  return { ...read, ...(isArgs(call.observe) ? call.observe : {}) };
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

/** How Cua (since 0.88) reports a refused or failed call, or a read's missing screenshot. */
export const refusalSchema = z.object({ refusal: z.object({ message: z.string() }) });

// By the phase a step stopped in. Any other phase comes before its action.
const FAILED: Record<string, string> = { action: "FAILED (it may still have acted)" };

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
    // Since Cua 0.88 a read whose screenshot failed still answers with its tree.
    const noShot = refusalSchema.safeParse(window?.screenshot_error);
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
      noShot.success && `No screenshot: ${noShot.data.refusal.message}`,
      hint && `hint: ${hint}`,
      window?.tree_markdown ?? window?.tree_diff,
    ]
      .filter(Boolean)
      .join("\n")}\n`;
  } catch {
    return stdout;
  }
}
