import { getAppSettings, getHost } from "@cloudroom/db";
import {
  buildA0LiteCloudroomEnv,
  buildOpenCodeCloudroomEnv,
  buildPiCloudroomProviderEnv,
  CLOUDROOM_INFERENCE_ENV_KEY,
  parseCloudroomInferenceGrant,
  supportsCloudroomInference,
  syncHermesCloudroomConfig,
  syncKimiCloudroomConfig,
  syncOmpCloudroomConfig,
} from "@cloudroom/process-utils/cloudroom-inference";
import { resolveUserMachineEnvironment } from "../machines/environment-settings.js";
import type { AppDeps } from "../../types.js";
import type { HostDaemonContributedEnvEntry } from "@cloudroom/host-daemon-contract";
import {
  githubGitConfiguration,
  resolveGitCredentials,
  withAiCoAuthorStripping,
} from "../machines/git-credentials.js";
import { readPrimaryHostIdFromDataDir } from "./primary-host.js";
import { cloudroom } from "../cloudroom/commands.js";
import type { CloudHostDeps } from "../cloudroom/host-bridge.js";
import { cloudClaudeEnvironment } from "../cloudroom/sandboxes.js";
import { resolvePluginProviderEnv } from "../plugins/plugin-agent-contributions.js";

type HostEnvironmentContext = { hostId: string; projectId: string | null };

export async function resolveHostEnvironment(
  deps: { db: AppDeps["db"]; config: Pick<AppDeps["config"], "dataDir"> },
  context: HostEnvironmentContext,
): Promise<HostDaemonContributedEnvEntry[]> {
  const host = getHost(deps.db, context.hostId);
  if (!host || host.destroyedAt !== null) return [];
  const settings = getAppSettings(deps.db);
  const machine =
    host.machineProviderId !== null &&
    readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) !==
      context.hostId;
  const environment = machine
    ? await resolveMachineEnvironment(
        deps,
        settings.machineGitCredentialsEnabled,
      )
    : [];
  return settings.stripAiCoAuthorsEnabled
    ? withAiCoAuthorStripping(environment)
    : environment;
}

async function resolveMachineEnvironment(
  deps: { db: AppDeps["db"]; config: Pick<AppDeps["config"], "dataDir"> },
  gitCredentialsEnabled: boolean,
): Promise<HostDaemonContributedEnvEntry[]> {
  const builtIn = gitCredentialsEnabled ? await resolveGitCredentials() : [];
  const user = await resolveUserMachineEnvironment(
    deps.db,
    deps.config.dataDir,
  );
  if (!builtIn.length && user.some((entry) => entry.name === "GH_TOKEN"))
    builtIn.push(...githubGitConfiguration());
  return mergeHostAndProviderEnvironment(builtIn, user);
}

/** A signed-out Mac's Local Claude threads use the account's cloud Claude login (ADR 0175). */
export function cloudClaudeLoginEnvironment(
  deps: { config: Pick<AppDeps["config"], "dataDir"> },
  context: { hostId: string; providerId: string },
): HostDaemonContributedEnvEntry[] {
  if (
    context.providerId !== "claude-code" ||
    readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) !==
      context.hostId
  )
    return [];
  return cloudClaudeEnvironment();
}

/** Built-in Cloudroom Inference for signed-in open-source harnesses on this computer (billed to Cloud Credits). */
async function cloudroomInferenceEnvironment(
  deps: CloudHostDeps,
  context: { hostId: string; providerId: string },
): Promise<HostDaemonContributedEnvEntry[]> {
  if (
    !supportsCloudroomInference(context.providerId) ||
    readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) !==
      context.hostId ||
    !getAppSettings(deps.db).cloudroomInferenceEnabled
  ) {
    return [];
  }
  const sandboxes = cloudroom(deps).sandboxes;
  const account = await sandboxes.account().catch(() => null);
  if (!account) return [];
  const grant = parseCloudroomInferenceGrant(
    await sandboxes.inference().catch(() => null),
  );
  if (!grant) return [];
  let vars: Record<string, string>;
  switch (context.providerId) {
    case "pi":
      vars = buildPiCloudroomProviderEnv(grant);
      break;
    case "acp-opencode":
      vars = buildOpenCodeCloudroomEnv(grant, process.env.OPENCODE_CONFIG_CONTENT, "OPENCODE_CONFIG_CONTENT");
      break;
    case "acp-kilo":
      vars = buildOpenCodeCloudroomEnv(grant, process.env.KILO_CONFIG_CONTENT, "KILO_CONFIG_CONTENT");
      break;
    case "acp-a0lite":
      vars = buildA0LiteCloudroomEnv(grant);
      break;
    case "acp-hermes-agent":
      await syncHermesCloudroomConfig(grant).catch(() => false);
      vars = { [CLOUDROOM_INFERENCE_ENV_KEY]: grant.token };
      break;
    case "acp-omp":
      await syncOmpCloudroomConfig(grant).catch(() => false);
      vars = { [CLOUDROOM_INFERENCE_ENV_KEY]: grant.token };
      break;
    case "acp-kimi":
      await syncKimiCloudroomConfig(grant).catch(() => false);
      vars = { [CLOUDROOM_INFERENCE_ENV_KEY]: grant.token };
      break;
  }
  return Object.entries(vars).map(([name, value]) => ({
    name,
    value,
    source: { core: "machine-environment" },
    reason: "Cloudroom Inference",
  }));
}

/**
 * The login Cloudroom hands a provider's CLI: Cloudroom Inference for open-source harnesses, the picked Codex account,
 * a signed-out Mac's cloud Claude login, or the account the user picked (the Accounts plugin), which wins. Threads get
 * it on every turn. Helper calls (naming, purpose) pass no thread.
 */
export async function providerLoginEnvironment(
  deps: CloudHostDeps,
  context: {
    hostId: string;
    providerId: string;
    threadId?: string;
    projectId?: string;
    model?: string;
  },
): Promise<HostDaemonContributedEnvEntry[]> {
  const { providerId, ...pluginContext } = context;
  const builtIn =
    providerId === "codex"
      ? await cloudroom(deps).codexAccounts.environment()
      : providerId === "claude-code"
        ? cloudClaudeLoginEnvironment(deps, context)
        : await cloudroomInferenceEnvironment(deps, context);
  return mergeHostAndProviderEnvironment(
    builtIn,
    await resolvePluginProviderEnv({ providerId, context: pluginContext }),
  );
}

/** The same login as plain variables, for a call outside a thread: a helper's, or listing models. */
export async function providerLoginEnv(
  ...args: Parameters<typeof providerLoginEnvironment>
): Promise<Record<string, string>> {
  return Object.fromEntries(
    (await providerLoginEnvironment(...args)).flatMap(({ name, value }) =>
      typeof value === "string" ? [[name, value]] : [],
    ),
  );
}

export function mergeHostAndProviderEnvironment(
  host: readonly HostDaemonContributedEnvEntry[],
  provider: readonly HostDaemonContributedEnvEntry[],
): HostDaemonContributedEnvEntry[] {
  const providerNames = new Set(provider.map((entry) => entry.name));
  return [
    ...host.filter((entry) => !providerNames.has(entry.name)),
    ...provider,
  ];
}
