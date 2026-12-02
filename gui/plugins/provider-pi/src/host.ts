import { homedir } from "node:os";
import { defineRpcContract } from "@cloudroom/plugin-sdk";
import {
  experimental_defineHostEntry,
  experimental_nativeCommandsHostContract,
  experimental_nativeRootsHostContract,
} from "@cloudroom/plugin-sdk/host";
import { PiRpcChild } from "./bridge/rpc-child.js";
import { resolvePiNativeRoots } from "./native-roots.js";

export { experimental_providerBridge } from "./bridge/bridge.js";

/** Pi's RPC `get_commands`: extension commands and prompt templates (like ~/.pi/agent/prompts). Its skills already
 *  list from the skill folders, and its built-ins aren't reported (docs/scopes/skills.md). */
async function listPiNativeCommands(cwd: string | null) {
  const child = new PiRpcChild({
    cwd: cwd ?? homedir(),
    env: process.env,
    args: ["--mode", "rpc", "--no-session"],
    onEvent: () => {},
    onChannelMessage: () => {},
    onExit: () => {},
    recordThreadId: null,
  });
  try {
    const data = (await child.requestOk({ type: "get_commands" }, 15_000)) as {
      commands?: { name?: unknown; description?: unknown; source?: unknown; sourceInfo?: { scope?: unknown } }[];
    } | null;
    return {
      commands: (data?.commands ?? []).flatMap((command) => {
        if (typeof command.name !== "string" || command.source === "skill") return [];
        const scope = command.source === "prompt" ? command.sourceInfo?.scope : undefined;
        return [{
          name: command.name,
          description: typeof command.description === "string" ? command.description : null,
          argumentHint: null,
          ...(scope === "user" || scope === "project" ? { origin: scope as "user" | "project" } : {}),
        }];
      }),
    };
  } finally {
    child.kill();
  }
}

export default experimental_defineHostEntry({
  contract: defineRpcContract({
    ...experimental_nativeRootsHostContract,
    ...experimental_nativeCommandsHostContract,
  }),
  handlers: {
    resolveNativeRoots: () =>
      resolvePiNativeRoots({ homeDir: homedir(), env: process.env }),
    listNativeCommands: (input) => listPiNativeCommands(input.cwd),
    // Pi reports no MCP status over RPC.
    listMcpServers: async () => ({ servers: null }),
  },
});
