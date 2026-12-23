import {
  settleEnvironmentProvisionCancelCommandResult as settleProvisionCancelImpl,
  settleEnvironmentProvisionCommandResult as settleProvisionImpl,
} from "./engine-settlement.js";

export {
  markProviderEnvironmentAttached,
  providerEnvironmentHasPendingWork,
} from "./engine-create.js";
export {
  advanceEnvironmentProvisioning,
  cancelProviderEnvironmentCreation,
  resumeEnvironmentProvisioningForHost,
  sweepProviderEnvironment,
  sweepProviderLifecycles,
} from "./engine-provisioning.js";
export {
  parkQuietWorktree,
  requestEnvironmentRemoval,
} from "./engine-removal.js";
export { interruptEnvironmentProvisioningForHost } from "./engine-settlement.js";
export {
  staleWorkspaceMessage,
  trackEnvironmentAttach,
  type ProviderOperationContext,
} from "./engine-state.js";
export {
  assertWorktreeCheckout,
  lostWorktreeCheckout,
  parkEmptiedWorktree,
  refreshProviderRetirement,
  restoreParkedWorktree,
  startTeleportedWorktreeWait,
  WORKTREE_CHECKOUT_MISSING,
  worktreeRebuiltNote,
  worktreeRebuiltNoteSent,
} from "./engine-worktree.js";

// Hoisted wrappers avoid an undefined capture in command-results.ts's
// handler table during the engine-provisioning -> live-command ->
// command-results -> environment-engine module cycle.
export function settleEnvironmentProvisionCommandResult(
  args: Parameters<typeof settleProvisionImpl>[0],
): ReturnType<typeof settleProvisionImpl> {
  return settleProvisionImpl(args);
}

export function settleEnvironmentProvisionCancelCommandResult(
  args: Parameters<typeof settleProvisionCancelImpl>[0],
): ReturnType<typeof settleProvisionCancelImpl> {
  return settleProvisionCancelImpl(args);
}
