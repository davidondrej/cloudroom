import { getStampedPlanTurnId, type DbQueryConnection } from "@cloudroom/db";
import {
  THREAD_PLAN_EXIT_OPERATION,
  promptInputHasCommandMention,
  type PromptInput,
  type PromptMode,
  type ProviderComposerCommand,
} from "@cloudroom/domain";
import type { ProviderRegistryService } from "./provider-registry.js";

export function resolveProviderPlanCommand(
  registry: ProviderRegistryService,
  providerId: string,
): ProviderComposerCommand | null {
  const action = registry
    .get(providerId)
    ?.info.composerActions.find((entry) => entry.kind === "plan");
  return action?.kind === "plan" ? action.command : null;
}

/** Codex stays in Plan mode after its /plan turn, until Exit plan mode (#3077). */
export function planModeStaysOn(providerId: string): boolean {
  return providerId === "codex";
}

/** A Codex /plan: a turn of its own in Codex's Plan mode (#3077). */
export function isCodexPlanInput(
  providerId: string,
  input: readonly PromptInput[],
): boolean {
  return (
    planModeStaysOn(providerId) &&
    promptInputHasCommandMention(input, { trigger: "/", name: "plan" })
  );
}

/** The turn a Codex thread is still in Plan mode for, idle or not, or null. */
export function getStickyPlanTurnId(
  db: DbQueryConnection,
  thread: { id: string; providerId: string },
): string | null {
  return planModeStaysOn(thread.providerId)
    ? getStampedPlanTurnId(db, {
        threadId: thread.id,
        exitOperation: THREAD_PLAN_EXIT_OPERATION,
      })
    : null;
}

/** What a Codex turn request records as sent in Plan mode, for the turns after it. */
export function planStamp(
  providerId: string,
  promptMode: PromptMode | undefined,
): { promptMode?: PromptMode } {
  return planModeStaysOn(providerId) && promptMode !== undefined
    ? { promptMode }
    : {};
}

/** The stamp for a request whose command is built later (spawn, reprovision). */
export function planStampForInput(
  db: DbQueryConnection,
  thread: { id: string; providerId: string },
  input: readonly PromptInput[],
): { promptMode?: PromptMode } {
  return isCodexPlanInput(thread.providerId, input) ||
    getStickyPlanTurnId(db, thread) !== null
    ? { promptMode: "plan" }
    : {};
}
