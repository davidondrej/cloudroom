import type {
  ExperimentalPluginProviderEnvContext,
  ExperimentalPluginProviderEnvEntry,
  ExperimentalPluginProviderEnvHealth,
  ExperimentalPluginProviderEnvHealthContext,
  PluginAiServices,
  PluginEnvironmentProviderDeclaration,
  PluginEnvironments,
  PluginHosts,
  PluginMachines,
  PluginProviders,
  RoomPluginApi,
} from "@cloudroom/plugin-sdk";
import {
  aiServiceAlreadyRegisteredMessage,
  assertAiServiceRegistrable,
  environmentCompositionSchema,
  isStandardSchema,
  providerAlreadyRegisteredMessage,
  providerIconRefusalMessage,
  providerWithoutBridgeMessage,
  undeclaredIconProblem,
  validatePluginAiServiceDeclaration,
  validatePluginEnvironmentProviderDeclaration,
  validatePluginMachineProviderDeclaration,
  validatePluginProviderDeclaration,
  validatePluginProviderEnvEntries,
  validateProviderEnvContribution,
  validateRpcValue,
  validateServerAccessProviderDeclaration,
  normalizeRpcJsonResult,
  type NormalizedPluginEnvironmentComposition,
} from "../../internal/host-policy.js";
import { formatError, throwRpcFailure, type FakeHostState } from "./state.js";
import type {
  ExperimentalFakeHostRpcCall,
  FakeHostSignalSubscription,
  ProviderDeclarationInput,
} from "./types.js";

function assertDeclaredIcon(
  state: FakeHostState,
  entityId: string,
  icon: unknown,
): void {
  if (icon === null || icon === undefined) return;
  const problem = undeclaredIconProblem(
    state.pluginId,
    state.declaredIconNames,
    icon as Parameters<typeof undeclaredIconProblem>[2],
  );
  if (problem !== null) {
    throw new Error(providerIconRefusalMessage(entityId, problem));
  }
}

function registerDisposableEntry<T>(
  state: FakeHostState,
  list: T[],
  entry: T,
): { dispose(): void } {
  list.push(entry);
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    const idx = list.indexOf(entry);
    if (idx !== -1) list.splice(idx, 1);
  };
  state.disposeHooks.push(dispose);
  return { dispose };
}

export function buildProvidersApi(state: FakeHostState): PluginProviders {
  return {
    register(declaration: ProviderDeclarationInput) {
      state.assertLive();
      const normalized = validatePluginProviderDeclaration(declaration);
      assertDeclaredIcon(state, normalized.id, normalized.icon);
      if (state.options.experimental_hostEntry === false) {
        throw new Error(providerWithoutBridgeMessage(normalized.id));
      }
      if (
        state.providerRegistrations.some((entry) => entry.id === normalized.id)
      ) {
        throw new Error(providerAlreadyRegisteredMessage(normalized.id));
      }
      return registerDisposableEntry(
        state,
        state.providerRegistrations,
        normalized,
      );
    },
    experimental_contributeEnv(providerId, resolve) {
      state.assertLive();
      validateProviderEnvContribution(
        "provider environment contribution",
        providerId,
        resolve,
        state.providerEnvResolvers,
      );
      state.providerEnvResolvers.set(providerId, resolve);
    },
    experimental_contributeEnvHealth(providerId, resolve) {
      state.assertLive();
      validateProviderEnvContribution(
        "provider environment health contribution",
        providerId,
        resolve,
        state.providerEnvHealthResolvers,
      );
      state.providerEnvHealthResolvers.set(providerId, resolve);
    },
  };
}

export function buildAiServicesApi(state: FakeHostState): PluginAiServices {
  return {
    register(declaration) {
      state.assertLive();
      const normalized = validatePluginAiServiceDeclaration(declaration);
      assertAiServiceRegistrable({
        id: normalized.id,
        hostArtifact:
          state.options.experimental_hostEntry === false ? null : "declared",
        hostArtifactProblem: null,
      });
      if (
        state.aiServiceRegistrations.some((entry) => entry.id === normalized.id)
      ) {
        throw new Error(aiServiceAlreadyRegisteredMessage(normalized.id));
      }
      return registerDisposableEntry(
        state,
        state.aiServiceRegistrations,
        normalized,
      );
    },
    async complete() {
      throw new Error("AI completions are unavailable in the fake plugin host");
    },
  };
}

export function buildEnvironmentsAndMachinesApis(state: FakeHostState): {
  experimental_environments: PluginEnvironments;
  experimental_machines: PluginMachines;
  experimental_serverAccess: RoomPluginApi["experimental_serverAccess"];
} {
  const unavailableMachineBootstrap = (): never => {
    throw new Error(
      "Configure machineBootstrap in createFakePluginHost to exercise machine bootstrap",
    );
  };

  return {
    experimental_environments: {
      register(
        declaration:
          | PluginEnvironmentProviderDeclaration
          | NormalizedPluginEnvironmentComposition,
      ) {
        state.assertLive();
        if ("machineProviderId" in declaration) {
          const composition = environmentCompositionSchema.parse(declaration);
          assertDeclaredIcon(state, composition.id, composition.icon);
          if (state.environmentProviders.has(composition.id)) {
            throw new Error(
              "Environment ID is already registered as a concrete provider",
            );
          }
          state.environmentCompositions.set(composition.id, composition);
          return;
        }
        if (state.environmentCompositions.has(declaration.id)) {
          throw new Error(
            "Environment ID is already registered as a composition",
          );
        }
        const provider =
          validatePluginEnvironmentProviderDeclaration(declaration);
        assertDeclaredIcon(state, provider.id, provider.icon);
        state.environmentProviders.set(provider.id, provider);
      },
      async recheck() {
        state.assertLive();
        state.requestedDrains += 1;
      },
    },
    experimental_machines: {
      async getResource(hostId) {
        state.assertLive();
        return state.options.machineResource
          ? state.options.machineResource(hostId)
          : null;
      },
      ...(state.options.machineBootstrap ?? {
        bootstrap: unavailableMachineBootstrap,
      }),
      register(declaration) {
        state.assertLive();
        const provider = validatePluginMachineProviderDeclaration(declaration);
        assertDeclaredIcon(state, provider.id, provider.icon);
        state.machineProviders.set(provider.id, provider);
      },
    },
    experimental_serverAccess: {
      register(declaration) {
        state.assertLive();
        validateServerAccessProviderDeclaration(declaration);
        if (state.serverAccessProviders.has(declaration.id)) {
          throw new Error(
            `Server access provider "${declaration.id}" is already registered`,
          );
        }
        state.serverAccessProviders.set(declaration.id, declaration);
      },
      recheck() {
        state.assertLive();
        state.requestedDrains += 1;
      },
    },
  };
}

function buildHostClient<
  Contract extends import("@cloudroom/plugin-sdk").PluginRpcContract,
  Signals extends import("@cloudroom/plugin-sdk").ExperimentalHostSignals = {},
>(
  state: FakeHostState,
  config: {
    readonly contract: Contract;
    readonly experimental_signals?: Signals;
  },
): import("@cloudroom/plugin-sdk").ExperimentalHostClient<Contract, Signals> {
  const { contract, experimental_signals } = config;
  return {
    async call(method, input, callOptions) {
      state.assertLive();
      const methodContract = contract[method];
      if (methodContract === undefined) {
        throw new Error(`unknown host rpc method "${String(method)}"`);
      }
      if (
        typeof callOptions !== "object" ||
        callOptions === null ||
        typeof callOptions.hostId !== "string" ||
        callOptions.hostId.length === 0
      ) {
        throw new Error(
          `host rpc method "${String(method)}" requires a host id`,
        );
      }
      if (callOptions.signal?.aborted) {
        throw Object.assign(new Error("Host plugin call was cancelled"), {
          name: "AbortError",
        });
      }
      const validatedInput = normalizeRpcJsonResult(
        await validateRpcValue(
          methodContract.input,
          input,
          "input",
          throwRpcFailure,
        ),
        throwRpcFailure,
      );
      const callRecord: ExperimentalFakeHostRpcCall = {
        method: String(method),
        input: validatedInput,
        hostId: callOptions.hostId,
        ...(callOptions.signal === undefined
          ? {}
          : { signal: callOptions.signal }),
      };
      state.hostRpcCalls.push(callRecord);
      if (state.options.experimental_callHostRpc === undefined) {
        throw new Error(
          `fake plugin host has no experimental_callHostRpc stub for "${String(method)}"`,
        );
      }
      const rawOutput =
        await state.options.experimental_callHostRpc(callRecord);
      const validatedOutput = await validateRpcValue(
        methodContract.output,
        rawOutput,
        "output",
        throwRpcFailure,
      );
      return normalizeRpcJsonResult(validatedOutput, throwRpcFailure) as never;
    },
    experimental_onWorkerExit(handler) {
      state.assertLive();
      if (typeof handler !== "function") {
        throw new Error("host worker exit subscription requires a handler");
      }
      state.hostWorkerExitSubscriptions.push(handler);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const idx = state.hostWorkerExitSubscriptions.indexOf(handler);
        if (idx >= 0) state.hostWorkerExitSubscriptions.splice(idx, 1);
      };
    },
    experimental_onSignal(signal, handler) {
      state.assertLive();
      const descriptor = experimental_signals?.[signal];
      if (
        typeof signal !== "string" ||
        signal.length === 0 ||
        typeof descriptor !== "object" ||
        descriptor === null ||
        !isStandardSchema(descriptor.payload)
      ) {
        throw new Error(`unknown host signal "${String(signal)}"`);
      }
      if (typeof handler !== "function") {
        throw new Error("host signal subscription requires a handler");
      }
      const subscription: FakeHostSignalSubscription = {
        signal,
        payloadSchema: descriptor.payload,
        handler: handler as FakeHostSignalSubscription["handler"],
      };
      state.hostSignalSubscriptions.push(subscription);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const idx = state.hostSignalSubscriptions.indexOf(subscription);
        if (idx >= 0) state.hostSignalSubscriptions.splice(idx, 1);
      };
    },
  };
}

export function buildHostsApi(state: FakeHostState): PluginHosts {
  return {
    experimental_client(config) {
      return buildHostClient(state, config);
    },
    async ensureSharedPortTunnel(hostId) {
      state.assertLive();
      if (hostId.trim().length === 0) {
        throw new Error("shared-port hostId must be non-empty");
      }
      const identity = state.options.sharedPortTunnelIdentities?.[hostId];
      if (identity === undefined) {
        throw new Error(`host ${hostId} has no shared-port tunnel identity`);
      }
      return { ...identity };
    },
    declareSharedPorts(hostId, ports) {
      state.assertLive();
      if (hostId.trim().length === 0) {
        throw new Error("shared-port hostId must be non-empty");
      }
      const normalizedPorts = [...new Set(ports)].sort((a, b) => a - b);
      for (const port of normalizedPorts) {
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(
            `shared port ${String(port)} must be an integer between 1 and 65535`,
          );
        }
      }
      const record = { hostId, ports: normalizedPorts };
      const existingIdx = state.sharedPortDeclarations.findIndex(
        (entry) => entry.hostId === hostId,
      );
      if (existingIdx === -1) {
        state.sharedPortDeclarations.push(record);
      } else {
        state.sharedPortDeclarations[existingIdx] = record;
      }
    },
  };
}

export async function resolveFakeProviderEnv(
  state: FakeHostState,
  providerId: string,
  context: ExperimentalPluginProviderEnvContext,
): Promise<ExperimentalPluginProviderEnvEntry[]> {
  state.assertLive();
  const resolver = state.providerEnvResolvers.get(providerId);
  if (resolver === undefined) return [];
  try {
    return validatePluginProviderEnvEntries(await resolver(context));
  } catch (error) {
    if (error instanceof Error && error.name === "ProviderLoginError") {
      throw error;
    }
    state.emitLog(
      "warn",
      `provider environment contribution failed: ${formatError(error)}`,
    );
    return [];
  }
}

export async function resolveFakeProviderEnvHealth(
  state: FakeHostState,
  providerId: string,
  context: ExperimentalPluginProviderEnvHealthContext,
): Promise<ExperimentalPluginProviderEnvHealth | null> {
  state.assertLive();
  if (!state.providerEnvResolvers.has(providerId)) return null;
  const resolver = state.providerEnvHealthResolvers.get(providerId);
  if (resolver === undefined) return null;
  try {
    const health = await resolver(context);
    if (health === null) return null;
    if (health.label.trim().length === 0) {
      throw new Error("label must not be empty");
    }
    if (health.statusMessage.trim().length === 0) {
      throw new Error("statusMessage must not be empty");
    }
    return health;
  } catch (error) {
    state.emitLog(
      "warn",
      `provider environment health contribution failed: ${formatError(error)}`,
    );
    return null;
  }
}

export async function emitFakeHostWorkerExit(
  state: FakeHostState,
  hostId: string,
): Promise<void> {
  state.assertLive();
  if (hostId.trim().length === 0) {
    throw new Error("host worker exit hostId must be non-empty");
  }
  for (const handler of [...state.hostWorkerExitSubscriptions]) {
    await handler({ hostId });
  }
}

export async function emitFakeHostSignal(
  state: FakeHostState,
  hostId: string,
  signal: string,
  payload: unknown,
): Promise<void> {
  state.assertLive();
  if (hostId.trim().length === 0) {
    throw new Error("host signal hostId must be non-empty");
  }
  const matching = state.hostSignalSubscriptions.filter(
    (entry) => entry.signal === signal,
  );
  for (const subscription of matching) {
    const wirePayload = normalizeRpcJsonResult(
      await validateRpcValue(
        subscription.payloadSchema,
        payload,
        "input",
        throwRpcFailure,
      ),
      throwRpcFailure,
    );
    const decoded = await validateRpcValue(
      subscription.payloadSchema,
      wirePayload,
      "input",
      throwRpcFailure,
    );
    await subscription.handler({ hostId, payload: decoded });
  }
}
