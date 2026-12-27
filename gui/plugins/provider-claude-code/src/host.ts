import os from "node:os";
import { defineRpcContract } from "@cloudroom/plugin-sdk";
import {
  experimental_aiServicesHostContract,
  type ExperimentalAiVoiceTranscribeOutput,
} from "@cloudroom/plugin-sdk/ai-services";
import {
  experimental_defineHostEntry,
  type ExperimentalHostWorkerLease,
} from "@cloudroom/plugin-sdk/host";
import { completeClaudeInference } from "./ai-inference.js";
import { ClaudeLogin } from "./host-login.js";
import { claudeLoginHostContract } from "./login-contract.js";
import { resolveClaudeNativeRoots } from "./native-roots.js";

export { experimental_providerBridge } from "./bridge/bridge.js";

function createAccountRunner() {
  let activeLease: ExperimentalHostWorkerLease | null = null;
  const releaseLease = () => {
    const held = activeLease;
    activeLease = null;
    void held?.dispose();
  };
  const loginFlow = new ClaudeLogin(releaseLease);

  return {
    async run(
      input: Parameters<ClaudeLogin["run"]>[0],
      retain: () => ExperimentalHostWorkerLease,
    ) {
      activeLease ??= retain();
      const outcome = await loginFlow.run(input);
      if (outcome.state !== "waiting") {
        releaseLease();
      }
      return outcome;
    },
    shutdown() {
      loginFlow.stop();
      releaseLease();
    },
  };
}

const accountRunner = createAccountRunner();

const VOICE_UNSUPPORTED: ExperimentalAiVoiceTranscribeOutput = {
  ok: false,
  code: "request_failed",
  message: "Claude Code does not transcribe voice.",
};

export default experimental_defineHostEntry({
  contract: defineRpcContract({
    ...claudeLoginHostContract,
    ...experimental_aiServicesHostContract,
  }),
  handlers: {
    account: (input, context) =>
      accountRunner.run(input, () => context.experimental_retainWorker()),
    resolveNativeRoots: ({ cwd }) =>
      resolveClaudeNativeRoots({
        cwd,
        env: process.env,
        homeDir: os.homedir(),
      }),
    "ai.inference.complete": (input, context) =>
      completeClaudeInference(input, context.signal),
    "ai.voice.transcribe": async () => VOICE_UNSUPPORTED,
  },
  dispose: () => accountRunner.shutdown(),
});
