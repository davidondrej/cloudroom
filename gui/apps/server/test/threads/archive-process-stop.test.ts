import { HUMAN_CLICK_THREAD_HEADER } from "@cloudroom/config/human-click";
import { getThread, listEvents, threads } from "@cloudroom/db";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { scheduleArchivedThreadProcessStop } from "../../src/services/threads/thread-commands.js";
import { reconcileDaemonReportedThreads } from "../../src/services/threads/thread-lifecycle.js";
import {
  listQueuedThreadCommands,
  registerTestHostRpcCapture,
  reportQueuedCommandError,
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import { onDaemonSocketOpen } from "../../src/ws/daemon-protocol.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

afterEach(() => vi.useRealTimers());

it("stops an archived thread's processes only for its latest archive", async () => {
  await withTestHarness(async (harness) => {
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, {
      hostId: host.id,
    });
    const environment = seedEnvironment(harness.deps, {
      hostId: host.id,
      projectId: project.id,
      environmentProviderId: "personal-workspace",
      isGitRepo: false,
    });
    const thread = seedThread(harness.deps, {
      environmentId: environment.id,
      projectId: project.id,
      status: "idle",
    });
    const archive = (archivedAt: number) => {
      harness.deps.db
        .update(threads)
        .set({ archivedAt })
        .where(eq(threads.id, thread.id))
        .run();
      scheduleArchivedThreadProcessStop(harness.deps, {
        threadId: thread.id,
        archivedAt,
        environment,
      });
    };

    vi.useFakeTimers({ toFake: ["setTimeout"] });
    archive(1_000);
    archive(2_000);
    vi.advanceTimersByTime(10_000);
    vi.useRealTimers();

    const queued = await waitForQueuedCommand(
      harness,
      ({ command }) => command.type === "thread.processes.stop",
    );
    expect(queued.command).toEqual({
      type: "thread.processes.stop",
      environmentId: environment.id,
      threadId: thread.id,
    });
    expect(
      listQueuedThreadCommands(harness, "thread.processes.stop", thread.id),
    ).toHaveLength(1);
  });
});

it("lets a thread that archives itself finish its turn, then stops it (#2880)", async () => {
  await withTestHarness(async (harness) => {
    const { host, session } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, {
      hostId: host.id,
    });
    const environment = seedEnvironment(harness.deps, {
      hostId: host.id,
      projectId: project.id,
      environmentProviderId: "personal-workspace",
      isGitRepo: false,
    });
    const seed = () =>
      seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        status: "active",
      });
    const ends = seed();
    const lingers = seed();
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
    });
    for (const thread of [ends, lingers]) {
      const response = await harness.app.request(
        `/api/v1/threads/${thread.id}/archive-all`,
        { method: "POST", headers: { [HUMAN_CLICK_THREAD_HEADER]: thread.id } },
      );
      expect(response.status).toBe(200);
    }
    const stops = (threadId: string) =>
      listQueuedThreadCommands(harness, "thread.stop", threadId);
    expect([...stops(ends.id), ...stops(lingers.id)]).toEqual([]);

    // One agent's turn ends; the other keeps working past 2 minutes.
    harness.deps.db
      .update(threads)
      .set({ status: "idle" })
      .where(eq(threads.id, ends.id))
      .run();
    vi.advanceTimersByTime(12_000);
    expect([...stops(ends.id), ...stops(lingers.id)]).toEqual([]);
    vi.advanceTimersByTime(120_000);
    vi.useRealTimers();

    // The finished one is never interrupted, yet its processes still stop; the other stops, as every archive did.
    await waitForQueuedCommand(
      harness,
      ({ command }) =>
        command.type === "thread.processes.stop" && command.threadId === ends.id,
    );
    const interrupt = await waitForQueuedCommand(
      harness,
      ({ command }) => command.type === "thread.stop" && command.threadId === lingers.id,
    );
    expect(stops(ends.id)).toEqual([]);
    expect(
      listQueuedThreadCommands(harness, "thread.processes.stop", ends.id),
    ).toHaveLength(1);
    // Its stop is marked as archive's, so a loop tells it apart from a Stop.
    const stopEvent = listEvents(harness.db, { threadId: lingers.id }).find(
      (event) => event.type === "system/thread/interrupted",
    );
    expect(JSON.parse(stopEvent!.data)).toMatchObject({ archived: true });
    // A stop the host fails is confirmed with an immediate one, so the thread settles and its loop goes on (#4186).
    await reportQueuedCommandError(harness, interrupt, {
      errorCode: "rpc_timeout",
      errorMessage: "The agent did not answer.",
    });
    const confirm = await waitForQueuedCommand(
      harness,
      ({ command }) =>
        command.type === "thread.stop" &&
        command.threadId === lingers.id &&
        command.immediate === true,
    );
    await reportQueuedCommandSuccess(harness, confirm, {
      providerCheckpointId: null,
    });
    await expect
      .poll(() => getThread(harness.db, lingers.id)?.status)
      .toBe("idle");

    // A restart loses the wait. The daemon reconnects with its session first, its socket after; meanwhile the
    // turn may have failed. Once the socket is registered, an archived thread still at work is stopped.
    const restarts = seed();
    await harness.app.request(`/api/v1/threads/${restarts.id}/archive-all`, {
      method: "POST",
      headers: { [HUMAN_CLICK_THREAD_HEADER]: restarts.id },
    });
    harness.hub.unregisterDaemon(session.id);
    harness.deps.db
      .update(threads)
      .set({ status: "error" })
      .where(eq(threads.id, restarts.id))
      .run();
    await reconcileDaemonReportedThreads(harness.deps, {
      activeThreadIds: [restarts.id],
      turnEndedThreadIds: [],
      hostId: host.id,
      sessionId: session.id,
      sameDaemonInstance: false,
    });
    onDaemonSocketOpen(harness.deps, {
      hostId: host.id,
      sessionId: session.id,
      socket: registerTestHostRpcCapture(harness, {
        hostId: host.id,
        sessionId: session.id,
      }),
    });
    await waitForQueuedCommand(
      harness,
      ({ command }) => command.type === "thread.stop" && command.threadId === restarts.id,
    );
  });
});
