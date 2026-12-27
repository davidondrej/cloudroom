import { describe, expect, it } from "vitest";
import {
  waitForHostConnected,
  waitForHostDisconnected,
} from "../../helpers/assertions.js";
import { withHarness } from "../../helpers/harness.js";
import {
  createRecoveryThread,
  RECOVERY_TEST_TIMEOUT_MS,
  RECOVERY_TIMEOUT_MS,
  requireSessionId,
  sendEchoAndWaitForIdle,
} from "./shared.js";

describe.sequential("fake provider graceful recovery integration", () => {
  it(
    "restarts cleanly after a graceful shutdown and continues an existing thread",
    () =>
      withHarness(async (harness) => {
        const { thread } = await createRecoveryThread(
          harness,
          "Graceful Shutdown Recovery",
        );
        const oldSessionId = requireSessionId(harness);

        await sendEchoAndWaitForIdle(
          harness.api,
          thread.id,
          "before graceful restart",
        );

        await harness.shutdownDaemon("graceful-restart");
        await waitForHostDisconnected(
          harness.api,
          harness.hostId,
          RECOVERY_TIMEOUT_MS,
        );

        await harness.startDaemon();
        await waitForHostConnected(harness.api, RECOVERY_TIMEOUT_MS);
        const newSessionId = requireSessionId(harness);
        expect(newSessionId).not.toBe(oldSessionId);

        await sendEchoAndWaitForIdle(
          harness.api,
          thread.id,
          "after graceful restart",
        );
      }),
    RECOVERY_TEST_TIMEOUT_MS,
  );
});
