import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { registerProviderRetryCli } from "./src/cli.js";
import { DEFAULT_MAXIMUM_WAIT_MS, decideRetry } from "./src/retry-policy.js";

const MAXIMUM_WAIT_OPTIONS = ["6 hours", "24 hours", "No limit"] as const;

export const loopFallbackRpcContract = defineRpcContract({
  loopFallback: {
    input: z.object({ fallback: z.boolean().optional() }).strict(),
    output: z.object({ fallback: z.boolean() }).strict(),
  },
});

function maximumWaitMs(value: string): number | null {
  switch (value) {
    case "6 hours":
      return DEFAULT_MAXIMUM_WAIT_MS;
    case "24 hours":
      return 24 * 60 * 60 * 1_000;
    case "No limit":
      return null;
    default:
      throw new Error(
        `Unsupported maximum provider retry wait: ${String(value)}`,
      );
  }
}

export default async function plugin(room: RoomPluginApi) {
  const settings = room.settings.define({
    maximumWait: {
      type: "select",
      label: "Maximum automatic wait",
      description:
        "Do not schedule a subscription-limit retry when its reset is farther away than this.",
      options: [...MAXIMUM_WAIT_OPTIONS],
      default: "6 hours",
    },
  });
  const initialSettings = await settings.get();
  let maximumWait = maximumWaitMs(initialSettings.maximumWait);
  settings.onChange((next) => {
    maximumWait = maximumWaitMs(next.maximumWait);
  });

  /**
   * The retry decision, which is the whole plugin.
   *
   * Everything it needs — which turn failed, what the provider said about its
   * windows, how many times this turn has been retried — arrives on the event.
   * What is left is policy, and then one call: core owns the queue, the
   * schedule and the re-attempt, so asking for the retry IS scheduling it.
   */
  room.events.on("turn.failed", async (event) => {
    // Cloud plan limits use Core's own resume loop, not Local provider-retry.
    if (event.errorInfo?.providerCode === "cloud_plan_limit") {
      return;
    }
    const decision = decideRetry({
      failure: event,
      maximumWaitMs: maximumWait,
      now: Date.now(),
      random: Math.random(),
    });
    if (decision.kind === "decline") {
      return;
    }
    try {
      await room.sdk.threads.retry({
        threadId: event.threadId,
        turnRequestId: event.requestId,
        sendAt: decision.sendAt,
        reason: decision.reason,
      });
    } catch (error) {
      room.log.debug(
        `Retry not scheduled for ${event.threadId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  room.rpc.register(loopFallbackRpcContract, {
    async loopFallback({ fallback }) {
      const settings = await room.sdk.cloudroom.automations({
        action: "settings",
        ...(fallback === undefined ? {} : { fallback }),
      });
      return { fallback: settings.fallback !== false };
    },
  });

  registerProviderRetryCli(room);
}
