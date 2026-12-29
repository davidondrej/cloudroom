import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  cloudroomCommands,
  cloudroomThreads,
  createThread,
  environments,
  getEnvironment,
  getLatestThreadSequence,
  getThread,
  listEvents,
  threads,
} from "@cloudroom/db";
import {
  encodeClientTurnRequestIdNumber,
  THREAD_HARNESS_SWITCH_OPERATION,
  threadScope,
  type PromptInput,
} from "@cloudroom/domain";
import { createDeferredPromise } from "@cloudroom/test-helpers";
import { describe, expect, it, vi } from "vitest";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import type { CloudRuntime } from "../../src/services/cloudroom/runtime.js";
import { setMacAccess } from "../../src/services/cloudroom/previews.js";
import {
  adoptMovedThreadAttachments,
  validatePromptAttachmentReferences,
} from "../../src/services/projects/attachments.js";
import { resolveDeferredFirstTurnContext } from "../../src/services/threads/deferred-first-turn-context.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { handleUpdateEnvironmentDirectoryToolCall } from "../../src/services/threads/thread-environment-directory.js";
import { moveThreadToProject } from "../../src/services/threads/thread-move.js";
import {
  hasPendingDirectorySwitch,
  hasPendingWorktreeAutoContinue,
  requestThreadWorktreeMove,
} from "../../src/services/threads/thread-worktree-move.js";
import {
  listQueuedCommands,
  registerTestHostRpcCapture,
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import { installFakeGitWorktreeProvider } from "../helpers/environment-provider.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedQueuedMessage,
  seedStoredEvent,
  seedThread,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function seedTwoProjects(harness: TestAppHarness, status: "idle" | "active") {
  const { host } = seedHostSession(harness.deps);
  const { project: from } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    name: "legal",
    path: "/tmp/move-from",
  });
  const { project: to } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    name: "cloudroom",
    path: "/tmp/move-to",
  });
  const oldEnvironment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: from.id,
    path: "/tmp/move-from",
    environmentProviderId: "git-worktree",
    providerOwnsPath: true,
  });
  const newEnvironment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: to.id,
    path: "/tmp/move-to",
  });
  const thread = seedThread(harness.deps, {
    projectId: from.id,
    environmentId: oldEnvironment.id,
    status,
  });
  seedStoredEvent(harness.deps, {
    threadId: thread.id,
    sequence: 1,
    type: "client/turn/requested",
    scope: threadScope(),
    data: {
      direction: "outbound",
      requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
      input: [{ type: "text", text: "Draft the contract", mentions: [] }],
      target: { kind: "thread-start" },
      execution: {
        model: "gpt-5",
        serviceTier: "default",
        reasoningLevel: "medium",
        permissionMode: "full",
        source: "client/turn/requested",
      },
      initiator: "user",
      senderThreadId: null,
      request: { method: "turn/start", params: {} },
      source: "tell",
    },
  });
  return { thread, to, oldEnvironment, newEnvironment };
}

function move(harness: TestAppHarness, threadId: string, projectId: string) {
  return harness.app.request(`/api/v1/threads/${threadId}/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId }),
  });
}

const MOVING =
  "This thread is moving to another project. Send again in a moment.";

async function sendText(harness: TestAppHarness, threadId: string) {
  const response = await harness.app.request(
    `/api/v1/threads/${threadId}/send`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        input: [{ type: "text", text: "Mid-move" }],
        mode: "auto",
      }),
    },
  );
  return {
    status: response.status,
    body: (await response.json()) as { message?: string },
  };
}

function seedCloudThread(harness: TestAppHarness, status: "idle" | "active") {
  const { host } = seedHostSession(harness.deps);
  const { project: from } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    name: "app",
    path: "/tmp/move-from",
  });
  const { project: to } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    name: "keys",
    path: "/tmp/move-to",
  });
  const thread = createThread(harness.db, harness.hub, {
    projectId: from.id,
    executionTarget: "cloud",
    providerId: "codex",
    status,
  });
  const moveProject = vi
    .spyOn(cloudroom(harness.deps), "moveProject")
    .mockResolvedValue(null);
  return { thread, from, to, moveProject };
}

function refusedMoves(harness: TestAppHarness, threadId: string) {
  return listEvents(harness.db, { threadId }).filter((event) => {
    const data = JSON.parse(event.data) as {
      operation?: string;
      status?: string;
    };
    return (
      event.type === "system/operation" &&
      data.operation === "thread_move" &&
      data.status === "failed"
    );
  });
}

async function releaseOldRuntime(harness: TestAppHarness, threadId: string) {
  const stop = await waitForQueuedCommand(
    harness,
    ({ command }) =>
      command.type === "thread.stop" && command.threadId === threadId,
  );
  await reportQueuedCommandSuccess(harness, stop, {
    providerCheckpointId: null,
  });
}

describe("thread move", () => {
  it("moves the label and folder together, keeps the old worktree, and seeds the new project", async () => {
    await withTestHarness(async (harness) => {
      const { thread, to, oldEnvironment, newEnvironment } = seedTwoProjects(
        harness,
        "idle",
      );

      const pending = move(harness, thread.id, "Cloudroom");
      await releaseOldRuntime(harness, thread.id);
      const response = await pending;

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        moved: true,
        previousPath: "/tmp/move-from",
      });
      const moved = getThread(harness.db, thread.id);
      expect(moved?.projectId).toBe(to.id);
      expect(moved?.environmentId).toBe(newEnvironment.id);
      const switches = listEvents(harness.db, { threadId: thread.id }).filter(
        (event) =>
          event.type === "system/operation" &&
          JSON.parse(event.data).operation === "harness_switch",
      );
      expect(switches).toHaveLength(1);
      const seed = (
        JSON.parse(switches[0]!.data) as { metadata: { seed: PromptInput[] } }
      ).metadata.seed;
      expect(seed).toHaveLength(2);
      await validatePromptAttachmentReferences({
        dataDir: harness.config.dataDir,
        projectId: to.id,
        input: seed,
      });
      expect(getEnvironment(harness.db, oldEnvironment.id)).toMatchObject({
        environmentProviderId: null,
        retireAt: null,
      });
    });
  });

  it.each([
    ["personal-workspace", null],
    ["git-worktree", "git-worktree"],
  ])(
    "moves off a %s folder shared only by an archived thread still stopping; its provider becomes %s (#1955)",
    async (providerId, after) => {
    await withTestHarness(async (harness) => {
      const { thread, oldEnvironment } = seedTwoProjects(harness, "idle");
      harness.db
        .update(environments)
        .set({ environmentProviderId: providerId })
        .where(eq(environments.id, oldEnvironment.id))
        .run();
      const sibling = seedThread(harness.deps, {
        projectId: thread.projectId,
        environmentId: oldEnvironment.id,
      });
      harness.db
        .update(threads)
        .set({ archivedAt: Date.now(), status: "stopping" })
        .where(eq(threads.id, sibling.id))
        .run();

      const pending = move(harness, thread.id, "Cloudroom");
      await releaseOldRuntime(harness, thread.id);
      expect((await pending).status).toBe(200);
      // A detached Personal folder is never removed; a worktree stays with
      // its provider, so main's save-and-park cleanup runs once it stops.
      expect(
        getEnvironment(harness.db, oldEnvironment.id)?.environmentProviderId,
      ).toBe(after);
    });
  },
  );

  it("waits for a running turn to end, then moves", async () => {
    await withTestHarness(async (harness) => {
      const { thread, to } = seedTwoProjects(harness, "active");

      const response = await move(harness, thread.id, to.id);

      expect(await response.json()).toMatchObject({ moved: false });
      expect(getThread(harness.db, thread.id)?.projectId).not.toBe(to.id);
      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      const ready = runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });
      await releaseOldRuntime(harness, thread.id);
      await ready;
      expect(getThread(harness.db, thread.id)?.projectId).toBe(to.id);
    });
  });

  it("brings a kept draft's attachment from the old project when it is queued after the move (#3547)", async () => {
    await withTestHarness(async (harness) => {
      const { thread, to } = seedTwoProjects(harness, "idle");
      const attachments = join(harness.config.dataDir, "attachments");
      mkdirSync(join(attachments, thread.projectId), { recursive: true });
      writeFileSync(join(attachments, thread.projectId, "draft-1.png"), "png");

      const pending = move(harness, thread.id, to.id);
      await releaseOldRuntime(harness, thread.id);
      expect((await pending).status).toBe(200);

      const response = await harness.app.request(
        `/api/v1/threads/${thread.id}/queued-messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            input: [{ type: "localImage", path: "draft-1.png" }],
            hardQueue: true,
          }),
        },
      );
      expect(response.status).toBe(201);
      expect(
        readFileSync(join(attachments, to.id, "draft-1.png"), "utf8"),
      ).toBe("png");
    });
  });

  it.each([
    { sourceHistory: "unrelated", wasAssigned: false, status: 400 },
    { sourceHistory: "previously assigned", wasAssigned: true, status: 201 },
  ])("checks old move records when the source is $sourceHistory", async ({ wasAssigned, status }) => {
    await withTestHarness(async (harness) => {
      const { thread, to: source, newEnvironment: sourceEnvironment } =
        seedTwoProjects(harness, "idle");
      const attachments = join(harness.config.dataDir, "attachments");
      const name = "draft-note.txt";
      mkdirSync(join(attachments, source.id), { recursive: true });
      writeFileSync(join(attachments, source.id, name), "fixture");
      if (wasAssigned) {
        seedEvent(harness.deps, {
          threadId: thread.id,
          sequence: 2,
          environmentId: sourceEnvironment.id,
          type: "system/error",
          scope: threadScope(),
          data: { message: "Earlier diagnostic" },
        });
      }
      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 3,
        environmentId: thread.environmentId,
        scope: threadScope(),
        type: "system/operation",
        data: {
          operation: THREAD_HARNESS_SWITCH_OPERATION,
          operationId: "old-operation",
          status: "completed",
          message: "Move",
          metadata: { fromProject: source.id, toProject: thread.projectId },
        },
      });

      const response = await harness.app.request(
        `/api/v1/threads/${thread.id}/queued-messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: [{ type: "localFile", path: name }], hardQueue: true }),
        },
      );
      expect(response.status).toBe(status);
      expect(existsSync(join(attachments, thread.projectId, name))).toBe(wasAssigned);
    });
  });

  it.each([
    { history: "after the Cloud start", offset: 1, teleported: false, recovered: true },
    { history: "before the Cloud start", offset: -1, teleported: false, recovered: false },
    { history: "copied from Local", offset: 1, teleported: true, recovered: false },
  ])("checks a legacy Cloud move $history", async ({ offset, teleported, recovered }) => {
    await withTestHarness(async (harness) => {
      const { thread, to: source } = seedCloudThread(harness, "idle");
      const start = thread.createdAt;
      harness.db.insert(cloudroomThreads).values({
        threadId: thread.id, coreUrl: `sandbox://${thread.id}`,
        startRequestId: "cloud-start", model: "test", reasoning: "default",
      }).run();
      harness.db.insert(cloudroomCommands).values({
        id: `first_${thread.id}`, threadId: thread.id, command: "prompt",
        input: "{}", createdAt: start,
      }).run();
      if (teleported) {
        harness.db.insert(cloudroomCommands).values({
          id: "local-transfer", threadId: thread.id, command: "teleport",
          input: "{}", createdAt: start,
        }).run();
      }
      seedStoredEvent(harness.deps, {
        threadId: thread.id, sequence: 1, createdAt: start + offset,
        type: "system/operation", scope: threadScope(), environmentId: null,
        data: {
          operation: THREAD_HARNESS_SWITCH_OPERATION, operationId: "legacy-cloud-move",
          status: "completed", message: "Move",
          metadata: { fromProject: source.id, toProject: thread.projectId },
        },
      });
      const attachments = join(harness.config.dataDir, "attachments");
      const name = "cloud-draft.txt";
      mkdirSync(join(attachments, source.id), { recursive: true });
      writeFileSync(join(attachments, source.id, name), "fixture");

      await adoptMovedThreadAttachments(harness.deps, {
        threadId: thread.id, projectId: thread.projectId, input: [{ type: "localFile", path: name }],
      });
      expect(existsSync(join(attachments, thread.projectId, name))).toBe(recovered);
    });
  });

  it("tells a Local send during a move that the thread is moving (#3547)", async () => {
    await withTestHarness(async (harness) => {
      const { thread, to } = seedTwoProjects(harness, "idle");
      const pending = move(harness, thread.id, to.id);
      const stop = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );

      expect(await sendText(harness, thread.id)).toMatchObject({
        status: 409,
        body: { message: MOVING },
      });
      await reportQueuedCommandSuccess(harness, stop, {
        providerCheckpointId: null,
      });
      expect((await pending).status).toBe(200);
    });
  });

  it("tells a Cloud send during a move that the thread is moving, not switching agents (#3547)", async () => {
    await withTestHarness(async (harness) => {
      const { thread, to, moveProject } = seedCloudThread(harness, "idle");
      const entry = (
        cloudroom(harness.deps) as unknown as { rt: CloudRuntime }
      ).rt.state(thread.id);
      const switching = createDeferredPromise<void>();
      const release = createDeferredPromise<void>();
      moveProject.mockImplementation(async () => {
        entry.switching = true; // As the real move's session restart does.
        switching.resolve();
        await release.promise.finally(() => (entry.switching = false));
        return null;
      });
      const pending = move(harness, thread.id, to.id);
      await switching.promise;

      expect(await sendText(harness, thread.id)).toMatchObject({
        status: 409,
        body: { message: MOVING },
      });
      release.resolve();
      expect((await pending).status).toBe(200);
    });
  });

  it("refuses a busy Local thread's move to Personal at once", async () => {
    await withTestHarness(async (harness) => {
      const { thread, oldEnvironment } = seedTwoProjects(harness, "active");

      const response = await move(harness, thread.id, "Personal");

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        message:
          "Local threads can't be moved to Personal yet. Start a new thread there.",
      });
      // A user's own project named Personal wins over the built-in one.
      seedProjectWithSource(harness.deps, {
        hostId: oldEnvironment.hostId!,
        name: "Personal",
        path: "/tmp/move-own-personal",
      });
      const own = await move(harness, thread.id, "personal");
      expect(await own.json()).toMatchObject({ moved: false });
    });
  });

  it("shows a blocked Cloud self-move when a child is running, while a manual move answers directly", async () => {
    await withTestHarness(async (harness) => {
      const { thread, from, to, moveProject } = seedCloudThread(
        harness,
        "active",
      );
      await setMacAccess(harness.deps, "full");
      createThread(harness.db, harness.hub, {
        projectId: from.id,
        parentThreadId: thread.id,
        executionTarget: "cloud",
        providerId: "codex",
        status: "active",
      });

      const response = await move(harness, thread.id, to.id);
      expect(response.status).toBe(409);
      expect(refusedMoves(harness, thread.id)).toHaveLength(0);

      cloudroom(harness.deps).moveRequest!(thread.id, to.id);
      await vi.waitFor(() =>
        expect(refusedMoves(harness, thread.id)).toHaveLength(1),
      );
      expect(refusedMoves(harness, thread.id)[0]!.data).toContain(
        "subagents finish",
      );
      expect(moveProject).not.toHaveBeenCalled();
    });
  });

  it("runs a Cloud agent's own move only while Mac access is Full", async () => {
    await withTestHarness(async (harness) => {
      const { thread, from, to, moveProject } = seedCloudThread(
        harness,
        "idle",
      );
      const moveRequest = cloudroom(harness.deps).moveRequest!;

      moveRequest(thread.id, to.id);
      await vi.waitFor(() =>
        expect(refusedMoves(harness, thread.id)).toHaveLength(1),
      );
      expect(moveProject).not.toHaveBeenCalled();
      expect(getThread(harness.db, thread.id)?.projectId).toBe(from.id);

      await setMacAccess(harness.deps, "full");
      moveRequest(thread.id, to.id);
      await vi.waitFor(() => expect(moveProject).toHaveBeenCalledTimes(1));
      expect(moveProject.mock.calls[0]![1]).toBe(to.id);
    });
  });

  it("never runs a Cloud agent's own move from a sandbox with a key list or a named Cloud environment, even with Full Mac access", async () => {
    // Website answers: a key list, a named environment (the website gives it an empty list, which older apps refuse
    // too), three 503 failures (#4153 retries transient 5xx twice before refusing), no row, and an older website's
    // answer without `environment` refuse; a single transient 503 before every key in Default still recovers and moves.
    const answers: [number, object][] = [
      [200, { secrets: [".env"], environment: null, found: true }],
      [200, { secrets: [], environment: "cenv_0123456789ab", found: true }],
      [503, { error: "Sandbox records are unavailable." }],
      [503, { error: "Sandbox records are unavailable." }],
      [503, { error: "Sandbox records are unavailable." }],
      [200, { secrets: null, environment: null, found: false }],
      [200, { secrets: null, found: true }],
      [503, { error: "Sandbox records are unavailable." }],
      [200, { secrets: null, environment: null, found: true }],
    ];
    const asked: unknown[] = [];
    const website = createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      const input = JSON.parse(text || "{}") as { action?: string };
      const [status, body] =
        input.action === "secrets" ? answers.shift()! : [404, {}];
      if (input.action === "secrets") asked.push(input);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
    website.listen(0, "127.0.0.1");
    await once(website, "listening");
    const { port } = website.address() as AddressInfo;
    try {
      await withTestHarness(async (harness) => {
        const { thread, from, to, moveProject } = seedCloudThread(
          harness,
          "idle",
        );
        harness.db
          .insert(cloudroomThreads)
          .values({
            threadId: thread.id,
            coreUrl: "sandbox:thr_lead",
            sessionId: "cr_run",
            startRequestId: "start_run",
            model: "gpt-5",
            reasoning: "medium",
          })
          .run();
        await setMacAccess(harness.deps, "full");
        const service = cloudroom(harness.deps);
        (service.sandboxes as { account: () => Promise<unknown> }).account =
          async () => ({
            website: `http://127.0.0.1:${port}`,
            userId: "11111111-1111-4111-8111-111111111111",
            token: "a".repeat(64),
          });

        for (const refused of [1, 2, 3, 4, 5]) {
          service.moveRequest!(thread.id, to.id);
          await vi.waitFor(
            () =>
              expect(refusedMoves(harness, thread.id)).toHaveLength(refused),
            { timeout: 3_000 },
          );
        }
        expect(
          refusedMoves(harness, thread.id).map(
            (event) => (JSON.parse(event.data) as { message: string }).message,
          ),
        ).toEqual([
          expect.stringContaining(
            "only the API keys picked for it",
          ),
          expect.stringContaining("runs in a named Cloud environment"),
          expect.stringContaining("couldn't confirm this sandbox's API keys"),
          expect.stringContaining("couldn't confirm this sandbox's API keys"),
          expect.stringContaining("couldn't confirm this sandbox's API keys"),
        ]);
        expect(moveProject).not.toHaveBeenCalled();
        expect(getThread(harness.db, thread.id)?.projectId).toBe(from.id);

        service.moveRequest!(thread.id, to.id);
        await vi.waitFor(() => expect(moveProject).toHaveBeenCalledTimes(1));
        expect(asked).toEqual(
          Array(9).fill({ action: "secrets", thread: "thr_lead", v: 2 }),
        );
      });
    } finally {
      website.closeAllConnections();
      website.close();
    }
  });

  it("checks a queued Cloud agent move again when its turn ends", async () => {
    await withTestHarness(async (harness) => {
      const { thread, to, moveProject } = seedCloudThread(harness, "active");
      await setMacAccess(harness.deps, "full");

      const queued = await moveThreadToProject(
        harness.deps,
        thread.id,
        to.id,
        "cloud-agent",
      );
      expect(queued.moved).toBe(false);
      await setMacAccess(harness.deps, "off");
      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });

      expect(moveProject).not.toHaveBeenCalled();
      expect(refusedMoves(harness, thread.id)).toHaveLength(1);
    });
  });

  it("tells the agent's next turn when its worktree move failed", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/not-a-checkout",
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/not-a-checkout",
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "claude-code",
        status: "active",
      });

      requestThreadWorktreeMove(harness.deps, thread.id, []);
      expect(resolveDeferredFirstTurnContext(harness.db, thread)).toBeNull();
      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });

      expect(getThread(harness.db, thread.id)?.environmentId).toBe(
        environment.id,
      );
      // A turn that never carried the note, like one the harness starts itself, leaves it pending.
      seedTurnStarted(harness.deps, { threadId: thread.id, turnId: "bg-turn" });
      const [note] = resolveDeferredFirstTurnContext(harness.db, thread)!.input;
      expect(note).toMatchObject({ visibility: "agent-only" });
      expect(note?.type === "text" && note.text).toContain(
        "could not move this thread to a new worktree, so it still runs in /tmp/not-a-checkout",
      );
    });
  });
});

describe("thread worktree", () => {
  it("reads the new worktree's hooks from the source's base, not from the thread's own commit", async () => {
    await withTestHarness(async (harness) => {
      seedPrimaryHost(harness.deps, seedHostSession(harness.deps, { id: "host-primary" }).host.id);
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-move-hooks",
      });
      // Like the real daemon: setup never runs as a hook operation, so it can't cancel one (#2216).
      registerTestHostRpcCapture(harness.deps, {
        hostId: host.id,
        sessionId: session.id,
        onEnvironmentHookCancel: async () => ({ status: "unknown" }),
      });
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: "/tmp/move-hooks-checkout" });
      const folder = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/move-hooks-checkout",
        mergeBaseBranch: "origin/main",
      });
      const thread = seedThread(harness.deps, { projectId: project.id, environmentId: folder.id });
      // The moved worktree starts from (and compares against) the thread's own commit, which its agent may have made.
      installFakeGitWorktreeProvider(() => ({
        action: "ready",
        environment: { type: "host", hostId: host.id, path: "/tmp/move-hooks-worktree", ownsPath: true, mergeBaseBranch: "abc123" },
      }));
      expect(
        (
          await harness.app.request(`/api/v1/threads/${thread.id}/worktree`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ carry: [] }),
          })
        ).status,
      ).toBe(200);
      const attach = await waitForQueuedCommand(
        harness,
        ({ command }) => command.type === "environment.attach" && command.path === "/tmp/move-hooks-worktree",
        5_000,
      );
      expect(attach.command).toMatchObject({ setupScriptTimeoutMs: 15 * 60 * 1000, hookBaseBranch: "origin/main" });
      // An older daemon answers a reused environment ID with its cached runtime's old, deleted folder (#2216).
      await reportQueuedCommandSuccess(harness, attach, {
        path: "/tmp/move-hooks-old",
        isGitRepo: true,
        isWorktree: true,
        branchName: "room/t",
        defaultBranch: "main",
      });
      // The move fails, the thread stays put, and its new worktree is removed instead of blocking cleanup forever.
      const { environmentId } = attach.command as { environmentId: string };
      await vi.waitFor(
        () =>
          expect(
            listEvents(harness.db, { threadId: thread.id })
              .map((event) => JSON.parse(event.data).message)
              .at(-1),
          ).toContain("old folder open (/tmp/move-hooks-old)"),
        { timeout: 3000 },
      );
      expect(
        getEnvironment(harness.db, environmentId)?.teardownStatus,
      ).toBe("removed");
      expect(getThread(harness.db, thread.id)?.environmentId).toBe(folder.id);
    });
  });

  it("moves a thread on another computer only without --carry, reading HEAD there with plain Git (#1572, #3625)", async () => {
    await withTestHarness(async (harness) => {
      const worktrees = installFakeGitWorktreeProvider(() => ({ action: "reject", message: "stop here" }));
      seedPrimaryHost(harness.deps, seedHostSession(harness.deps, { id: "host-primary" }).host.id);
      const { host, session } = seedHostSession(harness.deps, { id: "host-enrolled" });
      const inspected: string[] = [];
      registerTestHostRpcCapture(harness.deps, {
        hostId: host.id,
        sessionId: session.id,
        onInspectGitSource: ({ path }) => inspected.push(path),
      });
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: "/tmp/enrolled-checkout" });
      // The thread switched to a second checkout on that computer, whose host picks the repo with the commit (#2893).
      const folder = seedEnvironment(harness.deps, { hostId: host.id, projectId: project.id, path: "/tmp/enrolled-second" });
      const thread = seedThread(harness.deps, { projectId: project.id, environmentId: folder.id });
      const request = (carry: string[]) =>
        harness.app.request(`/api/v1/threads/${thread.id}/worktree`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ carry }),
        });

      expect((await request(["notes.md"])).status).toBe(409);
      expect((await request([])).status).toBe(200);
      // The worktree starts from the enrolled host's HEAD; the move then fails and the thread stays put. A joined
      // computer on another OS has no Git panel reader, so `workspace.status` must not be asked (#3625).
      expect((await worktrees.waitForProvision()).inputs).toEqual({ branch: { kind: "named", name: "abc123" }, threadCheckout: "/tmp/enrolled-second" });
      expect(inspected).toEqual(["/tmp/enrolled-second"]);
      expect(listQueuedCommands(harness, "workspace.status")).toEqual([]);
      await vi.waitFor(() =>
        expect(listEvents(harness.db, { threadId: thread.id }).map((event) => JSON.parse(event.data))).toContainEqual(
          expect.objectContaining({ operation: "thread_worktree_move", status: "failed" }),
        ), { timeout: 5000 });
      expect(getThread(harness.db, thread.id)?.environmentId).toBe(folder.id);
    });
  });

  it("says why Git could not read HEAD on another computer, not that it has no commits (#3625)", async () => {
    await withTestHarness(async (harness) => {
      installFakeGitWorktreeProvider(() => ({
        action: "reject",
        message: "stop here",
      }));
      seedPrimaryHost(
        harness.deps,
        seedHostSession(harness.deps, { id: "host-primary" }).host.id,
      );
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-wsl",
      });
      registerTestHostRpcCapture(harness.deps, {
        hostId: host.id,
        sessionId: session.id,
        gitSourceInspectionResult: {
          checkout: { kind: "unknown", reason: "Permission denied" },
          defaultBranch: null,
          defaultBranchRelation: null,
          isWorktree: false,
          hasUncommittedChanges: false,
          operation: { kind: "none" },
          originDefaultBranch: null,
        },
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/wsl-checkout",
      });
      const folder = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/wsl-checkout",
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: folder.id,
      });
      await harness.app.request(`/api/v1/threads/${thread.id}/worktree`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ carry: [] }),
      });
      await vi.waitFor(
        () =>
          expect(
            listEvents(harness.db, { threadId: thread.id }).map((event) =>
              JSON.parse(event.data),
            ),
          ).toContainEqual(
            expect.objectContaining({
              operation: "thread_worktree_move",
              status: "failed",
              message:
                "Could not move to a new worktree: Git could not read HEAD in /tmp/wsl-checkout: Permission denied",
            }),
          ),
        { timeout: 5000 },
      );
    });
  });

  async function answerRemoteWorktreeMove(
    harness: TestAppHarness,
    hostId: string,
    threadId: string,
    worktreePath: string,
  ): Promise<void> {
    const attach = await waitForQueuedCommand(
      harness,
      ({ row, command }) =>
        row.hostId === hostId &&
        command.type === "environment.attach" &&
        command.path === worktreePath,
      5_000,
    );
    await reportQueuedCommandSuccess(harness, attach, {
      path: worktreePath,
      isGitRepo: true,
      isWorktree: true,
      branchName: "room/t",
      defaultBranch: "main",
    });
    await releaseOldRuntime(harness, threadId);
  }

  function turnRequests(harness: TestAppHarness, threadId: string) {
    return listEvents(harness.db, { threadId })
      .filter((event) => event.type === "client/turn/requested")
      .map((event) => JSON.parse(event.data) as { input: PromptInput[] });
  }

  it("resumes an active thread automatically once its worktree move completes, holding its Goal meanwhile", async () => {
    await withTestHarness(async (harness) => {
      seedPrimaryHost(
        harness.deps,
        seedHostSession(harness.deps, { id: "host-primary-resume" }).host.id,
      );
      const { host } = seedHostSession(harness.deps, { id: "host-resume" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/move-resume-checkout",
      });
      const folder = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/move-resume-checkout",
        mergeBaseBranch: "origin/main",
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: folder.id,
        providerId: "codex",
        status: "active",
      });
      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 1,
        type: "client/turn/requested",
        scope: threadScope(),
        data: {
          direction: "outbound",
          requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
          input: [{ type: "text", text: "Move to a worktree and redesign the chart", mentions: [] }],
          target: { kind: "thread-start" },
          execution: {
            model: "gpt-5",
            serviceTier: "default",
            reasoningLevel: "high",
            permissionMode: "full",
            source: "client/turn/requested",
          },
          initiator: "user",
          senderThreadId: null,
          request: { method: "turn/start", params: {} },
          source: "tell",
        },
      });
      // An active Goal starts its next turn as soon as one ends, which would cancel the move every time (#2549).
      const seedGoal = (status: "active" | "paused") =>
        seedEvent(harness.deps, {
          threadId: thread.id,
          providerThreadId: "codex-resume",
          sequence:
            getLatestThreadSequence(harness.db, { threadId: thread.id }) + 1,
          type: "thread/goal/updated",
          scope: threadScope(),
          data: {
            providerThreadId: "codex-resume",
            objective: "Redesign the chart",
            status,
            tokenBudget: null,
            tokensUsed: 0,
            timeUsedSeconds: 0,
          },
        });
      seedGoal("active");
      const goalSet = (status: "active" | "paused") =>
        waitForQueuedCommand(
          harness,
          ({ command }) =>
            command.type === "thread.goal.set" && command.status === status,
        );
      installFakeGitWorktreeProvider(() => ({
        action: "ready",
        environment: {
          type: "host",
          hostId: host.id,
          path: "/tmp/move-resume-worktree",
          ownsPath: true,
          mergeBaseBranch: "abc123",
        },
      }));

      const moveResult = requestThreadWorktreeMove(harness.deps, thread.id, []);
      expect(moveResult.deferred).toBe(true);
      expect(hasPendingWorktreeAutoContinue(thread.id)).toBe(true);
      await reportQueuedCommandSuccess(harness, await goalSet("paused"), {});
      seedGoal("paused");
      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();

      const dispatch = runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });
      await answerRemoteWorktreeMove(
        harness,
        host.id,
        thread.id,
        "/tmp/move-resume-worktree",
      );
      // The Goal goes on in the new worktree, after the hidden turn below.
      const resume = await goalSet("active");
      expect(resume.command).toMatchObject({
        environmentId: getThread(harness.db, thread.id)!.environmentId,
      });
      await reportQueuedCommandSuccess(harness, resume, {});
      await dispatch;
      expect(hasPendingWorktreeAutoContinue(thread.id)).toBe(false);

      const updated = getThread(harness.db, thread.id)!;
      expect(getEnvironment(harness.db, updated.environmentId!)?.path).toBe(
        "/tmp/move-resume-worktree",
      );
      const requests = turnRequests(harness, thread.id);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.input).toEqual([
        expect.objectContaining({
          type: "text",
          visibility: "agent-only",
          text: expect.stringContaining("/tmp/move-resume-worktree"),
        }),
        expect.objectContaining({
          type: "text",
          visibility: "agent-only",
          text: expect.stringContaining("Continue the user's request in the new worktree"),
        }),
      ]);
    });
  });

  it("resumes fresh-session providers with history seed and preserves path note if continuation fails", async () => {
    await withTestHarness(async (harness) => {
      seedPrimaryHost(
        harness.deps,
        seedHostSession(harness.deps, { id: "host-primary-extra" }).host.id,
      );
      const { host } = seedHostSession(harness.deps, { id: "host-extra" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/move-extra-checkout",
      });
      const folder = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/move-extra-checkout",
        mergeBaseBranch: "origin/main",
      });
      let worktreePath = "/tmp/move-extra-pi";
      installFakeGitWorktreeProvider(() => ({
        action: "ready",
        environment: {
          type: "host",
          hostId: host.id,
          path: worktreePath,
          ownsPath: true,
          mergeBaseBranch: "abc123",
        },
      }));

      // 1. Fresh-session provider (resumesInNewFolder: false) auto-resumes with historySeed + nudge.
      const piThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: folder.id,
        providerId: "pi",
        status: "active",
      });
      seedStoredEvent(harness.deps, {
        threadId: piThread.id,
        sequence: 1,
        type: "client/turn/requested",
        scope: threadScope(),
        data: {
          direction: "outbound",
          requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
          input: [{ type: "text", text: "Move to a worktree and fix the bug", mentions: [] }],
          target: { kind: "thread-start" },
          execution: {
            model: "anthropic/claude-sonnet-4-5",
            serviceTier: "default",
            reasoningLevel: "high",
            permissionMode: "full",
            source: "client/turn/requested",
          },
          initiator: "user",
          senderThreadId: null,
          request: { method: "turn/start", params: {} },
          source: "tell",
        },
      });
      requestThreadWorktreeMove(harness.deps, piThread.id, []);
      harness.db.update(threads).set({ status: "idle" }).where(eq(threads.id, piThread.id)).run();
      const piDispatch = runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: piThread.id,
      });
      await answerRemoteWorktreeMove(harness, host.id, piThread.id, worktreePath);
      await piDispatch;
      const piRequests = turnRequests(harness, piThread.id);
      expect(piRequests).toHaveLength(2);
      expect(piRequests[1]!.input.some((block) => block.type === "text" && block.text.includes(worktreePath))).toBe(true);
      expect(piRequests[1]!.input.at(-1)).toMatchObject({
        type: "text",
        visibility: "agent-only",
        text: expect.stringContaining("Continue the user's request in the new worktree"),
      });

      // 2. If auto-resume dispatch fails (e.g. missing model), the path note still waits for the next turn.
      worktreePath = "/tmp/move-extra-failed-resume";
      const failedResumeThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: folder.id,
        providerId: "claude-code",
        status: "active",
      });
      requestThreadWorktreeMove(harness.deps, failedResumeThread.id, []);
      harness.db.update(threads).set({ status: "idle" }).where(eq(threads.id, failedResumeThread.id)).run();
      const failedDispatch = runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: failedResumeThread.id,
      });
      await answerRemoteWorktreeMove(harness, host.id, failedResumeThread.id, worktreePath);
      await failedDispatch;
      expect(turnRequests(harness, failedResumeThread.id)).toHaveLength(0);
      expect(resolveDeferredFirstTurnContext(harness.db, failedResumeThread)?.input[0]).toMatchObject({
        visibility: "agent-only",
        text: expect.stringContaining(worktreePath),
      });
    });
  });

  it("skips auto-resume for idle moves, external moves, manual stops, and when a user message is queued", async () => {
    await withTestHarness(async (harness) => {
      seedPrimaryHost(
        harness.deps,
        seedHostSession(harness.deps, { id: "host-primary-skip" }).host.id,
      );
      const { host } = seedHostSession(harness.deps, { id: "host-skip" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/move-skip-checkout",
      });
      const folder = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/move-skip-checkout",
        mergeBaseBranch: "origin/main",
      });
      let worktreePath = "/tmp/move-skip-idle";
      installFakeGitWorktreeProvider(() => ({
        action: "ready",
        environment: {
          type: "host",
          hostId: host.id,
          path: worktreePath,
          ownsPath: true,
          mergeBaseBranch: "abc123",
        },
      }));

      // 1. Idle thread moved externally: never wakes up, returns deferred: false, next turn gets the path note.
      const idleThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: folder.id,
        providerId: "claude-code",
        status: "idle",
      });
      expect(requestThreadWorktreeMove(harness.deps, idleThread.id, [], { self: false }).deferred).toBe(false);
      await answerRemoteWorktreeMove(
        harness,
        host.id,
        idleThread.id,
        worktreePath,
      );
      await vi.waitFor(() =>
        expect(
          getEnvironment(
            harness.db,
            getThread(harness.db, idleThread.id)!.environmentId!,
          )?.path,
        ).toBe(worktreePath),
      );
      expect(turnRequests(harness, idleThread.id)).toHaveLength(0);
      expect(
        resolveDeferredFirstTurnContext(harness.db, idleThread)?.input[0],
      ).toMatchObject({
        visibility: "agent-only",
        text: expect.stringContaining(worktreePath),
      });

      // 2. Active thread moved by another caller (self: false): never auto-resumes or suppresses parent notifications.
      worktreePath = "/tmp/move-skip-external";
      const externalThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: folder.id,
        providerId: "claude-code",
        status: "active",
      });
      expect(
        requestThreadWorktreeMove(harness.deps, externalThread.id, [], { self: false }).deferred,
      ).toBe(true);
      expect(hasPendingWorktreeAutoContinue(externalThread.id)).toBe(false);
      harness.db.update(threads).set({ status: "idle" }).where(eq(threads.id, externalThread.id)).run();
      const externalDispatch = runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: externalThread.id,
      });
      await answerRemoteWorktreeMove(harness, host.id, externalThread.id, worktreePath);
      await externalDispatch;
      expect(turnRequests(harness, externalThread.id)).toHaveLength(0);
      expect(resolveDeferredFirstTurnContext(harness.db, externalThread)?.input[0]).toMatchObject({
        visibility: "agent-only",
        text: expect.stringContaining(worktreePath),
      });

      // 2. Active thread manually stopped before move completes: never wakes up.
      worktreePath = "/tmp/move-skip-stopped";
      const stoppedThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: folder.id,
        providerId: "claude-code",
        status: "active",
      });
      requestThreadWorktreeMove(harness.deps, stoppedThread.id, []);
      seedEvent(harness.deps, {
        threadId: stoppedThread.id,
        sequence: 99,
        type: "system/thread/interrupted",
        scope: threadScope(),
        data: { reason: "manual-stop" },
      });
      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, stoppedThread.id))
        .run();
      const stoppedDispatch = runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: stoppedThread.id,
      });
      await answerRemoteWorktreeMove(
        harness,
        host.id,
        stoppedThread.id,
        worktreePath,
      );
      await stoppedDispatch;
      expect(turnRequests(harness, stoppedThread.id)).toHaveLength(0);

      // 3. Queued user message wins over synthetic auto-resume and receives the new path note.
      worktreePath = "/tmp/move-skip-queued";
      const queuedThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: folder.id,
        providerId: "claude-code",
        status: "active",
      });
      requestThreadWorktreeMove(harness.deps, queuedThread.id, []);
      seedQueuedMessage(harness.deps, {
        threadId: queuedThread.id,
        content: [{ type: "text", text: "Now build it", mentions: [] }],
      });
      harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, queuedThread.id))
        .run();
      const queuedDispatch = runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: queuedThread.id,
      });
      await answerRemoteWorktreeMove(
        harness,
        host.id,
        queuedThread.id,
        worktreePath,
      );
      await queuedDispatch;
      const requests = turnRequests(harness, queuedThread.id);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.input).toEqual([
        expect.objectContaining({
          type: "text",
          visibility: "agent-only",
          text: expect.stringContaining(worktreePath),
        }),
        expect.objectContaining({ type: "text", text: "Now build it" }),
      ]);
    });
  });

  it("resumes a thread once its turn ends after it switched itself to an existing checkout (#2906)", async () => {
    await withTestHarness(async (harness) => {
      const { thread, oldEnvironment, to } = seedTwoProjects(harness, "active");
      const checkout = seedEnvironment(harness.deps, {
        hostId: oldEnvironment.hostId,
        projectId: thread.projectId,
        path: "/tmp/move-from-other",
      });
      seedTurnStarted(harness.deps, { threadId: thread.id, turnId: "turn-switch" });
      const switchTo = (currentEnvironment: typeof oldEnvironment, path: string, turnId = "turn-switch") =>
        handleUpdateEnvironmentDirectoryToolCall(harness.deps, {
          currentEnvironment,
          input: { path },
          thread: getThread(harness.db, thread.id)!,
          turnId,
        });
      const continues = () => hasPendingDirectorySwitch(thread.id);
      expect((await switchTo(oldEnvironment, checkout.path!)).success).toBe(true);
      expect(continues()).toBe(true);
      harness.db.update(threads).set({ status: "idle" }).where(eq(threads.id, thread.id)).run();
      await runQueuedMessageDispatch(harness.deps, { kind: "thread-ready", threadId: thread.id });
      expect(continues()).toBe(false);
      // A switch whose turn already ended (slow folder setup) resumes nothing later.
      harness.db.update(threads).set({ status: "idle" }).where(eq(threads.id, thread.id)).run();
      expect((await switchTo(checkout, oldEnvironment.path!)).success).toBe(true);
      expect(continues()).toBe(false);
      // A turn that started after the switch, even one already over, gets no continue.
      harness.db.update(threads).set({ status: "active" }).where(eq(threads.id, thread.id)).run();
      seedTurnStarted(harness.deps, { threadId: thread.id, turnId: "turn-two" });
      expect((await switchTo(oldEnvironment, checkout.path!, "turn-two")).success).toBe(true);
      seedTurnStarted(harness.deps, { threadId: thread.id, turnId: "turn-three" });
      harness.db.update(threads).set({ status: "idle" }).where(eq(threads.id, thread.id)).run();
      await runQueuedMessageDispatch(harness.deps, { kind: "thread-ready", threadId: thread.id });
      // A project move, even one queued behind the running turn, drops the continue.
      harness.db.update(threads).set({ status: "active" }).where(eq(threads.id, thread.id)).run();
      expect((await switchTo(checkout, oldEnvironment.path!, "turn-three")).success).toBe(true);
      expect(continues()).toBe(true);
      // A thread-ready wake while that turn still runs keeps the continue.
      await runQueuedMessageDispatch(harness.deps, { kind: "thread-ready", threadId: thread.id });
      expect(continues()).toBe(true);
      expect((await moveThreadToProject(harness.deps, thread.id, to.id, "local")).moved).toBe(false);
      expect(continues()).toBe(false);
      const requests = turnRequests(harness, thread.id);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.input).toEqual([
        expect.objectContaining({
          visibility: "agent-only",
          text: expect.stringContaining("Continue the user's request in the new folder"),
        }),
      ]);
    });
  });
});
