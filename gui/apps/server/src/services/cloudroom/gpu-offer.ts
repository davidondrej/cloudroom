import { cloudroomCommands, getThread } from "@cloudroom/db";
import { threadScope } from "@cloudroom/domain";
import { and, eq, like } from "drizzle-orm";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { appendSystemErrorEvent } from "../threads/thread-events.js";
import { acceptThreadSendRequest } from "../threads/thread-send-request.js";
import { cloudroom, isCloudThread } from "./commands.js";
import { publicError } from "./protocol.js";
import { sandboxThread } from "./sandboxes.js";
import { gpuJobOf, lastSlowRun, type Item } from "./slow-jobs.js";
import { binding } from "./store.js";

// "Faster on a GPU" next to a slow command in a Cloud thread (docs/scopes/gpus.md, "Slow jobs offer a GPU"). The app asks
// once a command has run 30 seconds, and `early`, after 2, for one that took minutes before (GpuOffer.tsx). The free checks
// in slow-jobs.ts stop most of them here. Only a match goes to the website, where a decision model judges it and every
// word, speed and price lives (web/lib/gpu-offer.ts). A click shows the usual approval card while the job keeps running.
// Only an approval stops it, and the agent then moves it.

const offerSchema = z.object({
  label: z.string().max(80),
  title: z.string().max(200),
  note: z.string().max(300),
  start: z.tuple([z.literal("start")]).rest(z.string().max(500)),
  say: z.string().min(1).max(200),
  tell: z.string().max(8_000),
});
type Offer = z.infer<typeof offerSchema>;

/** Each command is checked once, whatever windows show it. Null: no offer, or already clicked. */
const offers = new Map<string, Promise<Offer | null>>();
const keyOf = (item: Item) => `${item.threadId}:${item.itemId}`;
/** Only a thread with its own Cloud sandbox authenticates Core under its own thread ID (shared-sandbox children use their parent's). */
const ownSandbox = (deps: AppDeps, threadId: string) => sandboxThread(binding(deps.db, threadId)?.coreUrl ?? "") === threadId;

export async function gpuOffer(deps: AppDeps, { early, ...item }: Item & { early?: boolean }): Promise<Pick<Offer, "label" | "title" | "note"> | null> {
  const thread = getThread(deps.db, item.threadId);
  if (!thread || !isCloudThread(thread) || !ownSandbox(deps, item.threadId) || !(await onPaidPlan(deps))) return null;
  // An early check has its own slot, so its no leaves the 30-second check open.
  const key = keyOf(item), slot = early ? `${key}:early` : key, found = offers.get(key) ?? offers.get(slot) ?? check(deps, item, early);
  if (offers.size > 1_000) offers.clear();
  offers.set(slot, found);
  // Offline or a website error: ask again if the row shows again.
  found.catch(() => offers.delete(slot));
  const offer = await found;
  if (offer && !offers.has(key)) offers.set(key, found);
  return offer && { label: offer.label, title: offer.title, note: offer.note };
}

export async function onPaidPlan(deps: AppDeps): Promise<boolean> {
  const { sandboxes } = cloudroom(deps);
  // An app that just opened doesn't know its plan yet.
  if (sandboxes.currentPlan() === null) await sandboxes.forNewThreads();
  const plan = sandboxes.currentPlan();
  return plan !== null && plan !== "free";
}

async function check(deps: AppDeps, item: Item, early?: boolean): Promise<Offer | null> {
  const job = gpuJobOf(deps.db, item);
  if (!job) return null;
  const { command, said } = job, thread = item.threadId, earlier = lastSlowRun(deps.db, { threadId: thread, command });
  if (early && !earlier) return null;
  return z.object({ offer: offerSchema.nullable() }).parse(await cloudroom(deps).sandboxes.gpuOffer({ thread, command, said, earlier, early })).offer;
}

/** The click: shows the approval card, or starts at once when the thread's approved budget covers it. */
export async function acceptGpuOffer(deps: AppDeps, item: Item): Promise<void> {
  const { threadId } = item, key = keyOf(item);
  if (!ownSandbox(deps, threadId)) throw new ApiError(409, "gpu_offer", "This GPU offer is no longer available.");
  const offer = await offers.get(key);
  if (!offer) throw new ApiError(409, "gpu_offer", "This GPU offer is no longer available.");
  // Gone in every window from the click on, and back if it fails.
  offers.set(key, Promise.resolve(null));
  const fail = (error: unknown): never => { offers.set(key, Promise.resolve(offer)); throw error; };
  const { sandboxes, gpuApprovals } = cloudroom(deps);
  const reply = z
    .object({ output: z.string(), exit_code: z.number(), approval: z.object({ id: z.string() }).passthrough().optional(), next: z.object({ argv: z.array(z.string()) }).optional() })
    .parse(await sandboxes.gpu({ argv: offer.start, thread: threadId }).catch(fail));
  const session = reply.approval?.id ?? reply.next?.argv[1];
  if (reply.exit_code !== 0 || !session) return fail(new ApiError(409, "gpu_offer", reply.output.trim() || NOT_STARTED));
  const move = async (answer: unknown) => {
    let started = false;
    try {
      started = z.object({ status: z.string() }).parse(await answer).status === "starting";
      if (!started) throw new ApiError(409, "gpu_offer", NOT_STARTED);
      await moveJob(deps, threadId, offer, session);
    } catch (error) {
      deps.logger.warn({ threadId, err: error }, "GPU offer failed after its approval");
      // No agent uses this GPU, so don't let it bill.
      const stopped = await sandboxes.gpu({ argv: ["stop", session], thread: threadId }).then((stopReply: unknown) => {
        const parsed = z.object({ exit_code: z.number(), output: z.string().optional() }).safeParse(stopReply);
        if (parsed.success && parsed.data.exit_code === 0) return true;
        deps.logger.warn({ threadId, stopReply }, "Unused GPU could not be stopped");
        return false;
      }, (stopError: unknown) => {
        deps.logger.warn({ threadId, err: stopError }, "Unused GPU could not be stopped");
        return false;
      });
      fail(started ? new ApiError(503, "gpu_offer", `Your agent couldn't be reached, so the GPU ${stopped ? "was stopped" : "will stop by itself once it sits idle"}. Send it a message to go on.`) : error);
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
