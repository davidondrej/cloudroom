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

describe.sequential("fake provider managed graceful recovery integration", () => {
  it(
    "restarts cleanly with a managed-worktree environment and continues the thread",
    () =>
      withHarness(
        { builtinPlugins: ["environment-git-worktree"] },
        async (harness) => {
          const { thread } = await createRecoveryThread(
            harness,
            "Managed Worktree Graceful Restart",
            "managed-worktree",
          );

          await sendEchoAndWaitForIdle(
            harness.api,
            thread.id,
            "before managed restart",
          );

          await harness.shutdownDaemon("managed-restart");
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
            "after managed restart",
          );
        },
      ),
    RECOVERY_TEST_TIMEOUT_MS,
  );
});
