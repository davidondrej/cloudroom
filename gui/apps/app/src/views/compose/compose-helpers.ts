import { FORK_THREAD_CREATE_SEED_LOCATION_STATE_KEY, type ForkThreadCreateSeed } from "@cloudroom/client-core";
import type { EnvironmentStatus, PermissionMode, ReasoningLevel, ServiceTier, ThreadListEntry } from "@cloudroom/domain";
import type { SidebarBootstrapResponse, TerminalSession } from "@cloudroom/server-contract";
import type { RootComposeTerminalTarget } from "./compose-panel-tab";

const asObj = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

export function readSectionIdFromLocationState(state: unknown): string | null {
  const raw = asObj(state)?.sectionId;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed || null;
}

export type RootComposeSectionTarget = { kind: "clear" } | { kind: "set"; sectionId: string };

export function readRootComposeSectionTargetFromLocationState(state: unknown): RootComposeSectionTarget | null {
  const obj = asObj(state);
  if (!obj) return null;
  if ("sectionId" in obj) {
    const sectionId = readSectionIdFromLocationState(obj);
    return sectionId ? { kind: "set", sectionId } : { kind: "clear" };
  }
  return obj.focusPrompt === true ? { kind: "clear" } : null;
}

export const shouldStartComposingFromLocationState = (state: unknown): boolean => asObj(state)?.focusPrompt === true;
export const readReuseEnvironmentIdFromLocationState = (state: unknown): string | null => nonEmpty(asObj(state)?.reuseEnvironmentId);
export const readInitialPromptFromLocationState = (state: unknown): string | null => nonEmpty(asObj(state)?.initialPrompt);
export const shouldReplaceInitialPromptFromLocationState = (state: unknown): boolean => asObj(state)?.replaceInitialPrompt === true;

export function readExecutionTargetFromLocationState(state: unknown): "local" | "cloud" | null {
  const target = asObj(state)?.executionTarget;
  return target === "local" || target === "cloud" ? target : null;
}

export function readForkThreadCreateSeedFromLocationState(state: unknown): ForkThreadCreateSeed | null {
  const raw = asObj(asObj(state)?.[FORK_THREAD_CREATE_SEED_LOCATION_STATE_KEY]);
  if (!raw) return null;

  const envId = raw.environmentId === null ? null : nonEmpty(raw.environmentId);
  const model = nonEmpty(raw.model);
  const projectId = nonEmpty(raw.projectId);
  const providerId = nonEmpty(raw.providerId);
  const reasoningLevel = nonEmpty(raw.reasoningLevel);
  const sourceThreadId = nonEmpty(raw.sourceThreadId);
  const sourceThreadTitle = typeof raw.sourceThreadTitle === "string" ? raw.sourceThreadTitle.trim() : "";
  const permissionMode: PermissionMode | null =
    raw.permissionMode === "workspace-write"
      ? "accept-edits"
      : raw.permissionMode === "accept-edits" || raw.permissionMode === "auto" || raw.permissionMode === "full"
        ? raw.permissionMode
        : null;

  if ((raw.environmentId !== null && !envId) || !model || !projectId || !providerId || !reasoningLevel || !sourceThreadId || !sourceThreadTitle || !permissionMode) {
    return null;
  }
  if (raw.serviceTier !== undefined && typeof raw.serviceTier !== "string") return null;
  if (raw.sourceSeqEnd !== undefined && (typeof raw.sourceSeqEnd !== "number" || !Number.isInteger(raw.sourceSeqEnd) || raw.sourceSeqEnd < 0)) {
    return null;
  }

  return {
    environmentId: envId,
    model,
    permissionMode,
    projectId,
    providerId,
    reasoningLevel: reasoningLevel as ReasoningLevel,
    serviceTier: raw.serviceTier as ServiceTier | undefined,
    sourceSeqEnd: raw.sourceSeqEnd as number | undefined,
    sourceThreadId,
    sourceThreadTitle,
  };
}

export const hasSingleUseRootComposeTargetState = (state: unknown): boolean =>
  readRootComposeSectionTargetFromLocationState(state) !== null ||
  readReuseEnvironmentIdFromLocationState(state) !== null ||
  readForkThreadCreateSeedFromLocationState(state) !== null ||
  readExecutionTargetFromLocationState(state) !== null;

export const shouldNavigateAfterThreadCreate = ({
  isForkDraft,
  navigateToThreadAfterCreate,
}: {
  isForkDraft: boolean;
  navigateToThreadAfterCreate: boolean;
}): boolean => isForkDraft || navigateToThreadAfterCreate;

export function buildMobileRecentThreads({ sidebarNavigation }: { sidebarNavigation: SidebarBootstrapResponse | undefined }): ThreadListEntry[] {
  return sidebarNavigation
    ? [...sidebarNavigation.personalProject.threads, ...sidebarNavigation.projects.flatMap((p) => p.threads)]
    : [];
}

export function canCreateRootComposeTerminal({
  connectedHostIds,
  environmentHostId,
  terminalTarget,
  environmentStatus,
}: {
  connectedHostIds: ReadonlySet<string>;
  environmentHostId: string | null | undefined;
  terminalTarget: RootComposeTerminalTarget | null;
  environmentStatus: EnvironmentStatus | undefined;
}): boolean {
  if (!terminalTarget) return false;
  if (terminalTarget.kind === "environment") {
    return environmentStatus === "ready" && Boolean(environmentHostId) && connectedHostIds.has(environmentHostId!);
  }
  return connectedHostIds.has(terminalTarget.hostId);
}

export function buildRootComposeTerminalSessions({
  environmentTerminalSessions,
  globalTerminalSessions,
  terminalTarget,
}: {
  environmentTerminalSessions: readonly TerminalSession[] | undefined;
  globalTerminalSessions: readonly TerminalSession[] | undefined;
  terminalTarget: RootComposeTerminalTarget | null;
}): readonly TerminalSession[] | undefined {
  if (!terminalTarget) return undefined;
  if (terminalTarget.kind === "environment") return environmentTerminalSessions;
  return globalTerminalSessions?.filter(
    (s) =>
      s.threadId === null &&
      s.environmentId === null &&
      s.hostId === terminalTarget.hostId &&
      (terminalTarget.cwd === null || s.initialCwd === terminalTarget.cwd),
  );
}
