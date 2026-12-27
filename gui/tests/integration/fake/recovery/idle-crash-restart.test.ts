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

describe.sequential("fake provider idle crash recovery integration", () => {
  it(
    "survives an ungraceful daemon crash and resumes idle work after restart",
    () =>
      withHarness(async (harness) => {
        const { thread } = await createRecoveryThread(
          harness,
          "Crash Recovery Idle",
        );

        await sendEchoAndWaitForIdle(
          harness.api,
          thread.id,
          "before crash restart",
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
          "after crash restart",
        );
      }),
    RECOVERY_TEST_TIMEOUT_MS,
  );
});
