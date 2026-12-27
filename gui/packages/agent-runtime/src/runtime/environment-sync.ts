import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { ThreadEvent } from "@cloudroom/domain";
import { toProviderExecutionContext } from "../execution-options.js";
import type { ProviderExecutionContext } from "../provider-adapter.js";
import {
  resolveThreadEnvironment,
  type DroppedThreadEnvironmentContribution,
  type ResolvedThreadEnvironmentEntry,
} from "../thread-shell-environment.js";
import type {
  AgentRuntimeContributedEnvEntry,
  AgentRuntimeExecutionOptions,
  AgentRuntimeOptions,
} from "../types.js";
import type {
  RuntimeThreadStore,
  ThreadRuntimeConfig,
} from "./thread-store.js";

export interface ResolvedRuntimeEnvironment {
  droppedContributions: DroppedThreadEnvironmentContribution[];
  entries: ResolvedThreadEnvironmentEntry[];
  envVars: Record<string, string>;
}

export interface PreparedExecutionEnvironment {
  execCtx: ProviderExecutionContext;
  resolvedEnv: ResolvedRuntimeEnvironment;
}

/**
 * The thread's storage folder, created if missing: its sandbox may write only this folder, not the parent, so it
 * can't create it. A link there, which an older sandbox could plant, would let it write wherever the link points, so
 * it counts as no folder.
 */
function prepareThreadStoragePath(
  storageRoot: string | undefined,
  threadId: string,
): string | undefined {
  if (!storageRoot) return undefined;
  const targetDir = path.join(storageRoot, threadId);
  try {
    mkdirSync(targetDir, { recursive: true });
    return lstatSync(targetDir).isSymbolicLink() ? undefined : targetDir;
  } catch {
    return targetDir;
  }
}

export function areEnvironmentsEqual(
  previous: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>,
): boolean {
  const prevEntries = Object.entries(previous);
  return (
    prevEntries.length === Object.keys(next).length &&
    prevEntries.every(([k, v]) => next[k] === v)
  );
}

function buildResolvedEnvironmentEvents(params: {
  providerId: string;
  providerThreadId: string;
  resolved: ResolvedRuntimeEnvironment;
  sessionWarning: AgentRuntimeOptions["sessionWarning"];
  threadId: string;
}): ThreadEvent[] {
  const { providerId, providerThreadId, resolved, sessionWarning, threadId } =
    params;
  const baseScope = {
    providerThreadId,
    scope: { kind: "thread" as const },
    threadId,
  };
  const events: ThreadEvent[] = [
    { ...baseScope, entries: resolved.entries, type: "provider.env-resolved" },
    ...resolved.droppedContributions.map((dropped): ThreadEvent => ({
      ...baseScope,
      category: "config",
      details:
        "ROOM_SERVER_URL is unavailable, so its serverPath contribution was not applied.",
      summary: `Dropped environment variable "${dropped.name}" from plugin "${dropped.plugin}".`,
      type: "provider/warning",
    })),
  ];
  const warningText = sessionWarning?.({ env: resolved.envVars, providerId });
  if (warningText) {
    events.push({
      ...baseScope,
      category: "config",
      summary: warningText,
      type: "provider/warning",
    });
  }
  return events;
}

export class RuntimeEnvironmentSync {
  constructor(
    private readonly options: AgentRuntimeOptions,
    private readonly store: RuntimeThreadStore,
  ) {}

  resolveExecutionContext(params: {
    contributedEnv: readonly AgentRuntimeContributedEnvEntry[];
    environmentId: string;
    execOpts: AgentRuntimeExecutionOptions;
    instructions: string | undefined;
    projectId?: string;
    threadId: string;
  }): PreparedExecutionEnvironment {
    const resolvedEnv = resolveThreadEnvironment({
      baseShellEnv: this.options.shellEnv,
      contributedEnv: params.contributedEnv,
      environmentId: params.environmentId,
      ownEnv: { ...process.env, ...this.options.env },
      projectId: params.projectId,
      threadId: params.threadId,
      threadStoragePath: prepareThreadStoragePath(
        this.options.threadStorageRootPath,
        params.threadId,
      ),
    });
    return {
      execCtx: toProviderExecutionContext({
        envVars: resolvedEnv.envVars,
        execOpts: params.execOpts,
        instructions: params.instructions,
      }),
      resolvedEnv,
    };
  }

  emitResolved(params: {
    providerId: string;
    providerThreadId: string;
    resolved: ResolvedRuntimeEnvironment;
    threadId: string;
  }): void {
    const events = buildResolvedEnvironmentEvents({
      ...params,
      sessionWarning: this.options.sessionWarning,
    });
    for (const event of events) {
      this.options.onEvent(event);
    }
  }

  commitTurnEnvironment(params: {
    contributedEnv: readonly AgentRuntimeContributedEnvEntry[];
    currentConfig: ThreadRuntimeConfig;
    execOpts: AgentRuntimeExecutionOptions;
    providerThreadId: string;
    resolved: ResolvedRuntimeEnvironment;
    threadId: string;
  }): void {
    const envChanged = !areEnvironmentsEqual(
      params.currentConfig.envVars,
      params.resolved.envVars,
    );
    this.store.setConfig(params.threadId, {
      ...params.currentConfig,
      contributedEnv: params.contributedEnv,
      envVars: params.resolved.envVars,
      options: params.execOpts,
    });
    if (envChanged) {
      this.emitResolved({
        providerId: params.currentConfig.providerId,
        providerThreadId: params.providerThreadId,
        resolved: params.resolved,
        threadId: params.threadId,
      });
    }
  }
}
