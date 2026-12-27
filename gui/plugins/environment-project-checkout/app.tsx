import { COMPUTER } from "@cloudroom/domain/computer-name";
import {
  definePluginApp,
  experimental_useBranches,
  experimental_useCheckoutState,
  type CheckoutState,
  type JsonValue,
  type PluginEnvironmentProviderInputsProps,
} from "@cloudroom/plugin-sdk/app";
import { StartBranchPicker } from "@cloudroom/shared-ui/branch-picker-primitives";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import type { CheckoutBranchSelection } from "./contract.js";
import { PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID } from "./provider-id.js";
import {
  evaluateSwitchPolicy,
  type CheckoutOperationName,
  type SwitchPolicyDecision,
} from "./switch-policy.js";

interface CheckoutInputsValue {
  path: string | null;
  branch: CheckoutBranchSelection | null;
}

interface CheckoutBlocker {
  label: string;
  reason: string;
}

const ORIGIN_PREFIX = "origin/";
const OPERATION_LABELS: Record<CheckoutOperationName, string> = {
  merge: "Merge",
  rebase: "Rebase",
  "cherry-pick": "Cherry-pick",
  revert: "Revert",
  unknown: "Operation",
};

const isRecord = (
  v: JsonValue | null | undefined,
): v is Record<string, JsonValue> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function readCheckoutInputs(
  value: JsonValue | null,
): CheckoutInputsValue {
  if (!isRecord(value)) return { path: null, branch: null };
  const raw = value.branch;
  let branch: CheckoutBranchSelection | null = null;
  if (isRecord(raw)) {
    if (raw.kind === "existing" && typeof raw.name === "string") {
      branch = { kind: "existing", name: raw.name };
    } else if (raw.kind === "new" && typeof raw.baseBranch === "string") {
      branch = { kind: "new", baseBranch: raw.baseBranch };
    }
  }
  return { path: typeof value.path === "string" ? value.path : null, branch };
}

export function buildCheckoutInputs(inputs: CheckoutInputsValue): JsonValue {
  const out: Record<string, JsonValue> = {};
  if (inputs.path !== null) out.path = inputs.path;
  if (inputs.branch !== null) out.branch = inputs.branch;
  return out;
}

function formatUiDecision(
  decision: SwitchPolicyDecision,
): CheckoutBlocker | null {
  switch (decision.kind) {
    case "checking":
      return { label: "Checking", reason: "Checking checkout state" };
    case "not-git":
      return { label: "Unknown", reason: "Checkout state is unavailable" };
    case "conflicts":
      return {
        label: "Conflicts",
        reason: "Checkout blocked by unresolved conflicts",
      };
    case "in-progress-operation": {
      const label = OPERATION_LABELS[decision.operation];
      return {
        label,
        reason: `Checkout blocked by an in-progress ${label.toLowerCase()}`,
      };
    }
    case "detached":
      return {
        label: "Detached",
        reason: "Checkout blocked while HEAD is detached",
      };
    case "unborn":
      return {
        label: "Empty repo",
        reason: "Checkout blocked before the first commit",
      };
    case "dirty":
      return {
        label: "Dirty",
        reason: "Checkout blocked by uncommitted changes",
      };
    default:
      return null;
  }
}

export function checkoutBlocker(state: CheckoutState): CheckoutBlocker | null {
  const decision = evaluateSwitchPolicy({
    repoState:
      state.isGit === null ? "checking" : state.isGit ? "git" : "not-git",
    head: state.detached
      ? { kind: "detached" }
      : state.unborn
        ? { kind: "unborn", branchName: state.currentBranch }
        : { kind: "branch", branchName: state.currentBranch ?? "" },
    operation: state.operation,
    dirty: state.dirty,
    targetBranchName: null,
  });
  return formatUiDecision(decision);
}

function fallbackTriggerLabel(state: CheckoutState): string {
  if (state.currentBranch !== null) return `Current: ${state.currentBranch}`;
  if (state.detached) return "Current (detached)";
  if (state.unborn) return "Current (empty repo)";
  return state.isGit === null ? "Checking checkout" : "Unknown checkout";
}

function CheckoutInputsControl({
  projectId,
  target,
  value,
  onChange,
}: PluginEnvironmentProviderInputsProps) {
  const hostId = target.kind === "existing-host" ? target.hostId : null;
  const inputs = useMemo(() => readCheckoutInputs(value), [value]);
  const serialized = useMemo(() => buildCheckoutInputs(inputs), [inputs]);
  const checkout = experimental_useCheckoutState({ hostId, projectId });

  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const branches = experimental_useBranches({
    hostId,
    projectId,
    query: deferredQuery.trim().toLowerCase(),
  });

  const blockerReason =
    hostId === null ? null : (checkoutBlocker(checkout)?.reason ?? null);

  useEffect(() => {
    if (inputs.branch !== null && blockerReason !== null) {
      onChange({ status: "blocked", reason: blockerReason });
      return;
    }
    onChange({ status: "ready", value: serialized });
  }, [blockerReason, inputs.branch, onChange, serialized]);

  const current = hostId === null ? null : checkout.currentBranch;
  const picked =
    inputs.branch === null
      ? null
      : inputs.branch.kind === "existing"
        ? inputs.branch.name
        : inputs.branch.baseBranch;
  const selected = picked ?? current;
  const label =
    selected ??
    (hostId === null ? "Default branch" : fallbackTriggerLabel(checkout));

  const localBranches = hostId === null ? [] : branches.branches;
  const localSet = new Set(localBranches);
  const remoteBranches = branches.remoteBranches
    .filter((ref) => ref.startsWith(ORIGIN_PREFIX))
    .map((ref) => ref.slice(ORIGIN_PREFIX.length))
    .filter((name) => name !== "HEAD" && !localSet.has(name));

  const sections =
    hostId === null
      ? [
          {
            label: "On GitHub",
            icon: "Globe" as const,
            branches: remoteBranches,
          },
        ]
      : [
          {
            label: `On this ${COMPUTER}`,
            icon: "GitMerge" as const,
            branches: localBranches,
          },
          {
            label: "On GitHub",
            icon: "Globe" as const,
            branches: remoteBranches,
          },
        ];

  return (
    <StartBranchPicker
      label={label}
      title={blockerReason ?? label}
      sections={sections}
      selected={selected}
      badges={current === null ? undefined : { [current]: "current" }}
      blockedReason={blockerReason}
      availableWhenBlocked={current}
      isLoading={branches.isLoading}
      disabled={projectId === null}
      onSelect={(name) =>
        onChange({
          status: "ready",
          value: buildCheckoutInputs({
            path: inputs.path,
            branch: name === current ? null : { kind: "existing", name },
          }),
        })
      }
      onOpen={() => {
        void branches.refresh().catch(() => undefined);
      }}
      onQueryChange={setQuery}
    />
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_environmentProviderInputs({
    environmentProviderId: PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
    component: CheckoutInputsControl,
  });
});
