import { buildSidebarEntitySectionId } from "@cloudroom/client-core";
import type { ReorderPinnedThreadRequest } from "@cloudroom/server-contract";
import {
  parseSidebarThreadRowDroppableId,
  type SidebarReorderPlacement,
} from "../sidebarThreadRowDroppable";
import { getRootProjectId, isThreadWithinSubtree } from "./lookup";
import {
  PINNED_THREAD_PARENT_KEY,
  type ResolveSectionThreadDropDecisionOptions,
  type SectionThreadDndLookup,
  type SectionThreadDropDecision,
  type SectionThreadNestTarget,
  type SectionThreadReorderTarget,
} from "./types";

export function buildPinInsertRequest(
  lookup: SectionThreadDndLookup,
  activeId: string,
  target: SectionThreadReorderTarget | null,
): ReorderPinnedThreadRequest | undefined {
  if (!target || target.threadId === activeId) return;
  const pinnedIds = lookup.itemIdsByParentKey.get(PINNED_THREAD_PARENT_KEY);
  if (!pinnedIds) return;
  const slot = pinnedIds.indexOf(target.threadId);
  if (slot === -1) return;
  const index = target.placement === "before" ? slot : slot + 1;
  return {
    previousThreadId: pinnedIds[index - 1] ?? null,
    nextThreadId: pinnedIds[index] ?? null,
  };
}

export function resolvePinnedReorderPlacement(
  lookup: SectionThreadDndLookup,
  activeId: string,
  overId: string,
): SidebarReorderPlacement | null {
  const pinnedIds = lookup.itemIdsByParentKey.get(PINNED_THREAD_PARENT_KEY);
  if (!pinnedIds) return null;
  const fromIdx = pinnedIds.indexOf(activeId);
  const toIdx = pinnedIds.indexOf(overId);
  if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) {
    return null;
  }
  return fromIdx < toIdx ? "after" : "before";
}

function resolveContainerParentKey(
  lookup: SectionThreadDndLookup,
  overId: string | null,
): string | null {
  if (overId === null) return null;
  if (overId === PINNED_THREAD_PARENT_KEY) {
    return PINNED_THREAD_PARENT_KEY;
  }

  const sectionParentKey = lookup.sectionParentKeyBySectionId.get(overId);
  if (sectionParentKey) {
    return sectionParentKey;
  }

  const itemKind = lookup.itemKindById.get(overId);
  if (itemKind === "section") {
    return overId;
  }
  if (!itemKind && lookup.sectionIdByParentKey.has(overId)) {
    return overId;
  }
  if (itemKind) {
    return lookup.parentKeyByItemId.get(overId) ?? null;
  }
  return null;
}

function buildProjectMove(
  lookup: SectionThreadDndLookup,
  activeId: string,
  toParentKey: string,
): SectionThreadDropDecision | null {
  const destinationProjectId = lookup.sectionIdByParentKey.get(toParentKey);
  const activeThread = lookup.threadByItemId.get(activeId);
  if (
    !destinationProjectId ||
    !activeThread ||
    activeThread.parentThreadId !== null
  ) {
    return null;
  }
  return {
    kind: "move-project",
    activeId,
    projectId: destinationProjectId,
    projectName:
      lookup.sectionNameByParentKey.get(toParentKey) ?? destinationProjectId,
    toParentKey,
    unpin: lookup.parentKeyByItemId.get(activeId) === PINNED_THREAD_PARENT_KEY,
  };
}

function evaluateNestDrop(
  lookup: SectionThreadDndLookup,
  activeId: string,
  parentThreadId: string,
  options: ResolveSectionThreadDropDecisionOptions,
): SectionThreadDropDecision | null {
  const parentThread = lookup.threadByItemId.get(parentThreadId);
  const sourceParentKey = lookup.parentKeyByItemId.get(activeId);
  const targetParentKey = lookup.parentKeyByItemId.get(parentThreadId);
  if (!parentThread || !sourceParentKey || !targetParentKey) {
    return null;
  }

  const targetRootProject = getRootProjectId(lookup, parentThreadId);
  if (
    options.projectMoves &&
    targetRootProject !== getRootProjectId(lookup, activeId)
  ) {
    const projectSectionKey = buildSidebarEntitySectionId(
      "project",
      targetRootProject ?? "",
    );
    return (
      buildProjectMove(lookup, activeId, projectSectionKey) ?? {
        kind: "rejected",
        activeId,
        overThreadId: parentThreadId,
        reason: "other-project",
      }
    );
  }

  if (isThreadWithinSubtree(lookup, activeId, parentThreadId)) {
    return {
      kind: "rejected",
      activeId,
      overThreadId: parentThreadId,
      reason: "own-subtree",
    };
  }
  if (lookup.nestParentIdByItemId.get(activeId) === parentThreadId) {
    return {
      kind: "rejected",
      activeId,
      overThreadId: parentThreadId,
      reason: "already-child",
    };
  }

  const unpin = sourceParentKey === PINNED_THREAD_PARENT_KEY;
  if (options.groups) {
    return { kind: "nest", activeId, parentThreadId, unpin };
  }

  const adoptedSectionId =
    targetParentKey === PINNED_THREAD_PARENT_KEY
      ? (parentThread.sectionId ?? null)
      : (lookup.sectionIdByParentKey.get(targetParentKey) ?? null);
  return {
    kind: "nest",
    activeId,
    parentThreadId,
    sectionId: adoptedSectionId,
    unpin,
  };
}

export function resolveSectionThreadDropDecision(
  lookup: SectionThreadDndLookup,
  activeId: string,
  overId: string | null,
  projectedParentKey: string | null = null,
  projectedNestParentId: string | null = null,
  options: ResolveSectionThreadDropDecisionOptions = {},
): SectionThreadDropDecision | null {
  const activeThread = lookup.threadByItemId.get(activeId);
  const sourceParentKey = lookup.parentKeyByItemId.get(activeId);
  if (!activeThread || !sourceParentKey) {
    return null;
  }

  const hoveredRowThreadId =
    overId !== null ? parseSidebarThreadRowDroppableId(overId) : null;
  if (hoveredRowThreadId !== null && hoveredRowThreadId !== activeId) {
    return evaluateNestDrop(lookup, activeId, hoveredRowThreadId, options);
  }

  const selfCollision = overId === activeId || hoveredRowThreadId === activeId;
  if (selfCollision && projectedNestParentId !== null) {
    return evaluateNestDrop(lookup, activeId, projectedNestParentId, options);
  }

  const resolvedParent = selfCollision
    ? projectedParentKey
    : resolveContainerParentKey(lookup, overId);
  if (!resolvedParent) {
    return null;
  }

  const startsPinned = sourceParentKey === PINNED_THREAD_PARENT_KEY;
  const targetsPinned = resolvedParent === PINNED_THREAD_PARENT_KEY;
  const parentId = lookup.nestParentIdByItemId.get(activeId);

  if (targetsPinned) {
    if (parentId || !startsPinned) {
      return { kind: "pin", activeId, detachFromParentId: parentId };
    }
    if (
      overId !== null &&
      overId !== activeId &&
      lookup.parentKeyByItemId.get(overId) === PINNED_THREAD_PARENT_KEY
    ) {
      return { kind: "reorder-pinned", activeId, overId };
    }
    return null;
  }

  if (!lookup.sectionIdByParentKey.has(resolvedParent)) {
    return null;
  }

  if (options.groups) {
    const destProjectId = lookup.sectionIdByParentKey.get(resolvedParent);
    if (
      options.projectMoves &&
      destProjectId &&
      destProjectId !== getRootProjectId(lookup, activeId)
    ) {
      return buildProjectMove(lookup, activeId, resolvedParent);
    }
    if (parentId) {
      return { kind: "detach", activeId, toParentKey: resolvedParent };
    }
    if (startsPinned) {
      return {
        kind: "unpin",
        activeId,
        sectionId: null,
        move: false,
        toParentKey: resolvedParent,
      };
    }
    return null;
  }

  const destSectionId = lookup.sectionIdByParentKey.get(resolvedParent) ?? null;
  if (parentId) {
    return {
      kind: "detach",
      activeId,
      sectionId: destSectionId,
      toParentKey: resolvedParent,
    };
  }
  if (startsPinned) {
    return {
      kind: "unpin",
      activeId,
      sectionId: destSectionId,
      move: activeThread.sectionId !== destSectionId,
      toParentKey: resolvedParent,
    };
  }
  if (sourceParentKey === resolvedParent) {
    return null;
  }
  return {
    kind: "move",
    activeId,
    sectionId: destSectionId,
    toParentKey: resolvedParent,
  };
}

export interface DropVisualProjection {
  nestTarget: SectionThreadNestTarget | null;
  targetParentKey: string | null;
  reorderTarget: SectionThreadReorderTarget | null;
  targetKey: string | null;
}

export function deriveDropVisualProjection(args: {
  lookup: SectionThreadDndLookup;
  activeId: string;
  decision: SectionThreadDropDecision | null;
  pinnedReorderPending: boolean;
}): DropVisualProjection {
  const { lookup, activeId, decision, pinnedReorderPending } = args;

  let nestTarget: SectionThreadNestTarget | null = null;
  if (decision?.kind === "nest") {
    nestTarget = { threadId: decision.parentThreadId, state: "valid" };
  } else if (decision?.kind === "rejected") {
    nestTarget = {
      threadId: decision.overThreadId,
      state: decision.reason === "already-child" ? "unchanged" : "blocked",
    };
  }

  let targetParentKey: string | null = null;
  if (decision) {
    if (decision.kind === "pin") {
      targetParentKey = PINNED_THREAD_PARENT_KEY;
    } else if (
      decision.kind === "move" ||
      decision.kind === "detach" ||
      decision.kind === "unpin" ||
      decision.kind === "move-project"
    ) {
      targetParentKey = decision.toParentKey;
    }
  }

  let reorderTarget: SectionThreadReorderTarget | null = null;
  if (!pinnedReorderPending && decision?.kind === "reorder-pinned") {
    const placement = resolvePinnedReorderPlacement(
      lookup,
      activeId,
      decision.overId,
    );
    if (placement) {
      reorderTarget = { threadId: decision.overId, placement };
    }
  }

  let targetKey: string | null = targetParentKey;
  if (nestTarget) {
    targetKey = `row:${nestTarget.threadId}:${nestTarget.state}`;
  } else if (reorderTarget) {
    targetKey = `reorder:${reorderTarget.threadId}:${reorderTarget.placement}`;
  }

  return { nestTarget, targetParentKey, reorderTarget, targetKey };
}
