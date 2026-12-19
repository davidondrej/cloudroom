import os from "node:os";
import { defineRpcContract } from "@cloudroom/plugin-sdk";
import {
  experimental_aiServicesHostContract,
  type ExperimentalAiInferenceCompleteOutput,
  type ExperimentalAiVoiceTranscribeOutput,
} from "@cloudroom/plugin-sdk/ai-services";
import {
  experimental_defineHostEntry,
  experimental_nativeRootsHostContract,
  type ExperimentalNativeRootsResolveAnswer,
} from "@cloudroom/plugin-sdk/host";
import {
  completeCodexInference,
  transcribeCodexVoice,
} from "./ai/chatgpt-client.js";
import { toAiServiceFailure } from "./ai/failure.js";
import { resolveCodexNativeRoots } from "./native-roots.js";

export { experimental_providerBridge } from "./bridge/bridge.js";

export const CODEX_AI_SERVICE_ID = "codex";

const hostRpcContract = defineRpcContract({
  ...experimental_aiServicesHostContract,
  ...experimental_nativeRootsHostContract,
});

async function runForCodexService<TOutput>(
  serviceId: string,
  execute: () => Promise<TOutput>,
): Promise<TOutput | ReturnType<typeof toAiServiceFailure>> {
  if (serviceId !== CODEX_AI_SERVICE_ID) {
    return {
      ok: false,
      code: "request_failed",
      message: `This plugin serves no AI service "${serviceId}".`,
    };
  }
  try {
    return await execute();
  } catch (err) {
    return toAiServiceFailure(err);
  }
}

export default experimental_defineHostEntry({
  contract: hostRpcContract,
  handlers: {
    resolveNativeRoots: (): Promise<ExperimentalNativeRootsResolveAnswer> =>
      resolveCodexNativeRoots({ homeDir: os.homedir(), env: process.env }),
    "ai.inference.complete": (
      input,
      context,
    ): Promise<ExperimentalAiInferenceCompleteOutput> =>
      runForCodexService(input.serviceId, () =>
        completeCodexInference(input, context.signal),
      ),
    "ai.voice.transcribe": (
      input,
    ): Promise<ExperimentalAiVoiceTranscribeOutput> =>
      runForCodexService(input.serviceId, () => transcribeCodexVoice(input)),
  },
});
