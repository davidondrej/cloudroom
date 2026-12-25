import {
  GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID,
  PERSONAL_WORKSPACE_ENVIRONMENT_PROVIDER_ID,
  PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
} from "@cloudroom/client-core";
import type { EnvironmentMachineSelection, JsonValue } from "@cloudroom/domain";
import type {
  CreateThreadEnvironmentArgs,
  ProviderEnvironmentArgs,
  WorkspaceArgs,
} from "@cloudroom/server-contract";
import {
  encodeProviderValue,
  encodeReuseValue,
} from "@/components/pickers/environment-picker-value";

interface NewThreadEnvironmentSeed {
  selectionValue: string;
  providerMachine: EnvironmentMachineSelection | null;
  providerHostId: string | null;
  providerInputs: JsonValue | null;
}

function buildProviderSeed(
  args: ProviderEnvironmentArgs,
): NewThreadEnvironmentSeed {
  const machine = args.machine ?? null;
  return {
    selectionValue: encodeProviderValue(args.environmentProviderId),
    providerMachine: machine,
    providerHostId: machine?.type === "existing" ? machine.hostId : null,
    providerInputs: args.inputs,
  };
}

function expandWorkspaceToProvider(
  hostId: string,
  workspace: WorkspaceArgs,
): ProviderEnvironmentArgs {
  const existingMachine: EnvironmentMachineSelection = {
    type: "existing",
    hostId,
  };

  if (workspace.type === "personal") {
    return {
      type: "provider",
      environmentProviderId: PERSONAL_WORKSPACE_ENVIRONMENT_PROVIDER_ID,
      machine: existingMachine,
      inputs: null,
    };
  }

  if (workspace.type === "managed-worktree") {
    return {
      type: "provider",
      environmentProviderId: GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID,
      machine: existingMachine,
      inputs: { branch: workspace.baseBranch },
    };
  }

  const checkoutInputs: Record<string, JsonValue> = {};
  if (workspace.path !== null) checkoutInputs.path = workspace.path;
  if (workspace.branch !== undefined) checkoutInputs.branch = workspace.branch;

  return {
    type: "provider",
    environmentProviderId: PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
    machine: existingMachine,
    inputs: checkoutInputs,
  };
}

export function newThreadEnvironmentArgsToSeed(
  environment: CreateThreadEnvironmentArgs,
): NewThreadEnvironmentSeed | null {
  switch (environment.type) {
    case "project-default":
      return null;
    case "provider":
      return buildProviderSeed(environment);
    case "reuse":
      return {
        selectionValue: encodeReuseValue(environment.environmentId),
        providerMachine: null,
        providerHostId: null,
        providerInputs: null,
      };
    default: {
      if (environment.hostId === undefined) return null;
      return buildProviderSeed(
        expandWorkspaceToProvider(environment.hostId, environment.workspace),
      );
    }
  }
}
