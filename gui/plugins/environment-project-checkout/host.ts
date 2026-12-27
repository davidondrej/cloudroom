import { experimental_defineHostEntry } from "@cloudroom/plugin-sdk/host";
import { createHostProgress } from "room-environment-provider-host/progress";
import { checkoutHostContract, checkoutHostSignals } from "./contract.js";
import { attachCheckout, inspectCheckout } from "./host/git-checkout.js";

export function createCheckoutHostEntry() {
  return experimental_defineHostEntry({
    contract: checkoutHostContract,
    experimental_signals: checkoutHostSignals,
    handlers: {
      async attach(input, context) {
        try {
          const attached = await attachCheckout({
            path: input.path,
            branch: input.branch,
            onProgress: createHostProgress({
              operationId: input.operationId,
              emit: (payload) =>
                context.experimental_emitSignal("progress", payload),
            }),
            signal: context.signal,
          });
          return { status: "attached", ...attached } as const;
        } catch (error) {
          if (context.signal.aborted) throw error;
          return {
            status: "failed",
            message: error instanceof Error ? error.message : String(error),
          } as const;
        }
      },
      inspectCheckout: (input, context) =>
        inspectCheckout({ path: input.path, signal: context.signal }),
    },
  });
}

export default createCheckoutHostEntry();
