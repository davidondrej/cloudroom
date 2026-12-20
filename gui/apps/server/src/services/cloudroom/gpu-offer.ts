import { cloudroomCommands, events, getThread } from "@cloudroom/db";
import { threadScope } from "@cloudroom/domain";
import { and, desc, eq, gt, inArray, like, lt, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { appendSystemErrorEvent } from "../threads/thread-events.js";
import { acceptThreadSendRequest } from "../threads/thread-send-request.js";
import { cloudroom, isCloudThread } from "./commands.js";
import { publicError } from "./protocol.js";

// "Faster on a GPU" next to a slow command in a Cloud thread (docs/scopes/gpus.md, "Slow jobs offer a GPU"). The app asks
// once a command has run 30 seconds (GpuOffer.tsx). The free word check below stops most of them here. Only a match goes
// to the website, where a decision model judges it and every word, speed and price lives (web/lib/gpu-offer.ts). A click
// shows the usual approval card while the job keeps running. Only an approval stops it, and the agent then moves it.

/** Broad on purpose (David, 2026-12-20): anything that smells like 3D, AI models, speech, images or video. A missed word
 *  means no offer, while a wrong match costs one cheap check. */
const WORDS =
  /blend|render|\b3d\b|bpy|cycles|\bscene|\bframes?\b|export|train|epoch|\bloss\b|fine-?tun|lora|\bmodels?\b|checkpoint|ckpt|weights|inference|embed|llm|llama|gguf|transformers|torch|tensor|cuda|\bgpu\b|neural|whisper|transcri|speech|audio|\bstems?\b|diffusion|sdxl|flux|comfy|images?\b|photos?\b|video|upscal|yolo|detect|segment|colmap|splat|rembg|learning rate|subtitl|caption|\bsrt\b|qwen|gemma|mi[sx]tral|deepseek|hugging ?face|\bbert|esrgan|gfpgan|controlnet|inpaint|img2|txt2|dreambooth|demucs|vocals|musicgen|diari[sz]|pyannote|nerf|gaussian|photogrammetry|denois|depth map|\bposes?\b|pictures?\b|keras|\bjax\b|resnet|\bu-?net\b|\bcnn\b|\bgan\b|reinforcement/i;
const ON_GPU_ALREADY = /room-cli gpu/;
const MAX_COMMAND = 4_000;
/** The agent's last sentence or two: without them, `python run.py` could be anything. */
const MAX_SAID = 400;

const offerSchema = z.object({
  label: z.string().max(80),
  title: z.string().max(200),
  note: z.string().max(300),
  start: z.tuple([z.literal("start")]).rest(z.string().max(500)),
  say: z.string().min(1).max(200),
  tell: z.string().max(8_000),
});
type Offer = z.infer<typeof offerSchema>;
type Item = { threadId: string; itemId: string };

/** Each command is checked once, whatever windows show it. Null: no offer, or already clicked. */
const offers = new Map<string, Promise<Offer | null>>();
const keyOf = (item: Item) => `${item.threadId}:${item.itemId}`;

export async function gpuOffer(deps: AppDeps, item: Item & { command: string }): Promise<Pick<Offer, "label" | "title" | "note"> | null> {
  const thread = getThread(deps.db, item.threadId);
  if (!thread || !isCloudThread(thread) || !(await onPaidPlan(deps))) return null;
  const key = keyOf(item);
  let found = offers.get(key);
  if (!found) {
    found = check(deps, item);
    if (offers.size > 1_000) offers.clear();
    offers.set(key, found);
    // Offline or a website error: ask again if the row shows again.
    found.catch(() => offers.delete(key));
  }
  const offer = await found;
  return offer && { label: offer.label, title: offer.title, note: offer.note };
}

async function onPaidPlan(deps: AppDeps): Promise<boolean> {
  const { sandboxes } = cloudroom(deps);
  // An app that just opened doesn't know its plan yet.
  if (sandboxes.currentPlan() === null) await sandboxes.forNewThreads();
  const plan = sandboxes.currentPlan();
  return plan !== null && plan !== "free";
}

async function check(deps: AppDeps, item: Item & { command: string }): Promise<Offer | null> {
  const { command, said } = jobOf(deps, item);
  if (ON_GPU_ALREADY.test(command) || (!WORDS.test(command) && !WORDS.test(said))) return null;
  const reply = await cloudroom(deps).sandboxes.gpuOffer({ thread: item.threadId, command: command.slice(0, MAX_COMMAND), said: said.trim().slice(-MAX_SAID) });
  return z.object({ offer: offerSchema.nullable() }).parse(reply).offer;
}

/** The command, and what the agent said right before it. Only in the same turn: older words may be about other work. */
function jobOf({ db }: AppDeps, { threadId, itemId, command }: Item & { command: string }): { command: string; said: string } {
  const field = (path: string) => sql<string | null>`json_extract(${events.data}, ${path})`;
  const newest = (...is: SQL[]) =>
    db.select({ at: events.sequence, text: field("$.item.text"), command: field("$.item.arguments.command") }).from(events)
      .where(and(eq(events.threadId, threadId), ...is)).orderBy(desc(events.sequence)).limit(1).get();
  const before = lt(events.sequence, newest(eq(events.itemId, itemId), inArray(events.type, ["item/started", "item/backgroundTask/progress"]))?.at ?? 0);
  const inTurn = gt(events.sequence, newest(before, eq(events.type, "turn/started"))?.at ?? 0);
  const said = newest(before, inTurn, eq(events.type, "item/completed"), eq(events.itemKind, "agentMessage"))?.text ?? "";
  // A background job only shows Claude's name for it. The call it came from has that name and the real command.
  const real = itemId.startsWith("task:") && newest(before, inTurn, eq(events.type, "item/started"), eq(field("$.item.arguments.description"), command))?.command;
  return real ? { command: real, said: `${said}\n${command}` } : { command, said };
}

/** The click: shows the approval card, or starts at once when the thread's approved budget covers it. */
export async function acceptGpuOffer(deps: AppDeps, item: Item): Promise<void> {
  const { threadId } = item, key = keyOf(item);
  const offer = await offers.get(key);
  if (!offer) throw new ApiError(409, "gpu_offer", "This GPU offer is no longer available.");
  const { sandboxes, gpuApprovals } = cloudroom(deps);
  const reply = z
    .object({ output: z.string(), exit_code: z.number(), approval: z.object({ id: z.string() }).passthrough().optional(), next: z.object({ argv: z.array(z.string()) }).optional() })
    .parse(await sandboxes.gpu({ argv: offer.start, thread: threadId }));
  const session = reply.approval?.id ?? reply.next?.argv[1];
  if (reply.exit_code !== 0 || !session) throw new ApiError(409, "gpu_offer", reply.output.trim() || NOT_STARTED);
  offers.set(key, Promise.resolve(null));
  const move = async (answer: unknown) => {
    let started = false;
    try {
      started = z.object({ status: z.string() }).parse(await answer).status === "starting";
      if (!started) throw new ApiError(409, "gpu_offer", NOT_STARTED);
      await moveJob(deps, threadId, offer, session);
    } catch (error) {
      deps.logger.warn({ threadId, err: error }, "GPU offer failed after its approval");
      // No agent uses this GPU, so don't let it bill.
      const stopped = await sandboxes.gpu({ argv: ["stop", session], thread: threadId }).then(() => true, (stopError: unknown) => {
        deps.logger.warn({ threadId, err: stopError }, "Unused GPU could not be stopped");
        return false;
      });
      offers.set(key, Promise.resolve(offer));
      throw started ? new ApiError(503, "gpu_offer", `Your agent couldn't be reached, so the GPU ${stopped ? "was stopped" : "will stop by itself once it sits idle"}. Send it a message to go on.`) : error;
    }
  };
  if (!reply.approval) return move({ status: "starting" });
  // The click is long over, so a failure shows in the chat.
  gpuApprovals.show(threadId, reply.approval, (answer) =>
    move(answer).catch((error: unknown) => {
      appendSystemErrorEvent(deps, { threadId, environmentId: null, scope: threadScope(), code: "gpu_offer", message: "Couldn't move the job to a GPU", detail: publicError(error) });
    }));
}

/** Tells the agent to move the job, as if the user pressed Stop and sent a message. Not a steer: only Claude Code drops
 *  its command for one, so other agents would keep using the CPU while the GPU bills, and a steer's agent-only part
 *  shows as the user's own words on their other computers. Throws unless the sandbox took the message. */
async function moveJob(deps: AppDeps, threadId: string, offer: Offer, session: string): Promise<void> {
  const service = cloudroom(deps), requestId = `gpu_${session}`;
  if (getThread(deps.db, threadId)?.status === "active") {
    await service.control(threadId, "stop", false);
    // Once the app knows the queue is paused, the next message goes first and lifts the pause.
    await until(() => service.threadStatus(threadId)?.paused === true, "The agent did not stop");
  }
  const thread = getThread(deps.db, threadId);
  if (!thread) throw new Error("The thread is gone");
  await acceptThreadSendRequest(deps, {
    thread,
    payload: {
      input: [
        { type: "text", text: offer.say, mentions: [] },
        { type: "text", text: `\n${offer.tell.replaceAll("{id}", session)}`, mentions: [], visibility: "agent-only" },
      ],
      mode: "queue-if-active",
      requestId,
      fromComposer: true,
    },
  });
  // Sending returns before the sandbox answers.
  const state = () =>
    deps.db.select({ state: cloudroomCommands.state }).from(cloudroomCommands)
      .where(and(eq(cloudroomCommands.threadId, threadId), like(cloudroomCommands.id, `%${requestId}`))).get()?.state ?? "sending";
  await until(() => state() !== "sending", "The sandbox did not take the message");
  if (!TAKEN.includes(state())) throw new Error(`The message ended as ${state()}`);
}

const NOT_STARTED = "The GPU could not start. Try again in a minute.";
const TAKEN = ["accepted", "running", "delivered", "completed", "interrupted"];
/** The sandbox is awake, since the job runs there, so an answer takes seconds. */
const ANSWER_MS = 45_000;
async function until(done: () => boolean, problem: string): Promise<void> {
  for (const end = Date.now() + ANSWER_MS; !done(); await new Promise((resolve) => setTimeout(resolve, 200))) {
    if (Date.now() > end) throw new Error(problem);
  }
}
