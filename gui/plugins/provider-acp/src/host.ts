import os from "node:os";
import type { ExperimentalAiVoiceTranscribeOutput } from "@cloudroom/plugin-sdk/ai-services";
import {
  experimental_defineHostEntry,
  type ExperimentalHostWorkerLease,
} from "@cloudroom/plugin-sdk/host";
import { experimental_probeAcpAgent } from "@cloudroom/plugin-sdk/provider-bridge/acp";
import { completeAntigravityInference } from "./ai-inference.js";
import { AntigravityLogin } from "./antigravity-login.js";
import { acpHostContract } from "./contract.js";
import { resolveAcpNativeRoots } from "./native-roots/index.js";

export { experimental_acpProviderBridge as experimental_providerBridge } from "@cloudroom/plugin-sdk/provider-bridge/acp";

let lease: ExperimentalHostWorkerLease | null = null;
const release = () => {
  const previous = lease;
  lease = null;
  void previous?.dispose();
};
const antigravityLogin = new AntigravityLogin(release);

export default experimental_defineHostEntry({
  contract: acpHostContract,
  handlers: {
    async antigravityLogin(input, context) {
      // A pending sign-in lives in this worker, so it must outlast the call.
      const result = await antigravityLogin.run(input);
      if (result.state === "waiting" || result.state === "connecting")
        lease ??= context.experimental_retainWorker();
      return result;
    },
    probeAgent: async (input, context) =>
      experimental_probeAcpAgent({
        command: input.command,
        args: input.args,
        env: input.env,
        cwd: context.experimental_paths.tempDir,
      }),
    resolveNativeRoots: (input) =>
      resolveAcpNativeRoots({
        agentId: input.providerId,
        cwd: input.cwd,
        homeDir: os.homedir(),
        env: process.env,
      }),
    "ai.inference.complete": (input, context) =>
      input.serviceId === "acp-antigravity"
        ? completeAntigravityInference(
            input,
            context.signal,
            context.experimental_paths.tempDir,
          )
        : Promise.resolve({
            ok: false,
            code: "request_failed",
            message: `This plugin serves no AI service "${input.serviceId}".`,
          }),
    "ai.voice.transcribe":
      async (): Promise<ExperimentalAiVoiceTranscribeOutput> => ({
        ok: false,
        code: "request_failed",
        message: "Antigravity does not transcribe voice.",
      }),
  },
  dispose() {
    antigravityLogin.stop();
    release();
  },
});
