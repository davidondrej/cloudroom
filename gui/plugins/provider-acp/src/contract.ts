import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { experimental_aiServicesHostContract } from "@cloudroom/plugin-sdk/ai-services";
import { experimental_nativeRootsHostContract } from "@cloudroom/plugin-sdk/host";
import { experimental_acpAgentProbeSchema } from "@cloudroom/plugin-sdk/provider-bridge/acp";
import { z } from "zod";

export const acpHostContract = defineRpcContract({
  probeAgent: {
    input: z
      .object({
        command: z.string().min(1),
        args: z.array(z.string()),
        env: z.record(z.string(), z.string()),
      })
      .strict(),
    output: experimental_acpAgentProbeSchema,
  },
  ...experimental_aiServicesHostContract,
  ...experimental_nativeRootsHostContract,
});
