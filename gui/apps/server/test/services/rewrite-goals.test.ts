import { eq } from "drizzle-orm";
import {
  environments,
  getEnvironment,
  getHost,
  getPreparingEnvironment,
  getThread,
  hosts,
  listEvents,
  updateHost,
} from "@cloudroom/db";
import { encodeClientTurnRequestIdNumber } from "@cloudroom/domain";
import {
  hostDaemonOnlineRpcResponseMessageSchema,
  hostDaemonServerWsMessageSchema,
  type HostDaemonOnlineRpcRequestMessage,
} from "@cloudroom/host-daemon-contract";
import { validatePluginEnvironmentProviderDeclaration } from "@cloudroom/plugin-sdk/internal/host-policy";
import { makeHost } from "@cloudroom/test-helpers/domain-fixtures";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../../src/errors.js";
import { createProvisioningProgressReporter } from "../../src/services/environments/engine-progress.js";
import {
  resolveDeprecatedWorkspaceProvisionType,
  toEnvironmentResponse,
} from "../../src/services/environments/environment-response.js";
import { requireWorkspaceCommandTarget } from "../../src/services/environments/workspace-command-target.js";
import { runLiveHostCommand } from "../../src/services/hosts/live-command.js";
import { callHostOnlineRpcForWork } from "../../src/services/hosts/online-rpc.js";
import {
  isPrimaryHost,
  resolvePrimaryHostId,
} from "../../src/services/hosts/primary-host.js";
import {
  requestMachineRemoval,
  resumeMachine,
  startMachineReconciliation,
  startMachineSuspension,
  submitMachine,
  sweepMachineLifecycles,
  sweepProviderMachine,
  waitForMachineMaintenance,
} from "../../src/services/machines/provider-orchestration.js";
import { setPluginEnvironmentProviderBridge } from "../../src/services/plugins/plugin-environment-provider-registry.js";
import { setPluginMachineProviderBridge } from "../../src/services/plugins/plugin-machine-provider-registry.js";
import { prepareProviderEnvironment } from "../../src/services/threads/thread-environment-placement.js";
import { appendThreadProvisioningEvent } from "../../src/services/threads/thread-events.js";
import { toThreadResponseFromThread } from "../../src/services/threads/thread-runtime-display.js";
import {
  createThreadStartup,
  saveThreadProvisionContext,
} from "../../src/services/threads/thread-startup-store.js";
import { installMachineProvider } from "../helpers/machine-provider.js";
import {
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function instrumentSqlite(db: {
  $client: { prepare: (sqlText: string) => unknown };
}) {
  const counts = {
    envSelects: 0,
    envUpdates: 0,
    hostSelects: 0,
    threadSelects: 0,
    total: 0,
  };
  const origPrepare = db.$client.prepare.bind(db.$client);
  db.$client.prepare = ((sqlText: string) => {
    const stmt = origPrepare(sqlText) as Record<
      string,
      (...a: unknown[]) => unknown
    >;
    const lower = sqlText.replace(/\s+/g, " ").trim().toLowerCase();
    const bump = () => {
      counts.total += 1;
      if (lower.startsWith("select")) {
        if (
          lower.includes('from "environments"') ||
          lower.includes("from environments")
        ) {
          counts.envSelects += 1;
        }
        if (lower.includes('from "hosts"') || lower.includes("from hosts")) {
          counts.hostSelects += 1;
        }
        if (
          lower.includes('from "threads"') ||
          lower.includes("from threads")
        ) {
          counts.threadSelects += 1;
        }
      } else if (lower.startsWith("update")) {
        if (
          lower.includes('update "environments"') ||
          lower.includes("update environments")
        ) {
          counts.envUpdates += 1;
        }
      }
    };
    for (const method of ["all", "get", "run", "iterate"]) {
      const fn = stmt[method];
      if (typeof fn === "function") {
        stmt[method] = (...args: unknown[]) => {
          bump();
          return fn.apply(stmt, args);
        };
      }
    }
    return stmt;
  }) as typeof db.$client.prepare;

  return {
    counts,
    reset() {
      counts.envSelects = 0;
      counts.envUpdates = 0;
      counts.hostSelects = 0;
      counts.threadSelects = 0;
      counts.total = 0;
    },
  };
}

function seedStartupProvisionContext(
  harness: TestAppHarness,
  args: { hostId: string; providerId: string; threadId: string },
) {
  const startupCtx = createThreadStartup({
    clientRequestId: encodeClientTurnRequestIdNumber({ value: 1 }),
    environmentIntent: {
      environmentProviderId: args.providerId,
      inputs: null,
      machine: { hostId: args.hostId, type: "existing" },
      selectionResolved: true,
      type: "provider",
    },
    execution: {
      model: "gpt-5",
      permissionMode: "accept-edits",
      reasoningLevel: "medium",
      serviceTier: "default",
      source: "client/turn/requested",
    },
    fork: null,
    input: [],
    seedWithoutRun: false,
    titleProvided: true,
  });
  startupCtx.state.provisionEventSequence = appendThreadProvisioningEvent(
    harness.deps,
    {
      entries: [
        {
          key: "workspace-started",
          status: "started",
          text: "Preparing workspace",
          type: "step",
        },
      ],
      environmentId: null,
      provisioningId: startupCtx.state.provisioningId,
      status: "active",
      threadId: args.threadId,
    },
  );
  saveThreadProvisionContext({
    context: startupCtx,
    db: harness.db,
    replace: true,
    threadId: args.threadId,
  });
  return startupCtx;
}

afterEach(() => {
  setPluginEnvironmentProviderBridge(undefined);
  setPluginMachineProviderBridge(undefined);
});

describe("BB GUI rewrite verification goals", () => {
  it("runs a single eligibility check per machine sweep and removes once under concurrent sweeps (Goal 1)", async () => {
    await withTestHarness(async (harness) => {
      let removeCalls = 0;
      installMachineProvider({
        remove: async () => {
          removeCalls += 1;
          return { status: "removed" };
        },
      });

      const busy = await submitMachine(harness.deps, {
        inputs: null,
        key: "goal1-busy",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, busy.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }

      const { project } = seedProjectWithSource(harness.deps, {
        hostId: busy.id,
        path: "/tmp/goal1-p1",
      });
      const now = Date.now();
      harness.db
        .insert(environments)
        .values({
          createdAt: now,
          hostId: busy.id,
          id: "env_goal1_busy",
          path: "/tmp/goal1-p1",
          projectId: project.id,
          status: "ready",
          updatedAt: now,
        })
        .run();
      seedThread(harness.deps, {
        environmentId: "env_goal1_busy",
        projectId: project.id,
        status: "active",
      });
      harness.db
        .update(hosts)
        .set({ type: "ephemeral" })
        .where(eq(hosts.id, busy.id))
        .run();

      const probe = instrumentSqlite(harness.db as never);
      probe.reset();
      await sweepMachineLifecycles(harness.deps);

      expect(probe.counts.total).toBe(4);
      expect(probe.counts.hostSelects).toBe(2);
      expect(probe.counts.threadSelects).toBe(2);
      expect(getHost(harness.db, busy.id)?.phase).toBe("active");

      const idle = await submitMachine(harness.deps, {
        inputs: null,
        key: "goal1-idle",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, idle.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }
      harness.db
        .update(hosts)
        .set({ type: "ephemeral" })
        .where(eq(hosts.id, idle.id))
        .run();

      removeCalls = 0;
      await Promise.all([
        sweepMachineLifecycles(harness.deps),
        sweepProviderMachine(harness.deps, idle.id),
      ]);
      expect(removeCalls).toBe(1);
      expect(getHost(harness.db, idle.id)?.phase).toBe("destroyed");
    });
  });

  it("persists progress and transcript atomically in one read/write per update and rolls back both writes after transcript insertion (Goal 2)", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-goal2" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/goal2-proj",
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        status: "starting",
      });

      seedStartupProvisionContext(harness, {
        hostId: host.id,
        providerId: "goal2-provider",
        threadId: thread.id,
      });

      const probe = instrumentSqlite(harness.db as never);
      let progressReadDelta = 0;
      let progressWriteDelta = 0;

      let notifyAfterCreateReturn = 0;
      let createReturned = false;
      const origThreadNotify = harness.hub.notifyThread.bind(harness.hub);
      harness.hub.notifyThread = ((
        ...a: Parameters<typeof origThreadNotify>
      ) => {
        if (
          createReturned &&
          a[0] === thread.id &&
          a[1].includes("events-appended") &&
          a[2]?.eventTypes?.includes("system/thread-provisioning")
        ) {
          notifyAfterCreateReturn += 1;
        }
        return origThreadNotify(...a);
      }) as typeof origThreadNotify;

      const record = {
        pluginId: "test",
        provider: validatePluginEnvironmentProviderDeclaration({
          description: "Progress test",
          displayName: "Goal 2",
          icon: "Folder",
          id: "goal2-provider",
          create: async ({ report }) => {
            probe.reset();
            for (let s = 0; s < 5; s += 1) {
              report.step(`Step ${s}`);
              for (let i = 0; i < 10; i += 1) {
                report.log(`line ${s * 10 + i}\n`);
              }
            }
            progressReadDelta = probe.counts.envSelects;
            progressWriteDelta = probe.counts.envUpdates;
            createReturned = true;
            return {
              ownsPath: false,
              path: "/tmp/goal2-out",
              status: "created",
            };
          },
          remove: async () => ({ status: "removed" }),
        }),
      };

      setPluginEnvironmentProviderBridge({
        decisionTimeoutMs: 10_000,
        getEnvironmentProvider: (id) =>
          id === record.provider.id ? record : undefined,
        invokeProvider: async (_id, _label, run) => ({
          ok: true,
          value: await run(),
        }),
        listEnvironmentProviders: () => [record],
      });

      prepareProviderEnvironment(harness.deps, record, {
        environment: null,
        gitRemote: null,
        host: makeHost({ id: host.id, name: host.name }),
        inputs: null,
        machine: { hostId: host.id, type: "existing" },
        project,
        projectCheckout: null,
        suggestedBranchName: "cr/goal2",
        thread: toThreadResponseFromThread(harness.deps, { thread }),
      });

      await new Promise<void>((resolve) => {
        const poll = () => {
          const r =
            getPreparingEnvironment(harness.db, thread.id) ??
            (getThread(harness.db, thread.id)?.environmentId
              ? getEnvironment(
                  harness.db,
                  getThread(harness.db, thread.id)!.environmentId!,
                )
              : null);
          if (r && r.status !== "creating") {
            resolve();
          } else {
            setTimeout(poll, 5);
          }
        };
        poll();
      });

      // 5 steps + 50 logs = 55 updates -> exactly 55 environment reads and 55 writes
      expect(progressReadDelta).toBe(55);
      expect(progressWriteDelta).toBe(55);

      const provEvents = listEvents(harness.db, { threadId: thread.id }).filter(
        (ev) => ev.type === "system/thread-provisioning",
      );
      const outputs = provEvents.flatMap((ev) => {
        const parsed = JSON.parse(ev.data) as {
          entries: Array<{ key: string; text: string; type: string }>;
        };
        return parsed.entries.filter((e) => e.type === "output");
      });
      expect(outputs.map((entry) => entry.text)).toEqual(
        Array.from({ length: 50 }, (_, idx) => `line ${idx}\n`),
      );
      expect(new Set(outputs.map((entry) => entry.key)).size).toBe(50);

      // Provider completion emits exactly 1 thread provisioning notification (Section 3 #5).
      expect(notifyAfterCreateReturn).toBe(1);

      // Verify rolling 16,384 UTF-16 code-unit limit on pendingLog (without thread context),
      // stale-attempt rejection, teardown cancellation rejection, and true post-transcript-insert SQLite rollback.
      const now = Date.now();
      const envCapId = "env_goal2_cap";
      harness.db
        .insert(environments)
        .values({
          attempt: 2,
          createdAt: now,
          hostId: host.id,
          id: envCapId,
          ownerThreadId: null,
          pendingLog: "",
          projectId: project.id,
          status: "creating",
          updatedAt: now,
        })
        .run();

      const staleReporter = createProvisioningProgressReporter(harness.deps, {
        attempt: 1,
        id: envCapId,
        ownerThreadId: null,
      });
      staleReporter.step("stale step");
      expect(getEnvironment(harness.db, envCapId)?.statusMessage).toBeNull();

      const capReporter = createProvisioningProgressReporter(harness.deps, {
        attempt: 2,
        id: envCapId,
        ownerThreadId: null,
      });
      capReporter.log("x".repeat(20_000));
      expect(getEnvironment(harness.db, envCapId)?.pendingLog.length).toBe(
        16_384,
      );

      const rbThread = seedThread(harness.deps, {
        projectId: project.id,
        status: "starting",
      });
      seedStartupProvisionContext(harness, {
        hostId: host.id,
        providerId: "goal2-provider",
        threadId: rbThread.id,
      });

      const envId = "env_goal2_direct";
      harness.db
        .insert(environments)
        .values({
          attempt: 2,
          createdAt: now,
          hostId: host.id,
          id: envId,
          ownerThreadId: rbThread.id,
          pendingLog: "",
          projectId: project.id,
          status: "creating",
          updatedAt: now,
        })
        .run();

      const liveReporter = createProvisioningProgressReporter(harness.deps, {
        attempt: 2,
        id: envId,
        ownerThreadId: rbThread.id,
      });

      const eventsBeforeRollback = listEvents(harness.db, {
        threadId: rbThread.id,
      }).length;
      let notifiedEnv = 0;
      let notifiedThread = 0;
      const origEnvNotify = harness.hub.notifyEnvironment.bind(harness.hub);
      harness.hub.notifyEnvironment = ((
        ...a: Parameters<typeof origEnvNotify>
      ) => {
        notifiedEnv += 1;
        return origEnvNotify(...a);
      }) as typeof origEnvNotify;
      harness.hub.notifyThread = ((
        ...a: Parameters<typeof origThreadNotify>
      ) => {
        notifiedThread += 1;
        return origThreadNotify(...a);
      }) as typeof origThreadNotify;

      // Force SQLite to abort AFTER the transcript INSERT executes inside the transaction.
      const sqlite = harness.db.$client as unknown as {
        exec: (ddl: string) => void;
      };
      sqlite.exec(`
        CREATE TEMP TRIGGER abort_after_transcript_insert
        AFTER INSERT ON events
        WHEN NEW.thread_id = '${rbThread.id}'
        BEGIN
          SELECT RAISE(ABORT, 'forced rollback after transcript insert');
        END
      `);
      try {
        expect(() => liveReporter.step("will roll back")).toThrow(
          "forced rollback after transcript insert",
        );
      } finally {
        sqlite.exec(
          `DROP TRIGGER IF EXISTS temp.abort_after_transcript_insert`,
        );
      }

      // Both the environment UPDATE and the events INSERT rolled back atomically, with 0 notifications.
      expect(getEnvironment(harness.db, envId)?.statusMessage).toBeNull();
      expect(listEvents(harness.db, { threadId: rbThread.id }).length).toBe(
        eventsBeforeRollback,
      );
      expect(notifiedEnv).toBe(0);
      expect(notifiedThread).toBe(0);

      // Progress stops once teardown/cancellation begins (Section 3 #4).
      harness.db
        .update(environments)
        .set({ teardownStatus: "running" })
        .where(eq(environments.id, envId))
        .run();
      notifiedEnv = 0;
      notifiedThread = 0;
      liveReporter.step("after cancel");
      liveReporter.log("output after cancel\n");
      expect(getEnvironment(harness.db, envId)?.statusMessage).toBeNull();
      expect(listEvents(harness.db, { threadId: rbThread.id }).length).toBe(
        eventsBeforeRollback,
      );
      expect(notifiedEnv).toBe(0);
      expect(notifiedThread).toBe(0);
    });
  });

  it("never grants primary-host authorization to a single non-Connect remote host without a configured host-id file", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-single-non-connect-remote",
      });

      expect(getHost(harness.db, host.id)?.connectMachineId).toBeNull();
      expect(resolvePrimaryHostId(harness.deps)).toBe(host.id);
      expect(isPrimaryHost(harness.deps, host.id)).toBe(false);
    });
  });
});

describe("Review 2 regression coverage", () => {
  it("aborts in-flight machine creation immediately when removal runs behind a background sweep (Regression 1)", async () => {
    await withTestHarness(async (harness) => {
      const createStarted = deferred();
      let aborted = false;
      let reconcileCalls = 0;

      installMachineProvider({
        create: ({ signal }) => {
          createStarted.resolve();
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
        },
        reconcileCleanup: async () => {
          reconcileCalls += 1;
          return { status: "removed" };
        },
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "reg1-cancel-create",
        machineProviderId: "test-machine",
      });
      await createStarted.promise;

      // Start background sweep waiting on the active create op.
      const bgSweep = sweepMachineLifecycles(harness.deps);
      await new Promise((r) => setTimeout(r, 15));

      // Request removal and sweep while background sweep is still awaiting create.
      expect(requestMachineRemoval(harness.deps, created.id, true)).toBe(true);
      await Promise.all([
        bgSweep,
        sweepProviderMachine(harness.deps, created.id),
      ]);

      expect(aborted).toBe(true);
      expect(reconcileCalls).toBe(1);
      expect(getHost(harness.db, created.id)?.phase).toBe("destroyed");
    });
  });

  it("recovers failed attach settlement transactions without overwriting post-commit success (Regression 2)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-reg2-settle",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/reg2-proj",
      });
      const now = Date.now();
      const envFailId = "env_reg2_fail_tx";
      harness.db
        .insert(environments)
        .values({
          createdAt: now,
          hostId: host.id,
          id: envFailId,
          path: "/tmp/reg2-proj",
          projectId: project.id,
          status: "provisioning",
          updatedAt: now,
        })
        .run();

      let attachRpcCalls = 0;
      harness.hub.unregisterDaemon(session.id);
      harness.hub.registerDaemon(session.id, host.id, {
        close() {},
        send(raw) {
          const parsed = hostDaemonServerWsMessageSchema.parse(JSON.parse(raw));
          if (
            parsed.type === "host-rpc.request" &&
            parsed.command.type === "environment.attach"
          ) {
            attachRpcCalls += 1;
            harness.hub.recordHostOnlineRpcResponse({
              message: hostDaemonOnlineRpcResponseMessageSchema.parse({
                commandType: parsed.command.type,
                ok: true,
                requestId: parsed.requestId,
                result: {
                  branchName: "main",
                  defaultBranch: "main",
                  isGitRepo: true,
                  isWorktree: false,
                  path: parsed.command.path,
                },
                type: "host-rpc.response",
              }),
              sessionId: session.id,
            });
          }
        },
      });

      const sqlite = harness.db.$client as unknown as {
        exec: (ddl: string) => void;
      };
      // Case A: settlement transaction itself fails once (status -> ready rejected by trigger).
      sqlite.exec(`
        CREATE TEMP TRIGGER fail_attach_ready_once
        BEFORE UPDATE OF status ON environments
        WHEN NEW.id = '${envFailId}' AND NEW.status = 'ready'
        BEGIN
          SELECT RAISE(ABORT, 'one-time settlement tx rollback');
        END
      `);
      try {
        await expect(
          runLiveHostCommand(harness.deps, {
            command: {
              contributedEnv: [],
              environmentId: envFailId,
              initiator: null,
              path: "/tmp/reg2-proj",
              setupScriptTimeoutMs: null,
              type: "environment.attach",
            },
            hostId: host.id,
            timeoutMs: 5_000,
          }),
        ).rejects.toThrow("one-time settlement tx rollback");
      } finally {
        sqlite.exec(`DROP TRIGGER IF EXISTS temp.fail_attach_ready_once`);
      }

      // Failure settlement ran (status -> error) and the daemon command was NOT replayed.
      expect(getEnvironment(harness.db, envFailId)?.status).toBe("error");
      expect(attachRpcCalls).toBe(1);

      // Case B: settlement DB commit succeeds, then a post-commit hook throws.
      const envPostCommitId = "env_reg2_post_commit";
      harness.db
        .insert(environments)
        .values({
          createdAt: now,
          hostId: host.id,
          id: envPostCommitId,
          path: "/tmp/reg2-proj-post-commit",
          projectId: project.id,
          status: "provisioning",
          updatedAt: now,
        })
        .run();

      const origNotifyEnv = harness.hub.notifyEnvironment.bind(harness.hub);
      let threwOnce = false;
      harness.hub.notifyEnvironment = ((
        ...a: Parameters<typeof origNotifyEnv>
      ) => {
        if (!threwOnce && a[0] === envPostCommitId) {
          threwOnce = true;
          throw new Error("post-commit notify boom");
        }
        return origNotifyEnv(...a);
      }) as typeof origNotifyEnv;

      await expect(
        runLiveHostCommand(harness.deps, {
          command: {
            contributedEnv: [],
            environmentId: envPostCommitId,
            initiator: null,
            path: "/tmp/reg2-proj-post-commit",
            setupScriptTimeoutMs: null,
            type: "environment.attach",
          },
          hostId: host.id,
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow("post-commit notify boom");

      // Committed ready state is preserved (not clobbered to error) and command not replayed.
      expect(getEnvironment(harness.db, envPostCommitId)?.status).toBe("ready");
      expect(attachRpcCalls).toBe(2);
    });
  });

  it("handles SQLite errors during machine creation failure recording without unhandled rejections (Regression 3)", async () => {
    await withTestHarness(async (harness) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);

      try {
        const allowFail = deferred();
        installMachineProvider({
          create: async () => {
            await allowFail.promise;
            throw new Error("provider boom");
          },
        });

        const created = await submitMachine(harness.deps, {
          inputs: null,
          key: "reg3-unhandled",
          machineProviderId: "test-machine",
        });

        const sqlite = harness.db.$client as unknown as {
          exec: (ddl: string) => void;
        };
        sqlite.exec(`
          CREATE TEMP TRIGGER fail_record_create_err
          BEFORE UPDATE OF phase ON hosts
          WHEN NEW.id = '${created.id}' AND NEW.phase = 'removing'
          BEGIN
            SELECT RAISE(ABORT, 'db failure while recording create error');
          END
        `);
        allowFail.resolve();
        await new Promise((r) => setTimeout(r, 80));
        sqlite.exec(`DROP TRIGGER IF EXISTS temp.fail_record_create_err`);

        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  it("preserves queued cleanup when an active suspension fails during a sweep (Regression 4)", async () => {
    await withTestHarness(async (harness) => {
      const suspendEntered = deferred();
      const rejectSuspend = deferred<never>();
      let removeCalls = 0;

      installMachineProvider({
        remove: async () => {
          removeCalls += 1;
          return { status: "removed" };
        },
        resume: async ({ resource }) => ({ resource }),
        suspend: async () => {
          suspendEntered.resolve();
          return rejectSuspend.promise;
        },
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "reg4-failed-suspend-cleanup",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }

      startMachineSuspension(harness.deps, created.id);
      await suspendEntered.promise;

      // Schedule a background sweep while suspend is active, then request removal + sweep.
      const sweep1 = sweepProviderMachine(harness.deps, created.id).catch(
        () => undefined,
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(requestMachineRemoval(harness.deps, created.id, true)).toBe(true);
      const sweep2 = sweepProviderMachine(harness.deps, created.id);

      rejectSuspend.reject(new Error("suspend boom"));
      await Promise.all([sweep1, sweep2]);

      expect(removeCalls).toBe(1);
      expect(getHost(harness.db, created.id)?.phase).toBe("destroyed");
    });
  });

  it("transitions machine phase to suspending synchronously on suspend and reconcile (Regression 5)", async () => {
    await withTestHarness(async (harness) => {
      const suspendGate = deferred();
      installMachineProvider({
        resume: async ({ resource }) => ({ resource }),
        suspend: async ({ resource }) => {
          await suspendGate.promise;
          return { resource };
        },
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "reg5-sync-suspend",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }

      startMachineSuspension(harness.deps, created.id);
      // Immediately visible synchronously before any await.
      expect(getHost(harness.db, created.id)?.phase).toBe("suspending");

      let maintenanceDone = false;
      const waitPromise = waitForMachineMaintenance(
        harness.deps,
        created.id,
      ).then(() => {
        maintenanceDone = true;
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(maintenanceDone).toBe(false);

      suspendGate.resolve();
      await waitPromise;
      expect(maintenanceDone).toBe(true);
      expect(getHost(harness.db, created.id)?.phase).toBe("suspended");

      // Reconcile on a suspended machine also enters suspending synchronously.
      const reconcileGate = deferred();
      installMachineProvider({
        resume: async ({ resource }) => ({ resource }),
        suspend: async ({ resource }) => {
          await reconcileGate.promise;
          return { resource };
        },
      });

      startMachineReconciliation(harness.deps, created.id);
      expect(getHost(harness.db, created.id)?.phase).toBe("suspending");

      const waitReconcile = waitForMachineMaintenance(harness.deps, created.id);
      reconcileGate.resolve();
      await waitReconcile;
      expect(getHost(harness.db, created.id)?.phase).toBe("suspended");
    });
  });

  it("never swallows a retry scheduled right as a sweep pass finishes and keeps repeated DELETEs idempotent (Regression 6 & Section 3 #1)", async () => {
    await withTestHarness(async (harness) => {
      let removeCalls = 0;
      const firstRemoveGate = deferred();
      const firstRemoveEntered = deferred();

      installMachineProvider({
        remove: async () => {
          removeCalls += 1;
          if (removeCalls === 1) {
            firstRemoveEntered.resolve();
            await firstRemoveGate.promise;
          }
          return { status: "removed" };
        },
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "reg6-idempotent-delete",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(requestMachineRemoval(harness.deps, created.id, true)).toBe(true);
      const op1 = sweepProviderMachine(harness.deps, created.id);
      await firstRemoveEntered.promise;

      const opIdDuringRemove = getHost(
        harness.db,
        created.id,
      )?.machineOperationId;
      expect(opIdDuringRemove).not.toBeNull();

      // Overlapping DELETE must not clear active machineOperationId or double-remove.
      expect(requestMachineRemoval(harness.deps, created.id, true)).toBe(true);
      expect(getHost(harness.db, created.id)?.machineOperationId).toBe(
        opIdDuringRemove,
      );
      const op2 = sweepProviderMachine(harness.deps, created.id);

      firstRemoveGate.resolve();
      await Promise.all([op1, op2]);

      expect(removeCalls).toBe(1);
      expect(getHost(harness.db, created.id)?.phase).toBe("destroyed");

      // Also verify back-to-back retry at sweep completion boundary is never swallowed.
      let attemptCount = 0;
      installMachineProvider({
        remove: async () => {
          attemptCount += 1;
          if (attemptCount === 1) {
            return { message: "transient", status: "failed" };
          }
          return { status: "removed" };
        },
      });

      const retryHost = await submitMachine(harness.deps, {
        inputs: null,
        key: "reg6-retry",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, retryHost.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }

      requestMachineRemoval(harness.deps, retryHost.id, true);
      const pass1 = sweepProviderMachine(harness.deps, retryHost.id);
      const pass2 = pass1.then(() => {
        updateHost(harness.db, harness.hub, retryHost.id, {
          removeRetryAt: Date.now(),
        });
        return sweepProviderMachine(harness.deps, retryHost.id, true);
      });
      await Promise.all([pass1, pass2]);

      expect(attemptCount).toBe(2);
      expect(getHost(harness.db, retryHost.id)?.phase).toBe("destroyed");
    });
  });

  it("rejects empty workspace paths in requireWorkspaceCommandTarget (Regression 7)", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-reg7-path" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/reg7",
      });
      const now = Date.now();
      harness.db
        .insert(environments)
        .values({
          createdAt: now,
          hostId: host.id,
          id: "env_reg7_empty_path",
          path: "",
          projectId: project.id,
          status: "ready",
          updatedAt: now,
        })
        .run();

      const envRow = getEnvironment(harness.db, "env_reg7_empty_path")!;
      expect(() => requireWorkspaceCommandTarget(envRow)).toThrowError(
        ApiError,
      );
    });
  });

  it("preserves exact send order for back-to-back attach and attach.cancel RPCs on an active host (Section 3 #2 / #2171)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-rpc-order",
      });
      const receivedTypes: string[] = [];

      harness.hub.unregisterDaemon(session.id);
      harness.hub.registerDaemon(session.id, host.id, {
        close() {},
        send(raw) {
          const msg = hostDaemonServerWsMessageSchema.parse(JSON.parse(raw));
          if (msg.type !== "host-rpc.request") {
            return;
          }
          const parsed: HostDaemonOnlineRpcRequestMessage = msg;
          receivedTypes.push(parsed.command.type);
          const result =
            parsed.command.type === "environment.attach"
              ? {
                  branchName: "main",
                  defaultBranch: "main",
                  isGitRepo: true,
                  isWorktree: false,
                  path: "/tmp/order",
                }
              : { aborted: true };
          harness.hub.recordHostOnlineRpcResponse({
            message: hostDaemonOnlineRpcResponseMessageSchema.parse({
              commandType: parsed.command.type,
              ok: true,
              requestId: parsed.requestId,
              result,
              type: "host-rpc.response",
            }),
            sessionId: session.id,
          });
        },
      });

      const p1 = callHostOnlineRpcForWork(harness.deps, {
        command: {
          contributedEnv: [],
          environmentId: "env_order",
          initiator: null,
          path: "/tmp/order",
          setupScriptTimeoutMs: null,
          type: "environment.attach",
        },
        hostId: host.id,
        timeoutMs: 5_000,
      });
      const p2 = callHostOnlineRpcForWork(harness.deps, {
        command: {
          environmentId: "env_order",
          type: "environment.attach.cancel",
        },
        hostId: host.id,
        timeoutMs: 5_000,
      });

      await Promise.all([p1, p2]);
      expect(receivedTypes).toEqual([
        "environment.attach",
        "environment.attach.cancel",
      ]);
    });
  });

  it("ignores stale resume completions and failures after losing operation ownership (Section 3 #3)", async () => {
    await withTestHarness(async (harness) => {
      const resumeEntered = deferred();
      const resumeFinish = deferred<{ resource: { id: string } }>();

      installMachineProvider({
        resume: async () => {
          resumeEntered.resolve();
          return resumeFinish.promise;
        },
        suspend: async ({ resource }) => ({ resource }),
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "reg-stale-resume",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }

      updateHost(harness.db, harness.hub, created.id, {
        phase: "suspended",
        suspendedAt: Date.now(),
      });

      const resumePromise = resumeMachine(harness.deps, created.id);
      await resumeEntered.promise;

      // Another lifecycle op takes ownership while resume is in flight.
      const futureRetry = Date.now() + 60_000;
      updateHost(harness.db, harness.hub, created.id, {
        machineOperationId: "other-plugin:new-op",
        statusMessage: "newer owner status",
        suspendRetryAt: futureRetry,
      });

      resumeFinish.reject(new Error("stale resume failed"));
      await expect(resumePromise).rejects.toThrow("stale resume failed");

      const after = getHost(harness.db, created.id);
      expect(after?.machineOperationId).toBe("other-plugin:new-op");
      expect(after?.statusMessage).toBe("newer owner status");
      expect(after?.suspendRetryAt).toBe(futureRetry);
    });
  });
});

describe("Review 3 regression coverage", () => {
  it("preserves DELETE requested immediately after suspension starts (R3-1)", async () => {
    await withTestHarness(async (harness) => {
      let removeCalls = 0;
      installMachineProvider({
        remove: async () => {
          removeCalls += 1;
          return { status: "removed" };
        },
        resume: async ({ resource }) => ({ resource }),
        suspend: async ({ resource }) => ({ resource }),
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "r3-delete-during-suspend",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }

      // Immediately request deletion right after starting suspension (during async drain).
      startMachineSuspension(harness.deps, created.id);
      expect(requestMachineRemoval(harness.deps, created.id, true)).toBe(true);
      await sweepProviderMachine(harness.deps, created.id);

      expect(removeCalls).toBe(1);
      expect(getHost(harness.db, created.id)?.phase).toBe("destroyed");
    });
  });

  it("removes the new provider resource returned by an in-flight resume during automatic retirement (R3-2)", async () => {
    await withTestHarness(async (harness) => {
      const resumeEntered = deferred();
      const releaseResume = deferred<{ resource: { id: string } }>();
      const removedResources: unknown[] = [];

      installMachineProvider({
        create: async () => ({
          name: "Ephemeral Box",
          resource: { id: "old-compute" },
          status: "created",
        }),
        remove: async ({ resource }) => {
          removedResources.push(resource);
          return { status: "removed" };
        },
        resume: async () => {
          resumeEntered.resolve();
          return releaseResume.promise;
        },
        suspend: async ({ resource }) => ({ resource }),
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "r3-ephemeral-resume-retire",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }
      harness.db
        .update(hosts)
        .set({
          phase: "suspended",
          suspendedAt: Date.now(),
          type: "ephemeral",
        })
        .where(eq(hosts.id, created.id))
        .run();

      const resumePromise = resumeMachine(harness.deps, created.id);
      await resumeEntered.promise;

      const sweeps = Promise.all([
        sweepMachineLifecycles(harness.deps),
        sweepProviderMachine(harness.deps, created.id),
      ]);
      await new Promise((r) => setTimeout(r, 15));

      releaseResume.resolve({ resource: { id: "new-compute" } });
      await Promise.all([resumePromise, sweeps]);

      expect(removedResources).toEqual([{ id: "new-compute" }]);
      expect(getHost(harness.db, created.id)?.phase).toBe("destroyed");
    });
  });

  it("preserves Attach -> Cancel order on setup-enabled live commands (R3-3)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-r3-setup-order",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/r3-order",
      });
      const now = Date.now();
      const envId = "env_r3_setup_order";
      harness.db
        .insert(environments)
        .values({
          createdAt: now,
          hostId: host.id,
          id: envId,
          path: "/tmp/r3-order",
          projectId: project.id,
          status: "provisioning",
          updatedAt: now,
        })
        .run();

      const receivedTypes: string[] = [];
      harness.hub.unregisterDaemon(session.id);
      harness.hub.registerDaemon(session.id, host.id, {
        close() {},
        send(raw) {
          const msg = hostDaemonServerWsMessageSchema.parse(JSON.parse(raw));
          if (msg.type !== "host-rpc.request") {
            return;
          }
          receivedTypes.push(msg.command.type);
          const result =
            msg.command.type === "environment.attach"
              ? {
                  branchName: "main",
                  defaultBranch: "main",
                  isGitRepo: true,
                  isWorktree: false,
                  path: "/tmp/r3-order",
                }
              : { aborted: true };
          harness.hub.recordHostOnlineRpcResponse({
            message: hostDaemonOnlineRpcResponseMessageSchema.parse({
              commandType: msg.command.type,
              ok: true,
              requestId: msg.requestId,
              result,
              type: "host-rpc.response",
            }),
            sessionId: session.id,
          });
        },
      });

      // Setup-enabled attach triggers async contributed-env resolution; cancel must wait for it.
      const attachPromise = runLiveHostCommand(harness.deps, {
        command: {
          contributedEnv: [],
          environmentId: envId,
          initiator: null,
          path: "/tmp/r3-order",
          setupScriptTimeoutMs: 60_000,
          type: "environment.attach",
        },
        hostId: host.id,
        timeoutMs: 5_000,
      });
      const cancelPromise = runLiveHostCommand(harness.deps, {
        command: {
          environmentId: envId,
          type: "environment.attach.cancel",
        },
        hostId: host.id,
        timeoutMs: 5_000,
      });

      await Promise.all([attachPromise, cancelPromise]);
      expect(receivedTypes).toEqual([
        "environment.attach",
        "environment.attach.cancel",
      ]);
    });
  });

  it("does not wake a suspended persistent machine when it only has unmanaged environments (R3-4)", async () => {
    await withTestHarness(async (harness) => {
      let resumeCalls = 0;
      let removeCalls = 0;
      installMachineProvider({
        remove: async () => {
          removeCalls += 1;
          return { status: "removed" };
        },
        resume: async () => {
          resumeCalls += 1;
          throw new Error("should not wake");
        },
        suspend: async ({ resource }) => ({ resource }),
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "r3-unmanaged-suspended-delete",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: created.id,
        path: "/tmp/r3-unmanaged",
      });
      const now = Date.now();
      harness.db
        .insert(environments)
        .values({
          createdAt: now,
          hostId: created.id,
          id: "env_r3_unmanaged",
          path: "/tmp/r3-unmanaged",
          projectId: project.id,
          providerOwnsPath: false,
          status: "ready",
          updatedAt: now,
        })
        .run();
      harness.db
        .update(hosts)
        .set({
          lastSeenAt: now,
          phase: "suspended",
          suspendedAt: now,
        })
        .where(eq(hosts.id, created.id))
        .run();

      expect(requestMachineRemoval(harness.deps, created.id, true)).toBe(true);
      await sweepProviderMachine(harness.deps, created.id);

      expect(resumeCalls).toBe(0);
      expect(removeCalls).toBe(1);
      expect(getHost(harness.db, created.id)?.phase).toBe("destroyed");
    });
  });

  it("revalidates teardown ownership after async auth/access cleanup before destroying the host row (R3-5)", async () => {
    await withTestHarness(async (harness) => {
      installMachineProvider({
        remove: async () => ({ status: "removed" }),
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "r3-teardown-final-ownership",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }

      const revokeEntered = deferred();
      const releaseRevoke = deferred();
      const origRevoke = harness.deps.machineAuth.revokeHostAuthKeys.bind(
        harness.deps.machineAuth,
      );
      harness.deps.machineAuth.revokeHostAuthKeys = async (args) => {
        if (args.hostId === created.id) {
          revokeEntered.resolve();
          await releaseRevoke.promise;
        }
        return origRevoke(args);
      };

      expect(requestMachineRemoval(harness.deps, created.id, true)).toBe(true);
      const sweepPromise = sweepProviderMachine(harness.deps, created.id);
      await revokeEntered.promise;

      // Newer operation replaces machineOperationId while auth revocation is pending.
      updateHost(harness.db, harness.hub, created.id, {
        machineOperationId: "newer-plugin:op-2",
        phase: "active",
      });

      releaseRevoke.resolve();
      await sweepPromise;

      const after = getHost(harness.db, created.id);
      expect(after?.phase).toBe("active");
      expect(after?.destroyedAt).toBeNull();
      expect(after?.machineOperationId).toBe("newer-plugin:op-2");
    });
  });

  it("does not overwrite a newer active machine in sweepMachineLifecycles when a stale resume rejects (R3-6)", async () => {
    await withTestHarness(async (harness) => {
      const resumeEntered = deferred();
      const finishResume = deferred<{ resource: { id: string } }>();

      installMachineProvider({
        resume: async () => {
          resumeEntered.resolve();
          return finishResume.promise;
        },
        suspend: async ({ resource }) => ({ resource }),
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "r3-sweep-stale-resume",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }
      updateHost(harness.db, harness.hub, created.id, {
        phase: "resuming",
        suspendedAt: Date.now(),
      });

      const sweepPromise = sweepMachineLifecycles(harness.deps);
      await resumeEntered.promise;

      // Newer operation takes ownership and marks host active.
      updateHost(harness.db, harness.hub, created.id, {
        machineOperationId: "newer-plugin:op-active",
        phase: "active",
        statusMessage: null,
        suspendedAt: null,
        teardownStatus: null,
      });

      finishResume.reject(new Error("old resume boom"));
      await sweepPromise;

      const after = getHost(harness.db, created.id);
      expect(after?.phase).toBe("active");
      expect(after?.teardownStatus).toBeNull();
      expect(after?.statusMessage).toBeNull();
    });
  });

  it("supports valid non-null falsy SDK resources (0, false, '') during suspend and resume (R3-7)", async () => {
    await withTestHarness(async (harness) => {
      for (const [index, falsyResource] of (
        [0, false, ""] as const
      ).entries()) {
        installMachineProvider({
          create: async () => ({
            name: `Falsy ${index}`,
            resource: falsyResource,
            status: "created",
          }),
          resume: async ({ resource }) => ({ resource }),
          suspend: async ({ resource }) => ({ resource }),
        });

        const created = await submitMachine(harness.deps, {
          inputs: null,
          key: `r3-falsy-${index}`,
          machineProviderId: "test-machine",
        });
        while (getHost(harness.db, created.id)?.phase === "creating") {
          await new Promise((r) => setTimeout(r, 10));
        }

        startMachineSuspension(harness.deps, created.id);
        await waitForMachineMaintenance(harness.deps, created.id);
        expect(getHost(harness.db, created.id)?.phase).toBe("suspended");

        await resumeMachine(harness.deps, created.id);
        expect(getHost(harness.db, created.id)?.phase).toBe("active");
        expect(getHost(harness.db, created.id)?.resource).toBe(falsyResource);
      }
    });
  });

  it("reconciles immediately when an aborted creation resolves with status failed (R3-8)", async () => {
    await withTestHarness(async (harness) => {
      const createStarted = deferred();
      let reconcileCalls = 0;

      installMachineProvider({
        create: ({ signal }) => {
          createStarted.resolve();
          return new Promise((resolve) => {
            signal.addEventListener(
              "abort",
              () => {
                resolve({ message: "cancelled", status: "failed" });
              },
              { once: true },
            );
          });
        },
        reconcileCleanup: async () => {
          reconcileCalls += 1;
          return { status: "removed" };
        },
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "r3-abort",
        machineProviderId: "test-machine",
      });
      await createStarted.promise;

      expect(requestMachineRemoval(harness.deps, created.id, true)).toBe(true);
      await sweepProviderMachine(harness.deps, created.id);

      expect(reconcileCalls).toBe(1);
      expect(getHost(harness.db, created.id)?.phase).toBe("destroyed");
    });
  });

  it("returns null workspaceProvisionType for prototype property provider IDs like 'constructor' (R3-9)", async () => {
    expect(resolveDeprecatedWorkspaceProvisionType("constructor")).toBeNull();
    expect(resolveDeprecatedWorkspaceProvisionType("toString")).toBeNull();

    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-r3-proto" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/r3-proto",
      });
      const now = Date.now();
      harness.db
        .insert(environments)
        .values({
          createdAt: now,
          environmentProviderId: "constructor",
          hostId: host.id,
          id: "env_r3_proto",
          path: "/tmp/r3-proto",
          projectId: project.id,
          status: "ready",
          updatedAt: now,
        })
        .run();

      const resp = toEnvironmentResponse(
        getEnvironment(harness.db, "env_r3_proto")!,
      );
      expect(resp.workspaceProvisionType).toBeNull();
      expect(JSON.parse(JSON.stringify(resp))).toHaveProperty(
        "workspaceProvisionType",
        null,
      );
    });
  });

  it("finishes suspension and destroys managed workspace when DELETE arrives mid-daemon-shutdown (R4-1)", async () => {
    await withTestHarness(async (harness) => {
      const shutdownReceived = deferred();
      let resumeCalls = 0;
      let removeCalls = 0;
      let workspaceRemoved = 0;

      let createdId = "";
      const envProviderRecord = {
        pluginId: "test-env-plugin",
        provider: validatePluginEnvironmentProviderDeclaration({
          create: async () => ({
            ownsPath: true,
            path: "/tmp/r4-managed",
            status: "created",
          }),
          description: "Managed test environment",
          displayName: "Managed",
          icon: "folder",
          id: "test-managed-env",
          remove: async () => {
            if (!harness.hub.hasDaemonForHost(createdId)) {
              throw new Error("daemon offline during workspace cleanup");
            }
            workspaceRemoved += 1;
            return { status: "removed" };
          },
        }),
      };

      setPluginEnvironmentProviderBridge({
        decisionTimeoutMs: 10_000,
        getEnvironmentProvider: (id) =>
          id === envProviderRecord.provider.id ? envProviderRecord : undefined,
        invokeProvider: async (_id, _label, run) => ({
          ok: true,
          value: await run(),
        }),
        listEnvironmentProviders: () => [envProviderRecord],
      });
      installMachineProvider({
        remove: async () => {
          removeCalls += 1;
          return { status: "removed" };
        },
        resume: async ({ resource }) => {
          resumeCalls += 1;
          seedHostSession(harness.deps, { id: createdId });
          return { resource };
        },
        suspend: async ({ resource }) => ({ resource }),
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "r4-delete-mid-shutdown",
        machineProviderId: "test-machine",
      });
      createdId = created.id;
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }

      const { session } = seedHostSession(harness.deps, { id: created.id });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: created.id,
        path: "/tmp/r4-managed",
      });
      const now = Date.now();
      harness.db
        .insert(environments)
        .values({
          createdAt: now,
          environmentProviderId: "test-managed-env",
          environmentProviderPluginId: "test-env-plugin",
          hostId: created.id,
          id: "env_r4_managed",
          path: "/tmp/r4-managed",
          projectId: project.id,
          providerOwnsPath: true,
          status: "ready",
          updatedAt: now,
        })
        .run();

      const origShutdown = harness.hub.requestDaemonShutdown.bind(harness.hub);
      harness.hub.requestDaemonShutdown = (sid) => {
        if (sid === session.id) {
          shutdownReceived.resolve();
        }
        return origShutdown(sid);
      };

      startMachineSuspension(harness.deps, created.id);
      await shutdownReceived.promise;

      // Request DELETE while daemon shutdown is still pending.
      expect(requestMachineRemoval(harness.deps, created.id, true)).toBe(true);
      const sweepPromise = sweepProviderMachine(harness.deps, created.id);

      // Complete daemon shutdown so suspension finishes while preserving "removing".
      harness.hub.unregisterDaemon(session.id);
      await sweepPromise;

      expect(resumeCalls).toBe(1);
      expect(workspaceRemoved).toBe(1);
      expect(removeCalls).toBe(1);
      expect(getHost(harness.db, created.id)?.phase).toBe("destroyed");
    });
  });

  it("keeps Attach -> Cancel order for setup-enabled attach while a suspended machine resumes (R4-3)", async () => {
    await withTestHarness(async (harness) => {
      const resumeEntered = deferred();
      const finishResume = deferred<{ resource: { id: string } }>();
      const receivedTypes: string[] = [];

      let hostId = "";
      installMachineProvider({
        resume: async () => {
          resumeEntered.resolve();
          const res = await finishResume.promise;
          const { session } = seedHostSession(harness.deps, { id: hostId });
          harness.hub.unregisterDaemon(session.id);
          harness.hub.registerDaemon(session.id, hostId, {
            close() {},
            send(raw) {
              const msg = hostDaemonServerWsMessageSchema.parse(
                JSON.parse(raw),
              );
              if (msg.type !== "host-rpc.request") {
                return;
              }
              receivedTypes.push(msg.command.type);
              const result =
                msg.command.type === "environment.attach"
                  ? {
                      branchName: "main",
                      defaultBranch: "main",
                      isGitRepo: true,
                      isWorktree: false,
                      path: "/tmp/r4-resume-order",
                    }
                  : { aborted: true };
              harness.hub.recordHostOnlineRpcResponse({
                message: hostDaemonOnlineRpcResponseMessageSchema.parse({
                  commandType: msg.command.type,
                  ok: true,
                  requestId: msg.requestId,
                  result,
                  type: "host-rpc.response",
                }),
                sessionId: session.id,
              });
            },
          });
          return res;
        },
        suspend: async ({ resource }) => ({ resource }),
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "r4-attach-cancel-resume",
        machineProviderId: "test-machine",
      });
      hostId = created.id;
      while (getHost(harness.db, hostId)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }
      updateHost(harness.db, harness.hub, hostId, {
        phase: "suspended",
        suspendedAt: Date.now(),
      });

      const { project } = seedProjectWithSource(harness.deps, {
        hostId,
        path: "/tmp/r4-resume-order",
      });
      const now = Date.now();
      const envId = "env_r4_resume_order";
      harness.db
        .insert(environments)
        .values({
          createdAt: now,
          hostId,
          id: envId,
          path: "/tmp/r4-resume-order",
          projectId: project.id,
          status: "provisioning",
          updatedAt: now,
        })
        .run();

      const attachPromise = runLiveHostCommand(harness.deps, {
        command: {
          contributedEnv: [],
          environmentId: envId,
          initiator: null,
          path: "/tmp/r4-resume-order",
          setupScriptTimeoutMs: 60_000,
          type: "environment.attach",
        },
        hostId,
        timeoutMs: 5_000,
      });

      await resumeEntered.promise;
      const cancelPromise = runLiveHostCommand(harness.deps, {
        command: {
          environmentId: envId,
          type: "environment.attach.cancel",
        },
        hostId,
        timeoutMs: 5_000,
      });

      finishResume.resolve({ resource: { id: "resumed-box" } });
      await Promise.all([attachPromise, cancelPromise]);

      expect(receivedTypes).toEqual([
        "environment.attach",
        "environment.attach.cancel",
      ]);
    });
  });

  it("does not let a failing first sweep overwrite a newer queued resume (R4-6)", async () => {
    await withTestHarness(async (harness) => {
      const firstEntered = deferred();
      const failFirst = deferred<{ resource: { id: string } }>();
      const secondEntered = deferred();
      const finishSecond = deferred<{ resource: { id: string } }>();
      let resumeCalls = 0;

      installMachineProvider({
        resume: async () => {
          resumeCalls += 1;
          if (resumeCalls === 1) {
            firstEntered.resolve();
            return failFirst.promise;
          }
          secondEntered.resolve();
          return finishSecond.promise;
        },
        suspend: async ({ resource }) => ({ resource }),
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "r4-overlapping-sweep-resume",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }
      updateHost(harness.db, harness.hub, created.id, {
        phase: "suspending",
        suspendedAt: Date.now(),
      });

      const sweep1 = sweepMachineLifecycles(harness.deps);
      await firstEntered.promise;
      const sweep2 = sweepMachineLifecycles(harness.deps);

      failFirst.reject(new Error("resume-one-failed"));
      await secondEntered.promise;
      // Yield a microtask so any stale rejection handler would have fired.
      await Promise.resolve();

      const mid = getHost(harness.db, created.id);
      expect(mid?.phase).toBe("resuming");
      expect(mid?.teardownStatus).toBeNull();
      expect(mid?.statusMessage).toBe("Resuming…");

      finishSecond.resolve({ resource: { id: "recovered-box" } });
      await Promise.all([sweep1, sweep2]);

      const final = getHost(harness.db, created.id);
      expect(final?.phase).toBe("active");
      expect(final?.teardownStatus).toBeNull();
      expect(final?.teardownAttempt).toBe(0);
      expect(final?.statusMessage).toBeNull();
    });
  });

  it("preserves provider `this` binding during machine provider validate() (R4-10)", async () => {
    await withTestHarness(async (harness) => {
      installMachineProvider({
        validate(this: { id?: string }) {
          return this?.id === "test-machine"
            ? { action: "accept" }
            : { action: "refuse", message: "Lost this binding" };
        },
      });

      const created = await submitMachine(harness.deps, {
        inputs: null,
        key: "r4-validate-this",
        machineProviderId: "test-machine",
      });
      while (getHost(harness.db, created.id)?.phase === "creating") {
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(getHost(harness.db, created.id)?.phase).toBe("active");
    });
  });
});
