import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { parseDriverJson } from "./driver.js";
import { nested } from "./steps.js";

type Args = Record<string, unknown>;
type Line = [text: string, x: number, y: number];
type State = { tree_markdown?: string; screenshot_file_path?: string; screenshot_width: number; screenshot_height: number };
type Reply = State & { screenshot_png_b64?: string; observation?: { state?: State }; reads?: unknown };

// macOS's own text reader, so there is nothing to install. x and y are the middle of the text, 0 to 1 from the top left.
const READ_TEXT = `ObjC.import("Vision");
const request = $.VNRecognizeTextRequest.alloc.init;
request.usesLanguageCorrection = false;
request.automaticallyDetectsLanguage = true;
const image = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
$.VNImageRequestHandler.alloc.initWithDataOptions(image, $({})).performRequestsError($([request]), null);
JSON.stringify(request.results.js.map((line) => {
  const { origin, size } = line.boundingBox;
  return [line.topCandidates(1).js[0].string.js, origin.x + size.width / 2, 1 - origin.y - size.height / 2];
}))`;

// Rows an agent can click by name. Every window's tree has the menu bar too, so its items don't count.
const NAMED_CONTROL = /- \[\d+\] (?!AXMenuBar)\w+ (?:= )?(?:"([^"]+)"|\(([^)]+)\))/g;
/** Apps agents clicked by x,y since the driver started. */
export const pixelApps = new Set<unknown>();
let reading = false;

async function readText(file: string | undefined, inline = ""): Promise<Line[]> {
  const image = file ? await readFile(file) : Buffer.from(inline, "base64");
  const job = promisify(execFile)("/usr/bin/osascript", ["-l", "JavaScript", "-e", READ_TEXT], { timeout: 300_000 });
  job.child.stdin?.on("error", () => {}).end(image);
  return JSON.parse((await job).stdout);
}

/** Notes an app clicked by x,y, and gets a screenshot after its steps, so the end read has text too. */
export function notePixelClicks(tool: string, args: Args) {
  if (nested(args).some((part) => "x" in part)) pixelApps.add(args.pid);
  if (tool === "run_steps" && pixelApps.has(args.pid))
    args.observe = { include_screenshot: true, ...(args.observe as object) };
}

/**
 * Some windows name few of their controls (Simulator, DaVinci Resolve). For those, ends the tree with the words on the
 * screenshot and the x,y to click, so agents needn't open the image. One read at a time, and no look waits over 2 s:
 * the first read on a Mac took 35 s, while macOS prepared its text model.
 */
export async function withScreenText(stdout: string, args: Args): Promise<string> {
  if (reading || nested(args).some((part) => part.query)) return stdout;
  try {
    const reply = parseDriverJson(stdout) as Reply;
    const state = reply.observation?.state ?? reply;
    const { tree_markdown: tree, screenshot_file_path: file } = state;
    // Cloud threads on this Mac get the image inline. After `reads`, that one can be a zoomed part.
    const inline = reply.reads ? undefined : reply.screenshot_png_b64;
    if (tree === undefined || !(file ?? inline)) return stdout;
    const named = [...tree.matchAll(NAMED_CONTROL)].map(([, title, description]) => title ?? description);
    if (named.length >= 10 && !pixelApps.has(args.pid)) return stdout;
    // A line of a longer text adds nothing. A whole label does: its row has no x,y.
    const known = (text: string) =>
      named.includes(text) || (text.length > 20 && tree.includes(text) && !tree.includes(`"${text}"`));
    reading = true;
    const read = readText(file, inline)
      .catch(() => [])
      .finally(() => (reading = false));
    const words = (await Promise.race([read, sleep(2_000, [], { ref: false })]))
      .filter(([text]) => /[\p{L}\p{N}]/u.test(text) && !known(text))
      .slice(0, 200)
      .map(([text, x, y]) => {
        const at = [x * state.screenshot_width, y * state.screenshot_height].map(Math.round);
        return `- ${JSON.stringify(text)} @(${at})`;
      });
    if (!words.length) return stdout;
    state.tree_markdown = [tree, "Words on screen with no row above. Click them by x,y:", ...words].join("\n");
    return JSON.stringify(reply, null, 2);
  } catch {
    return stdout;
  }
}
