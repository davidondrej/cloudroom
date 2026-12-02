import os from "node:os";
import { experimental_defineHostEntry } from "@cloudroom/plugin-sdk/host";
import {
  experimental_listAcpAgentCommands,
  experimental_probeAcpAgent,
} from "@cloudroom/plugin-sdk/provider-bridge/acp";
import { KNOWN_ACP_AGENTS } from "./known-agents.js";
import { acpHostContract } from "./contract.js";
import { resolveAcpNativeRoots } from "./native-roots/index.js";

export { experimental_acpProviderBridge as experimental_providerBridge } from "@cloudroom/plugin-sdk/provider-bridge/acp";

export default experimental_defineHostEntry({
  contract: acpHostContract,
  handlers: {
    probeAgent: async (input, context) =>
      experimental_probeAcpAgent({
        command: input.command,
        args: input.args,
        env: input.env,
        cwd: context.experimental_paths.tempDir,
      }),
    // The agent's own "/" commands, from its available_commands_update after session/new (docs/scopes/skills.md).
    listNativeCommands: async (input, context) => {
      const launch = KNOWN_ACP_AGENTS.find(({ id }) => id === input.providerId)?.launch;
      return {
        commands: launch
          ? await experimental_listAcpAgentCommands({
              command: launch.command,
              args: launch.args,
              env: launch.env,
              cwd: input.cwd ?? context.experimental_paths.tempDir,
            })
          : [],
      };
    },
    // ACP has no MCP status; core shows the servers set up on this computer instead.
    listMcpServers: async () => ({ servers: null }),
    resolveNativeRoots: (input) =>
      resolveAcpNativeRoots({
        agentId: input.providerId,
        cwd: input.cwd,
        homeDir: os.homedir(),
        env: process.env,
      }),
  },
});
