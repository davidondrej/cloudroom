import {
  providerHealthResultSchema,
  providerInstallationRunResultSchema,
  providerInstallationStatusSchema,
  providerUsageResultSchema,
  type ProviderHealthResult,
  type ProviderInstallationRunResult,
  type ProviderInstallationStatus,
  type ProviderUsageResult,
} from "@cloudroom/provider-bridge-protocol";
import { ignoredJsonRpcResultSchema } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import type { z } from "zod";
import type { AdapterCommand } from "../provider-adapter.js";
import type {
  RuntimeProviderProcess,
  RuntimeProviderProcessManager,
} from "../runtime-provider-process.js";
import type {
  AgentRuntime,
  AgentRuntimeBridgeLaunch,
  AgentRuntimeOptions,
  EnsureProviderArgs,
  ListModelsArgs,
} from "../types.js";
import {
  modelListRpcTimeoutMs,
  requireRequestCommandPlan,
  resolveProviderProcessKey,
} from "./provider-policy.js";
import type { RuntimeCommandTransport } from "./request-recovery.js";
import type { RuntimeThreadStore } from "./thread-store.js";

interface MaintenanceDeps {
  ensureProvider: (args: EnsureProviderArgs) => Promise<void>;
  options: AgentRuntimeOptions;
  processes: RuntimeProviderProcessManager;
  store: RuntimeThreadStore;
  transport: RuntimeCommandTransport;
}

export class RuntimeProviderMaintenance {
  constructor(private readonly deps: MaintenanceDeps) {}

  async listModels(
    args: ListModelsArgs,
  ): ReturnType<AgentRuntime["listModels"]> {
    const { bridgeLaunch, cwd, env, fresh, providerId, restart } = args;
    if (restart) {
      const processKey = resolveProviderProcessKey(providerId, bridgeLaunch);
      if (this.deps.store.hasProcessHostingThreads(processKey)) {
        throw new Error(
          "Cannot restart model discovery on a runtime hosting threads",
        );
      }
      await this.deps.processes.shutdownProvider({ processKey, providerId });
    }
    const proc = await this.ensureReadyProcess(providerId, bridgeLaunch);
    const plan = requireRequestCommandPlan(
      providerId,
      "model/list",
      proc.adapter.buildCommandPlan({
        type: "model/list",
        ...(cwd !== undefined ? { cwd } : {}),
        ...(fresh ? { fresh: true } : {}),
        ...(env ? { env } : {}),
      }),
    );
    const rawResult = await this.deps.transport.sendCommand({
      message: plan,
      proc,
      resultSchema: ignoredJsonRpcResultSchema,
      timeoutMs: modelListRpcTimeoutMs(providerId),
    });
    const { warnings, ...models } =
      proc.adapter.parseModelListResult(rawResult);
    for (const warning of warnings) {
      this.deps.options.onStderr?.(
        `Provider "${providerId}" model/list: ${warning}`,
      );
    }
    return models;
  }

  providerHealth(
    args: Parameters<AgentRuntime["providerHealth"]>[0],
  ): Promise<ProviderHealthResult> {
    return this.runOptionalQuery({
      bridgeLaunch: args.bridgeLaunch,
      command: {
        type: "provider/health",
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      },
      providerId: args.providerId,
      resultSchema: providerHealthResultSchema,
    });
  }

  providerUsage(
    args: Parameters<AgentRuntime["providerUsage"]>[0],
  ): Promise<ProviderUsageResult> {
    return this.runOptionalQuery({
      bridgeLaunch: args.bridgeLaunch,
      command: {
        type: "provider/usage",
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      },
      providerId: args.providerId,
      resultSchema: providerUsageResultSchema,
    });
  }

  providerInstallationStatus(
    args: Parameters<AgentRuntime["providerInstallationStatus"]>[0],
  ): Promise<ProviderInstallationStatus> {
    return this.runRequiredQuery({
      bridgeLaunch: args.bridgeLaunch,
      command: {
        type: "provider/installation/status",
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
        ...(args.requirement !== undefined
          ? { requirement: args.requirement }
          : {}),
      },
      providerId: args.providerId,
      resultSchema: providerInstallationStatusSchema,
    });
  }

  providerInstallationRun(
    args: Parameters<AgentRuntime["providerInstallationRun"]>[0],
  ): Promise<ProviderInstallationRunResult> {
    return this.runRequiredQuery({
      bridgeLaunch: args.bridgeLaunch,
      command: {
        action: args.action,
        type: "provider/installation/run",
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      },
      providerId: args.providerId,
      resultSchema: providerInstallationRunResultSchema,
    });
  }

  private async ensureReadyProcess(
    providerId: string,
    bridgeLaunch: AgentRuntimeBridgeLaunch,
  ): Promise<RuntimeProviderProcess> {
    await this.deps.ensureProvider({ bridgeLaunch, providerId });
    return this.deps.processes.requireProviderProcess({
      processKey: resolveProviderProcessKey(providerId, bridgeLaunch),
      providerId,
    });
  }

  private async runOptionalQuery<
    TResult extends { supported: boolean },
  >(params: {
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    command: Extract<
      AdapterCommand,
      { type: "provider/health" | "provider/usage" }
    >;
    providerId: string;
    resultSchema: z.ZodType<TResult>;
  }): Promise<TResult> {
    const proc = await this.ensureReadyProcess(
      params.providerId,
      params.bridgeLaunch,
    );
    const plan = proc.adapter.buildCommandPlan(params.command);
    if (plan.kind === "noop") {
      return { supported: false } as TResult;
    }
    return this.deps.transport.sendCommand({
      message: plan,
      proc,
      resultSchema: params.resultSchema,
    });
  }

  private async runRequiredQuery<TResult>(params: {
    bridgeLaunch: AgentRuntimeBridgeLaunch;
    command: Extract<
      AdapterCommand,
      { type: "provider/installation/run" | "provider/installation/status" }
    >;
    providerId: string;
    resultSchema: z.ZodType<TResult>;
  }): Promise<TResult> {
    const proc = await this.ensureReadyProcess(
      params.providerId,
      params.bridgeLaunch,
    );
    const plan = requireRequestCommandPlan(
      params.providerId,
      params.command.type,
      proc.adapter.buildCommandPlan(params.command),
    );
    return this.deps.transport.sendCommand({
      message: plan,
      proc,
      resultSchema: params.resultSchema,
    });
  }
}
