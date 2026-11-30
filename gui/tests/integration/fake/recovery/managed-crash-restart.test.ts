import { describe, it } from "vitest";
import {
  waitForHostConnected,
  waitForHostDisconnected,
} from "../../helpers/assertions.js";
import { withHarness } from "../../helpers/harness.js";
import {
  createRecoveryThread,
  RECOVERY_TEST_TIMEOUT_MS,
  RECOVERY_TIMEOUT_MS,
  sendEchoAndWaitForIdle,
} from "./shared.js";

describe.sequential("fake provider managed crash recovery integration", () => {
  it(
    "survives a crash with a managed-worktree environment and resumes after restart",
    () =>
      withHarness(
        { builtinPlugins: ["environment-git-worktree"] },
        async (harness) => {
          const { thread } = await createRecoveryThread(
            harness,
            "Managed Worktree Crash Restart",
            "managed-worktree",
          );

          await sendEchoAndWaitForIdle(
            harness.api,
            thread.id,
            "before managed crash",
          );

          await harness.crashDaemon();
          await waitForHostDisconnected(
            harness.api,
            harness.hostId,
            RECOVERY_TIMEOUT_MS,
          );

          await harness.startDaemon();
          await waitForHostConnected(harness.api, RECOVERY_TIMEOUT_MS);

          await sendEchoAndWaitForIdle(
            harness.api,
            thread.id,
            "after managed crash",
          );
        },
      ),
    RECOVERY_TEST_TIMEOUT_MS,
  );
});
