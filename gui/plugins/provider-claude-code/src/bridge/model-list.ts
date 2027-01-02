import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import {
  experimental_compareVersions as compareVersions,
  experimental_readCliVersion as readCliVersion,
  type AvailableModel,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { CLAUDE_CODE_ACTIVE_CATALOG } from "../model-catalog.js";
import {
  applyClaudeEffortSettings,
  buildClaudeCodeModels,
  type ClaudeEffortSettings,
} from "../model-list.js";
import { translateMissingClaudeCliError } from "./missing-cli-error.js";
import {
  buildSdkPermissionOptions,
  claudeSpawnOptions,
} from "./sdk-session.js";
import { resolveClaudeCodeExecutable } from "./session-options.js";

function createProbeQueryOptions(env: NodeJS.ProcessEnv): Options {
  const executable = resolveClaudeCodeExecutable({ env });
  return {
    cwd: process.cwd(),
    env,
    maxTurns: 0,
    ...buildSdkPermissionOptions({
      permissionMode: "bypassPermissions",
      approvedPlanPermissionMode: undefined,
    }),
    persistSession: false,
    settingSources: [],
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
    ...claudeSpawnOptions({
      onStderr: () => undefined,
      record: false,
      threadId: () => null,
    }),
  };
}

async function loadUserEffortSettings(
  env: NodeJS.ProcessEnv,
): Promise<ClaudeEffortSettings> {
  const configDir =
    env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  try {
    const raw = await readFile(join(configDir, "settings.json"), "utf8");
    return (JSON.parse(raw) as ClaudeEffortSettings | null) ?? {};
  } catch {
    return {};
  }
}

export async function listClaudeCodeBridgeModels(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  models: AvailableModel[];
  selectedOnlyModels: AvailableModel[];
  signedOut?: boolean;
}> {
  let probe: ReturnType<typeof query>;
  try {
    probe = query({ options: createProbeQueryOptions(env), prompt: "." });
  } catch (err) {
    throw translateMissingClaudeCliError(err);
  }

  try {
    const [{ account, models }, userSettings] = await Promise.all([
      probe.initializationResult(),
      loadUserEffortSettings(env),
    ]);
    return {
      ...applyClaudeEffortSettings(
        buildClaudeCodeModels(models),
        userSettings,
        models,
      ),
      signedOut: account?.tokenSource === "none" && !account.apiKeySource,
    };
  } catch (err) {
    throw translateMissingClaudeCliError(err);
  } finally {
    probe.close();
  }
}

/** Rejects local turns when the host CLI is below the model's minimum (#2235). */
export async function claudeModelCliVersionError(
  model: string | undefined,
  executable: string | undefined,
  verifiedClis?: Set<string>,
): Promise<string | null> {
  const catalogEntry = CLAUDE_CODE_ACTIVE_CATALOG.find(
    (entry) => entry.model === model,
  );
  const minVersion = catalogEntry?.minimumCliVersion;
  if (!catalogEntry || !minVersion || !executable) return null;

  const cacheKey = `${executable}\n${minVersion}`;
  if (verifiedClis?.has(cacheKey)) return null;

  const detected = await readCliVersion(executable);
  if (detected === null) return null;
  if (compareVersions(detected, minVersion) >= 0) {
    verifiedClis?.add(cacheKey);
    return null;
  }
  return `${catalogEntry.displayName} needs Claude Code ${minVersion} or newer; this computer has ${detected}. Update Claude Code, or run this thread in Cloud.`;
}
