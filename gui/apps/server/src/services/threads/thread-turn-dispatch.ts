import type {
  PromptInput,
  ResolvedThreadExecutionOptions,
  SystemMessageKind,
  SystemMessageSubject,
  Thread,
  ThreadTurnInitiator,
} from "@cloudroom/domain";
import { getThread, type DbTransaction, type EnvironmentRow } from "@cloudroom/db";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../../types.js";
import { assertWorktreeCheckout } from "../environments/environment-engine.js";
import {
  goneThreadEnvironmentDetails,
  throwEnvironmentNotReady,
  throwThreadEnvironmentUnavailable,
} from "../lib/lifecycle-api-errors.js";
import {
  requestThreadTargetReprovision,
  scheduleThreadProvisioningAdvance,
} from "./thread-provisioning.js";
import { applyLoggedThreadLifecycleEventInTransaction } from "./lifecycle-outcome.js";
import { buildThreadStatusChangeMetadata } from "./thread-runtime-display.js";

export interface ReadyThreadEnvironment extends EnvironmentRow {
  path: string;
  status: "ready";
}

interface DispatchTurnDuringReprovisionArgs {
  beforeRequestAppendInTransaction?: (args: { tx: DbTransaction }) => void;
  deps: LoggedPendingInteractionWorkSessionDeps;
  environment: EnvironmentRow;
  execution: ResolvedThreadExecutionOptions;
  initiator: ThreadTurnInitiator;
  guest?: boolean;
  input: PromptInput[];
  inputGroups?: PromptInput[][];
  senderThreadId: string | null;
  systemMessageKind?: SystemMessageKind;
  systemMessageSubject?: SystemMessageSubject | null;
  thread: Thread;
}

/** The gate before every turn start: a send, a queue drain, a compaction, an edit's re-send, a parent's notice. */
export function requireReadyThreadEnvironment(
  deps: Pick<AppDeps, "config">,
  environment: EnvironmentRow,
): ReadyThreadEnvironment {
  if (environment.status !== "ready" || !environment.path) {
    throwEnvironmentNotReady(environment);
  }
  assertWorktreeCheckout(deps, environment);

  return {
    ...environment,
    path: environment.path,
    status: "ready",
  };
}

export async function dispatchTurnDuringReprovision(
  args: DispatchTurnDuringReprovisionArgs,
): Promise<boolean> {
  if (args.environment.status === "ready" && args.environment.path) {
    return false;
  }

  const environmentProviderId = args.environment.environmentProviderId;
  const environmentProviderSelection =
    args.environment.environmentProviderSelection;
  if (
    environmentProviderId !== null &&
    environmentProviderSelection !== null &&
    args.environment.status !== "provisioning"
  ) {
    requestThreadTargetReprovision(args.deps, {
      beforeRequestAppendInTransaction: ({ tx }) => {
        args.beforeRequestAppendInTransaction?.({ tx });
        const prepared = applyLoggedThreadLifecycleEventInTransaction(
          { db: tx, logger: args.deps.logger },
          { event: { type: "run.preparing" }, threadId: args.thread.id },
        );
        if (!prepared.applied) {
          throwEnvironmentNotReady(args.environment);
        }
      },
      environment: args.environment,
      execution: args.execution,
      initiator: args.initiator,
      guest: args.guest,
      input: args.input,
      inputGroups: args.inputGroups,
      senderThreadId: args.senderThreadId,
      systemMessageKind: args.systemMessageKind,
      systemMessageSubject: args.systemMessageSubject,
      provider: {
        environmentProviderId,
        selection: environmentProviderSelection,
      },
      thread: args.thread,
    });
    const startingThread = getThread(args.deps.db, args.thread.id);
    if (startingThread !== null) {
      args.deps.hub.notifyThread(
        args.thread.id,
        ["status-changed"],
        buildThreadStatusChangeMetadata(args.deps, startingThread),
      );
    }
    scheduleThreadProvisioningAdvance(args.deps, args.thread.id);
    return true;
  }

  const goneDetails = goneThreadEnvironmentDetails(args.environment);
  if (goneDetails) {
    throwThreadEnvironmentUnavailable(goneDetails);
  }

  throwEnvironmentNotReady(args.environment);
}
