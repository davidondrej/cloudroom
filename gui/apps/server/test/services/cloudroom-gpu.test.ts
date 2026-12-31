import { cloudroomThreads, createThread, events } from "@cloudroom/db";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionRecord } from "../../src/services/cloudroom/client.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { projectRecords } from "../../src/services/cloudroom/events.js";
import { acceptGpuOffer, gpuOffer } from "../../src/services/cloudroom/gpu-offer.js";
import { GpuApprovals } from "../../src/services/cloudroom/gpu.js";
import { PendingInteractionLifecycle, type PluginInteractionResult } from "../../src/services/interactions/pending-interactions.js";
import { seedHostSession, seedProjectWithSource, seedThreadFixture, seedThreadRuntimeState } from "../helpers/seed.js";
import { createTestAppHarness, type TestAppHarness } from "../helpers/test-app.js";

// The GPU approval card (docs/scopes/gpus.md). A Cloud agent controls its sandbox, so Core's `gpu_request` record may
// say anything: only its session ID counts, and the card and the limit the user approves come from the website.
const id = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
const card = (max_credits: number, session = id) => ({
  id: session, title: "Use a GPU?",
  payload: { gpu: "4x H100 80 GB", name: "H100", count: 4, cpu: 32, memory: 192, disk: 100, hours: 8, purpose: "Train", credits_per_hour: 40_000, max_credits, credits_left: 400_000 },
});
const record = (data: unknown) => ({ sequence: 7, session_id: "cr_session", kind: "gpu_request", data: data as never, timestamp_ms: Date.now() });

function harness(website: (body: Record<string, unknown>) => Promise<unknown>, answer: PluginInteractionResult = { outcome: "submitted", value: { approve: true } }) {
  const shown: unknown[] = [], calls: Record<string, unknown>[] = [];
  const pendingInteractions = { requestPluginInteraction: async (args: { payload: unknown }) => { shown.push(args.payload); return answer; } };
  const approvals = new GpuApprovals({ pendingInteractions: pendingInteractions as never }, async body => { calls.push(body); return website(body); });
  return { approvals, shown, calls };
}

it("shows a Cloud thread's card from the website, not from Core's record, and approves the website's limit", async () => {
  const { approvals, shown, calls } = harness(async body => body.card ? { approval: card(320_000) } : { status: "starting" });
  approvals.follow("thr_cloud", record({ ...card(500), payload: { ...card(500).payload, gpu: "1x RTX 4000 20 GB", count: 1 } }));
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[0]).toEqual({ card: id });
  expect(shown).toEqual([{ ...card(320_000).payload, id }]);
  expect(calls[1]).toEqual({ decide: { id, approve: true, max_credits: 320_000 } });
});

it("shows nothing without the website's card for that session", async () => {
  for (const reply of [{}, { approval: card(320_000, "0b1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f") }]) {
    const { approvals, shown, calls } = harness(async () => reply);
    approvals.follow("thr_cloud", record({ id }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(shown).toEqual([]);
    expect(calls).toEqual([{ card: id }]);
  }
  const { approvals, calls } = harness(async () => ({ approval: card(320_000) }));
  approvals.follow("thr_cloud", record({ id: "not-a-session" }));
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(calls).toEqual([]);
});

it("asks the website once per session at a time, and again after a failed call", async () => {
  let fail = true;
  const { approvals, shown, calls } = harness(async body => {
    if (!body.card) return { status: "starting" };
    if (fail) throw new Error("offline");
    return { approval: card(320_000) };
  });
  approvals.follow("thr_cloud", record({ id }));
  approvals.follow("thr_cloud", record({ id }));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(shown).toEqual([]);
  fail = false;
  approvals.follow("thr_cloud", record({ id }));
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  expect(shown).toHaveLength(1);
});

it("answers a Local thread's card with that card's limit, and a dismissal denies", async () => {
  const approved = harness(async () => ({ status: "starting" }));
  approved.approvals.show("thr_local", card(9_000));
  await vi.waitFor(() => expect(approved.calls).toEqual([{ decide: { id, approve: true, max_credits: 9_000 } }]));
  const dismissed = harness(async () => ({ status: "stopped" }), { outcome: "cancelled", reason: "user" });
  dismissed.approvals.show("thr_local", card(9_000));
  await vi.waitFor(() => expect(dismissed.calls).toEqual([{ decide: { id, approve: false, max_credits: 9_000 } }]));
  expect(dismissed.shown).toEqual([{ ...card(9_000).payload, id }]);
});

it("closes a card whose request stopped waiting, never as a Deny, and keeps it through an outage", async () => {
  // The card stays open until something aborts it, like the app's real card.
  const calls: Record<string, unknown>[] = [];
  let pending: unknown = true;
  const requestPluginInteraction = (args: { signal?: AbortSignal }) => new Promise<PluginInteractionResult>((resolve) =>
    args.signal?.addEventListener("abort", () => resolve({ outcome: "cancelled", reason: "request-aborted" })));
  const approvals = new GpuApprovals({ pendingInteractions: { requestPluginInteraction } as never }, async (body) => {
    calls.push(body);
    if (pending instanceof Error) throw pending;
    return { pending };
  });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    approvals.show("thr_local", card(9_000));
    await vi.advanceTimersByTimeAsync(0);
    // Another thread's stop leaves this card alone, and a website outage keeps it.
    await approvals.recheck("thr_other");
    pending = new Error("offline");
    await approvals.recheck("thr_local");
    expect(calls).toEqual([{ card: id, check: true }]);
    // The agent cancelled it: the minute's re-check closes the card, and nothing answers it.
    pending = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual([{ card: id, check: true }, { card: id, check: true }]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("shows a Cloud thread's sandbox resize card from the website and approves the displayed target size", async () => {
  const resizeCalls: Record<string, unknown>[] = [], shown: unknown[] = [];
  const resizeCard = {
    id, title: "Resize sandbox to 8 vCPU / 16 GB RAM",
    payload: { from_vcpus: 4, from_memory_gb: 8, target_vcpus: 8, target_memory_gb: 16, target_memory_mib: 16384, extra_ram_credits_per_hour: 600, credits_left: 50_000, reason: "Build OOMed" },
  };
  const pendingInteractions = { requestPluginInteraction: async (args: { rendererId: string; payload: unknown; signal: AbortSignal }) => { shown.push(args); return (args.signal.aborted ? { outcome: "cancelled", reason: "request-aborted" } : { outcome: "submitted", value: { approve: true } }) as PluginInteractionResult; } };
  let failOnce = true;
  const approvals = new GpuApprovals(
    { pendingInteractions: pendingInteractions as never },
    async () => ({}),
    async (body) => {
      // The minute's check lands while the resize applies, so nothing waits then. The failed try still brings the card back.
      if (body.check) return { pending: false };
      resizeCalls.push(body);
      if (body.card) return { approval: resizeCard };
      if (failOnce) { failOnce = false; await approvals.recheck(); throw new Error("Turn still finishing"); }
      return { status: "applied" };
    },
  );
  approvals.followResize("thr_cloud", { sequence: 8, session_id: "cr_session", kind: "sandbox_resize_request", data: { id, target_vcpus: 4 } as never, timestamp_ms: Date.now() });
  await vi.waitFor(() => expect(resizeCalls).toHaveLength(4));
  expect(resizeCalls[0]).toEqual({ card: id });
  expect(shown[0]).toEqual(expect.objectContaining({ rendererId: "sandbox-resize-approval", payload: { ...resizeCard.payload, id } }));
  expect(shown[1]).toEqual(expect.objectContaining({ rendererId: "sandbox-resize-approval", payload: { ...resizeCard.payload, id, error: "Turn still finishing" } }));
  expect(resizeCalls[1]).toEqual({ decide: { id, approve: true, target_vcpus: 8, target_memory_mib: 16384 } });
  expect(resizeCalls[3]).toEqual({ decide: { id, approve: true, target_vcpus: 8, target_memory_mib: 16384 } });
});

// The "50x faster on a GPU" chip on a slow command (docs/scopes/gpus.md, "Slow jobs offer a GPU").
let app: TestAppHarness;
afterEach(async () => { vi.restoreAllMocks(); await app?.cleanup(); });

/** A busy Claude Code thread, written from the records its sandbox sends. `asked`: what the website gets to judge. */
async function slowThread(another?: { projectId?: string }) {
  if (!another) app = await createTestAppHarness();
  const { sandboxes } = cloudroom(app.deps), projectId = another?.projectId ?? seedProjectWithSource(app.deps, { hostId: seedHostSession(app.deps).host.id }).project.id;
  const { id: threadId } = createThread(app.db, app.hub, { projectId, providerId: "claude-code", executionTarget: "cloud", status: "active" });
  app.db.insert(cloudroomThreads).values({ threadId, coreUrl: `sandbox:${threadId}`, sessionId: threadId, startRequestId: threadId, nativeId: threadId, model: "claude-opus-5-5", reasoning: "medium" }).run();
  vi.spyOn(sandboxes, "currentPlan").mockReturnValue("pro");
  const asked = vi.spyOn(sandboxes, "gpuOffer").mockResolvedValue({ offer: { label: "50x faster on a GPU", title: "Move it", note: "RTX 4090", start: ["start"], say: "Run this on the GPU instead.", tell: "Use {id}" } });
  let sequence = 0, turn = "", clock = Date.now();
  const record = (kind: string, data: object, native?: object) => projectRecords(app.db, threadId, [{ sequence: ++sequence, timestamp_ms: clock, session_id: threadId, kind,
    data: { harness: "claude-code", request_id: turn, item_id: `${sequence}`, ...data }, ...(native ? { native: JSON.stringify(native) } : {}) } as SessionRecord]);
  return {
    threadId, projectId, sandboxes, asked,
    turn() { turn = `turn-${sequence}`; record("receipt", { command: "prompt", state: "accepted", input: { text: "Go" } }); record("state", { state: "starting_turn" }); record("state", { state: "running" }); },
    say: (text: string) => record("item_completed", { item_type: "text", text }),
    /** Starts a command, in the background when it has a name. Returns what the chip asks with. */
    run(command: string, name?: string) {
      record("item_started", { item_type: "tool_use", tool_name: "Bash", input: { command, ...(name ? { description: name, run_in_background: true } : {}) } });
      if (!name) return { threadId, itemId: `${turn}:${sequence}` };
      record("native_event", { type: "system" }, { type: "system", subtype: "task_started", task_type: "local_bash", task_id: "job", description: name });
      return { threadId, itemId: "task:job" };
    },
    end({ itemId }: { itemId: string }, minutes: number, status = "completed") {
      clock += minutes * 60_000;
      if (itemId === "task:job") record("native_event", { type: "system" }, { type: "system", subtype: "task_notification", task_id: "job", status });
      else record("item_completed", { item_id: itemId.split(":")[1], item_type: "tool_use", tool_name: "Bash", is_error: status === "failed" });
    },
  };
}

it("judges a slow command by its own turn's words, never by older ones", async () => {
  const { threadId, turn, say, run, asked } = await slowThread();
  turn(); say("Done. All 240 frames are rendered.");
  turn(); expect(await gpuOffer(app.deps, run("python run.py"))).toBeNull();
  say("Training the classifier."); expect(await gpuOffer(app.deps, run("python main.py"))).toMatchObject({ label: "50x faster on a GPU" });
  expect(asked.mock.calls).toEqual([[{ thread: threadId, command: "python main.py", said: "Training the classifier." }]]);
});

it("skips GPU offers on shared-sandbox threads whose Core runs under the parent thread", async () => {
  const { threadId, turn, run, asked, sandboxes } = await slowThread();
  app.db.update(cloudroomThreads).set({ coreUrl: "sandbox:thr_parent" }).where(eq(cloudroomThreads.threadId, threadId)).run();
  turn();
  const job = run("blender -b film.blend -a");
  const gpuSpy = vi.spyOn(sandboxes, "gpu");
  expect(await gpuOffer(app.deps, job)).toBeNull();
  expect(asked).not.toHaveBeenCalled();
  await expect(acceptGpuOffer(app.deps, job)).rejects.toThrow("This GPU offer is no longer available.");
  expect(gpuSpy).not.toHaveBeenCalled();
});

it("offers a GPU for inference in the sandbox but skips the same job on the user's computer", async () => {
  const { turn, run, end, asked } = await slowThread();
  turn();
  const command = "python inference.py --model llama --prompt 'Explain room-cli mac run'";
  const mac = run(`room-cli mac run "${command}"`);
  expect(await gpuOffer(app.deps, mac)).toBeNull();
  expect(await gpuOffer(app.deps, run(`FOO="a b" room-cli local run "${command}"`))).toBeNull();
  end(mac, 6);
  const cloud = run(command);
  expect(await gpuOffer(app.deps, { ...cloud, early: true })).toBeNull();
  expect(asked).not.toHaveBeenCalled();
  expect(await gpuOffer(app.deps, cloud)).toMatchObject({ label: "50x faster on a GPU" });
});

it("judges a background job by its real command, not only by the agent's name for it", async () => {
  const { threadId, turn, say, run, asked } = await slowThread();
  turn(); say("On it."); const job = run("whisper talk.mp3", "Write down the interview");
  say("It runs in the background, so I'll write the README."); await gpuOffer(app.deps, job);
  expect(asked.mock.calls).toEqual([[{ thread: threadId, command: "whisper talk.mp3", said: "On it.\nWrite down the interview" }]]);
});

it("offers a GPU right away when a job that took minutes starts again in another chat", async () => {
  const last = await slowThread();
  last.turn(); last.end(last.run(7 as never), 6); /* A tool whose `command` isn't text never stops the chat. */ last.end(last.run("blender -b film.blend -f 1"), 21); last.end(last.run("python whisper_all.py", "Transcribe the calls"), 7); last.end(last.run("whisper talk.mp3"), 9);
  const { threadId, turn, run, asked } = await slowThread(last);
  turn(); expect(await gpuOffer(app.deps, { ...run("cd /code && xvfb-run -a blender -b film.blend -P lights.py -f 2"), early: true })).toMatchObject({ label: "50x faster on a GPU" });
  await gpuOffer(app.deps, { ...run("pip install -q torch && nohup python3 -u whisper_all.py --lang de &"), early: true });
  expect(asked.mock.calls).toEqual([
    [{ thread: threadId, command: "cd /code && xvfb-run -a blender -b film.blend -P lights.py -f 2", said: "", earlier: { command: "blender -b film.blend -f 1", ms: 21 * 60_000 }, early: true }],
    [{ thread: threadId, command: "pip install -q torch && nohup python3 -u whisper_all.py --lang de &", said: "", earlier: { command: "python whisper_all.py", ms: 7 * 60_000 }, early: true }],
  ]);
  // An early no, still on its way at 30 seconds, answers every early ask but not the normal one.
  const job = run("uv run whisper --help"), early = { ...job, early: true }; asked.mockResolvedValueOnce({ offer: null });
  expect(await Promise.all([early, early, job].map((item) => gpuOffer(app.deps, item)))).toEqual([null, null, expect.objectContaining({ label: "50x faster on a GPU" })]);
});

it.each([["a quick run", 4], ["a failed run", 21, "failed"], ["another program", 21, "completed", "python train.py"], ["another project", 21, "completed", "blender -b a.blend", {}]] as const)("waits the 30 seconds after %s", async (_case, minutes, status = "completed", command = "blender -b a.blend", other = undefined) => {
  const last = await slowThread(); last.turn(); last.end(last.run(command), minutes, status);
  const { threadId, turn, run, asked } = await slowThread(other ?? last); turn(); const job = run("blender -b a.blend");
  expect(await gpuOffer(app.deps, { ...job, early: true })).toBeNull(); expect(asked).not.toHaveBeenCalled();
  await gpuOffer(app.deps, job); expect(asked.mock.calls).toEqual([[{ thread: threadId, command: "blender -b a.blend", said: "" }]]);
});

it.each(["card", "approved budget"])("stops the GPU and says why when the agent can't be reached (%s)", async (approval) => {
  const { turn, run, sandboxes } = await slowThread(), card = approval === "card", calls: unknown[] = [];
  turn(); const job = run("blender -b a.blend -a"); await gpuOffer(app.deps, job);
  vi.spyOn(sandboxes, "gpu").mockImplementation(async ({ argv, decide }) => {
    calls.push(argv ?? "approve");
    return decide ? { status: "starting" } : { output: "", exit_code: 0, next: { argv: ["wait", id] }, ...(card ? { approval: { id, title: "Use a GPU?", payload: { max_credits: 1 } } } : {}) };
  });
  vi.spyOn(app.deps.pendingInteractions, "requestPluginInteraction").mockResolvedValue({ outcome: "submitted", value: { approve: true } });
  vi.spyOn(cloudroom(app.deps), "control").mockRejectedValue(new Error("offline"));
  const problem = "Your agent couldn't be reached, so the GPU was stopped. Send it a message to go on.", click = acceptGpuOffer(app.deps, job);
  if (card) await click; else await expect(click).rejects.toThrow(problem);
  if (card) await vi.waitFor(() => expect(app.db.select().from(events).where(eq(events.type, "system/error")).all().map((row) => JSON.parse(row.data).detail)).toEqual([problem]));
  expect(calls).toEqual([["start"], ...(card ? ["approve"] : []), ["stop", id]]);
});

it("does not report the GPU as stopped when stop returns a non-zero exit_code", async () => {
  const { turn, run, sandboxes } = await slowThread();
  turn(); const job = run("blender -b a.blend -a"); await gpuOffer(app.deps, job);
  vi.spyOn(sandboxes, "gpu").mockImplementation(async ({ argv }) =>
    Array.isArray(argv) && argv[0] === "stop"
      ? { output: "GPUs are briefly unavailable.\n", exit_code: 1 }
      : { output: "", exit_code: 0, next: { argv: ["wait", id] } });
  vi.spyOn(cloudroom(app.deps), "control").mockRejectedValue(new Error("offline"));
  await expect(acceptGpuOffer(app.deps, job)).rejects.toThrow("Your agent couldn't be reached, so the GPU will stop by itself once it sits idle. Send it a message to go on.");
});

// Production, 2026-12-28: the GPU sold out between the card and the click. The card closed, and nobody heard why.
it.each([false, true])("brings the card back with the error while it still waits, then tells a Local agent why the GPU didn't start (heard: %s)", async (heard) => {
  app = await createTestAppHarness();
  const { thread, environment } = seedThreadFixture(app), { gpuApprovals, sandboxes } = cloudroom(app.deps), cards = app.deps.pendingInteractions;
  seedThreadRuntimeState(app.deps, { environmentId: environment.id, threadId: thread.id, providerThreadId: "native" });
  const open = () => cards.listPendingThreadInteractions(thread.id), errors = ["The website can't be reached.", "The GPU could not start: out of stock."];
  vi.spyOn(sandboxes, "gpu").mockImplementation(async ({ decide, check }) => {
    if (decide) throw new Error(errors.shift());
    return check ? { pending: false, heard } : errors.length ? { approval: card(9_000) } : {};
  });
  const approve = () => cards.respondToInteraction({ threadId: thread.id, interactionId: open()[0]!.id, value: { approve: true } });
  gpuApprovals.show(thread.id, card(9_000));
  approve();
  await vi.waitFor(() => expect(open()[0]?.payload).toMatchObject({ data: { error: "The website can't be reached." } }));
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  approve();
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  const notes = () => app.db.select().from(events).where(eq(events.type, "client/turn/requested")).all().map((row) => JSON.parse(row.data)).filter((data) => data.initiator === "system");
  if (heard) await new Promise((resolve) => setTimeout(resolve, 100));
  await vi.waitFor(() => expect(notes().map((data) => data.input[0].text)).toEqual(heard ? [] : ["[Cloudroom] The GPU could not start: out of stock."]));
  expect(open()).toEqual([]);
});

it("waits while another card is open, and comes back after the app quits or crashes", async () => {
  const { threadId, sandboxes } = await slowThread(), cards = app.deps.pendingInteractions;
  vi.spyOn(sandboxes, "gpu").mockResolvedValue({ approval: card(9_000) });
  const open = () => cards.listPendingThreadInteractions(threadId).map(({ origin }) => (origin as { pluginId: string }).pluginId);
  const other = new AbortController();
  void cards.requestPluginInteraction({ pluginId: "secrets", rendererId: "secret-request", threadId, title: "Key?", payload: {}, timeoutMs: 60_000, signal: other.signal });
  cloudroom(app.deps).gpuApprovals.follow(threadId, record({ id }));
  await vi.waitFor(() => expect(sandboxes.gpu).toHaveBeenCalled());
  expect(open()).toEqual(["secrets"]);
  other.abort();
  await vi.waitFor(() => expect(open()).toEqual(["gpu"]), 5_000);
  for (const close of [() => cards.interruptPluginInteractions("gpu"), () => new PendingInteractionLifecycle(app.deps).start()]) {
    close();
    expect(open()).toEqual([]);
    new GpuApprovals(app.deps, (body) => sandboxes.gpu(body)).reopen();
    await vi.waitFor(() => expect(open()).toEqual(["gpu"]));
  }
});
