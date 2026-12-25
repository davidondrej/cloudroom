import { reorderSidebarSectionOrder } from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import {
  MeasuringStrategy,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useSetAtom } from "jotai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { reorderCollisionDetection } from "@/components/ui/useReorderDnd";
import { useCommittedRef, useStableCallback } from "@/hooks/useLatestRef";
import {
  reuseSameItems,
  reuseSameListsByKey,
  useStableValue,
} from "@/hooks/useStableValue";
import { sidebarCollapsedThreadSectionsAtom } from "../sidebarCollapsedAtoms";
import { useNeighborReorderSortable } from "../useNeighborReorderSortable";
import { useSidebarReorderDnd } from "../useSidebarReorderDnd";
import {
  captureMountedThreadRowRects,
  createEmptyRowGeometry,
  isPointerInsideSidebar,
  readGeometryScrollDelta,
  resolveThreadRowNestCollisions,
  seedThreadRowRectsFromDroppables,
  type CapturedRowGeometry,
} from "./collisions";
import {
  deriveDropVisualProjection,
  resolveSectionThreadDropDecision,
} from "./decision";
import {
  collectSectionThreadDndLookup,
  hasDropDecisionLanded,
  resolveSectionThreadSectionOverId,
} from "./lookup";
import { useSectionThreadDropExecutor } from "./mutations";
import {
  SectionThreadProjectionGate,
  subscribeProjectionInputs,
} from "./projection-gate";
import {
  NEST_BAND_ARMED_FRACTION,
  NEST_BAND_FRACTION,
  NEST_HOVER_DELAY_MS,
  PINNED_THREAD_PARENT_KEY,
  SECTION_AUTO_EXPAND_MS,
  type ResolvedThreadRowInfo,
  type RetainedNestTarget,
  type SectionThreadDndState,
  type SectionThreadDropDecision,
  type SectionThreadNestTarget,
  type SectionThreadReorderTarget,
  type ThreadRowPointerInfo,
  type UseSectionThreadDndArgs,
} from "./types";

const DRAG_MEASURING_CONFIG = {
  droppable: { strategy: MeasuringStrategy.WhileDragging, frequency: 16 },
};

interface NestHoverToken {
  generation: number;
  threadId: string;
}

interface PendingDropRecord {
  generation: number;
  decision: SectionThreadDropDecision;
}

interface GestureSession {
  generation: number;
  draggingThread: boolean;
  activeId: string | null;
  armedNestThreadId: string | null;
  capturedGeometry: CapturedRowGeometry;
  geometryReady: boolean;
  latestRowCollision: RetainedNestTarget | null;
  retainedNestTarget: RetainedNestTarget | null;
  coarsePointer: boolean;
  pinnedInsert: SectionThreadReorderTarget | null;
  nestCandidate: NestHoverToken | null;
  nestTimer: ReturnType<typeof setTimeout> | null;
  dwellTimer: ReturnType<typeof setTimeout> | null;
  dwellTargetKey: string | null;
  stopInputListener: (() => void) | null;
}

function makeFreshSession(): GestureSession {
  return {
    generation: 0,
    draggingThread: false,
    activeId: null,
    armedNestThreadId: null,
    capturedGeometry: createEmptyRowGeometry(),
    geometryReady: false,
    latestRowCollision: null,
    retainedNestTarget: null,
    coarsePointer: false,
    pinnedInsert: null,
    nestCandidate: null,
    nestTimer: null,
    dwellTimer: null,
    dwellTargetKey: null,
    stopInputListener: null,
  };
}

function readThreadId(entry: ThreadListEntry): string {
  return entry.id;
}

function readEventIds(event: DragOverEvent | DragEndEvent): {
  activeId: string | null;
  overId: string | null;
} {
  return {
    activeId: typeof event.active.id === "string" ? event.active.id : null,
    overId: typeof event.over?.id === "string" ? event.over.id : null,
  };
}

function activatedByTouch(event: Event | null): boolean {
  return event !== null && "touches" in event;
}

export function useSectionThreadDndController(
  args: UseSectionThreadDndArgs,
): SectionThreadDndState | null {
  const {
    containerId,
    enabled,
    rootItems,
    topLevelSectionOrder,
    onTopLevelSectionOrderChange,
    onExpandThread,
    groups = false,
    projectMoves = false,
    pinnedReorderPending,
    pinnedThreads,
    pinnedRootNodes,
    onReorderPinnedThread,
  } = args;

  const lookup = useMemo(
    () =>
      collectSectionThreadDndLookup(
        rootItems,
        containerId,
        pinnedThreads,
        pinnedRootNodes,
        { groups },
      ),
    [containerId, groups, pinnedRootNodes, pinnedThreads, rootItems],
  );
  // Collision detection must change only when drag state does (the nest hover timer), not on every agent event, or every
  // sidebar row redraws. So it reads the tree through a ref and gets a section order that only changes by value.
  const lookupRef = useCommittedRef(lookup);
  const decisionFlags = useMemo(
    () => ({ groups, projectMoves }),
    [groups, projectMoves],
  );
  const stableOrder = useStableValue(topLevelSectionOrder, reuseSameItems);
  const sectionIdSet = useMemo(
    () => new Set<string>(stableOrder),
    [stableOrder],
  );

  const sessionRef = useRef<GestureSession>(makeFreshSession());
  const gateRef = useRef<SectionThreadProjectionGate>(
    new SectionThreadProjectionGate(),
  );

  const [activeThread, setActiveThread] = useState<ThreadListEntry | null>(
    null,
  );
  const [dragOverParentKey, setDragOverParentKey] = useState<string | null>(
    null,
  );
  const [nestTarget, setNestTarget] = useState<SectionThreadNestTarget | null>(
    null,
  );
  const [reorderTarget, setReorderTarget] =
    useState<SectionThreadReorderTarget | null>(null);
  const [pendingDrop, setPendingDrop] = useState<PendingDropRecord | null>(
    null,
  );
  const [readyNestToken, setReadyNestToken] = useState<NestHoverToken | null>(
    null,
  );

  const setCollapsedSections = useSetAtom(sidebarCollapsedThreadSectionsAtom);
  const commitDrop = useSectionThreadDropExecutor();

  const { handleDragEnd: handlePinnedReorder, itemIds: rawPinnedIds } =
    useNeighborReorderSortable({
      disabled: pinnedReorderPending || pinnedThreads.length < 2,
      getId: readThreadId,
      items: pinnedThreads,
      onReorder: onReorderPinnedThread,
    });
  const pinnedItemIds = useStableValue(rawPinnedIds, reuseSameItems);

  const clearNestTimer = useCallback(() => {
    const s = sessionRef.current;
    if (s.nestTimer !== null) {
      clearTimeout(s.nestTimer);
      s.nestTimer = null;
    }
    s.nestCandidate = null;
  }, []);

  const clearDwellTimer = useCallback(() => {
    const s = sessionRef.current;
    if (s.dwellTimer !== null) {
      clearTimeout(s.dwellTimer);
      s.dwellTimer = null;
    }
    s.dwellTargetKey = null;
  }, []);

  const detachInputListener = useCallback(() => {
    const s = sessionRef.current;
    s.stopInputListener?.();
    s.stopInputListener = null;
  }, []);

  const attachInputListener = useCallback(() => {
    detachInputListener();
    const gate = gateRef.current;
    gate.reset();
    sessionRef.current.stopInputListener = subscribeProjectionInputs(() => {
      gate.noteInput();
    });
  }, [detachInputListener]);

  // Generation-fenced reset so an earlier drop's settlement cannot wipe a newer drag (Goal 1).
  const resetIfOwner = useCallback(
    (ownerGeneration?: number) => {
      const s = sessionRef.current;
      if (ownerGeneration !== undefined && s.generation !== ownerGeneration) {
        return;
      }
      clearNestTimer();
      s.activeId = null;
      s.armedNestThreadId = null;
      s.capturedGeometry = createEmptyRowGeometry();
      s.geometryReady = false;
      s.latestRowCollision = null;
      s.retainedNestTarget = null;
      s.pinnedInsert = null;
      setActiveThread(null);
      setDragOverParentKey(null);
      setNestTarget(null);
      setReorderTarget(null);
      setPendingDrop(null);
      setReadyNestToken(null);
    },
    [clearNestTimer],
  );

  useEffect(
    () => () => {
      sessionRef.current.generation += 1;
      clearDwellTimer();
      clearNestTimer();
      detachInputListener();
    },
    [clearDwellTimer, clearNestTimer, detachInputListener],
  );

  const isPinnedRootThread = useCallback(
    (itemId: string) =>
      lookupRef.current.parentKeyByItemId.get(itemId) ===
        PINNED_THREAD_PARENT_KEY &&
      !lookupRef.current.nestParentIdByItemId.has(itemId),
    [lookupRef],
  );

  const holdNestCandidate = useCallback(
    (threadId: string | null): boolean => {
      const s = sessionRef.current;
      const current = s.nestCandidate;
      if (
        current !== null &&
        current.threadId === threadId &&
        current.generation === s.generation
      ) {
        return current === readyNestToken;
      }

      clearNestTimer();
      if (threadId === null) {
        return false;
      }

      const token: NestHoverToken = { generation: s.generation, threadId };
      s.nestCandidate = token;
      s.nestTimer = setTimeout(() => {
        if (sessionRef.current.generation !== token.generation) {
          return;
        }
        sessionRef.current.nestTimer = null;
        setReadyNestToken(token);
      }, NEST_HOVER_DELAY_MS);
      return false;
    },
    [clearNestTimer, readyNestToken],
  );

  const bandFractionFor = useCallback(
    (threadId: string): number | null => {
      const s = sessionRef.current;
      if (s.activeId === null || threadId === s.activeId) return null;
      if (lookupRef.current.itemKindById.get(threadId) !== "thread")
        return null;
      if (s.coarsePointer) return 1;
      return s.armedNestThreadId === threadId
        ? NEST_BAND_ARMED_FRACTION
        : NEST_BAND_FRACTION;
    },
    [lookupRef],
  );

  const onRowPointer = useCallback(
    ({ threadId, relativeY, nesting }: ThreadRowPointerInfo) => {
      // Do not offer an explicit insertion marker when pinned order is locked or auto-sorted.
      if (pinnedReorderPending) return;
      const s = sessionRef.current;
      const activeId = s.activeId;
      if (
        activeId === null ||
        nesting ||
        isPinnedRootThread(activeId) ||
        !isPinnedRootThread(threadId)
      ) {
        return;
      }
      s.pinnedInsert = {
        threadId,
        placement: relativeY < 0.5 ? "before" : "after",
      };
    },
    [isPinnedRootThread, pinnedReorderPending],
  );

  const onResolvedRow = useCallback(
    ({ threadId, rect, retaining }: ResolvedThreadRowInfo) => {
      if (!retaining) {
        sessionRef.current.latestRowCollision = { threadId, rect };
      }
    },
    [],
  );

  const collisionDetection = useCallback<CollisionDetection>(
    (collisionArgs) => {
      const s = sessionRef.current;
      if (!isPointerInsideSidebar(collisionArgs.pointerCoordinates)) {
        clearNestTimer();
        s.pinnedInsert = null;
        s.latestRowCollision = null;
        return [];
      }

      if (
        typeof collisionArgs.active.id === "string" &&
        sectionIdSet.has(collisionArgs.active.id)
      ) {
        s.latestRowCollision = null;
        return reorderCollisionDetection({
          ...collisionArgs,
          droppableContainers: collisionArgs.droppableContainers.filter(
            ({ id }) => (typeof id === "string" ? sectionIdSet.has(id) : false),
          ),
        });
      }

      s.pinnedInsert = null;
      s.latestRowCollision = null;
      const base = reorderCollisionDetection(collisionArgs);

      if (!s.geometryReady) {
        s.capturedGeometry = seedThreadRowRectsFromDroppables(
          collisionArgs.droppableRects,
        );
        s.geometryReady = true;
      }

      const resolved = resolveThreadRowNestCollisions({
        collisions: base,
        draggedLeft: collisionArgs.collisionRect.left,
        droppableRects: collisionArgs.droppableRects,
        fallbackRowRects: s.capturedGeometry.rects,
        fallbackScrollDelta: readGeometryScrollDelta(s.capturedGeometry),
        pointerCoordinates: collisionArgs.pointerCoordinates,
        getBandFraction: bandFractionFor,
        retainedRect: s.retainedNestTarget?.rect ?? null,
        retainedThreadId: s.retainedNestTarget?.threadId ?? null,
        onRowPointer,
        onResolvedRow,
        holdNestCandidate,
      });

      const preferred = resolved.filter(({ id }) =>
        typeof id === "string" ? !sectionIdSet.has(id) : true,
      );
      return preferred.length > 0 ? preferred : resolved;
    },
    [
      bandFractionFor,
      clearNestTimer,
      holdNestCandidate,
      onResolvedRow,
      onRowPointer,
      sectionIdSet,
    ],
  );

  const onDragStart = useCallback(
    (event: DragStartEvent) => {
      const s = sessionRef.current;
      s.generation += 1;
      clearDwellTimer();
      clearNestTimer();

      const activeId =
        typeof event.active.id === "string" ? event.active.id : null;
      const thread = activeId
        ? (lookup.threadByItemId.get(activeId) ?? null)
        : null;

      s.draggingThread = thread !== null;
      s.activeId = thread ? activeId : null;
      s.armedNestThreadId = null;
      s.latestRowCollision = null;
      s.retainedNestTarget = null;
      s.pinnedInsert = null;
      s.coarsePointer = activatedByTouch(event.activatorEvent ?? null);

      if (thread && activeId) {
        // Goal 2: measure mounted rows once upon drag activation (never on clicks).
        const captured = captureMountedThreadRowRects(
          event.activatorEvent ?? null,
          activeId,
        );
        s.capturedGeometry = captured;
        s.geometryReady = captured.rects.size > 0;
        attachInputListener();
      } else {
        s.capturedGeometry = createEmptyRowGeometry();
        s.geometryReady = false;
        detachInputListener();
      }

      setPendingDrop(null);
      setActiveThread(thread);
      setDragOverParentKey(null);
      setNestTarget(null);
      setReorderTarget(null);
      setReadyNestToken(null);
    },
    [
      attachInputListener,
      clearDwellTimer,
      clearNestTimer,
      detachInputListener,
      lookup,
    ],
  );

  const projectedNestParentId =
    nestTarget?.state === "valid" ? nestTarget.threadId : null;

  const armAutoExpand = useCallback(
    (
      generation: number,
      targetKey: string | null,
      nextNest: SectionThreadNestTarget | null,
      nextParentKey: string | null,
    ) => {
      let expandAction: (() => void) | null = null;
      if (nextNest?.state === "valid") {
        const parentId = nextNest.threadId;
        expandAction = onExpandThread ? () => onExpandThread(parentId) : null;
      } else if (
        nextParentKey !== null &&
        nextParentKey !== containerId &&
        nextParentKey !== PINNED_THREAD_PARENT_KEY
      ) {
        expandAction = () =>
          setCollapsedSections((prev) =>
            prev.includes(nextParentKey)
              ? prev.filter((item) => item !== nextParentKey)
              : prev,
          );
      }

      if (!expandAction) return;
      sessionRef.current.dwellTimer = setTimeout(() => {
        const live = sessionRef.current;
        live.dwellTimer = null;
        if (
          live.generation === generation &&
          live.draggingThread &&
          live.dwellTargetKey === targetKey
        ) {
          expandAction();
        }
      }, SECTION_AUTO_EXPAND_MS);
    },
    [containerId, onExpandThread, setCollapsedSections],
  );

  const onDragOver = useCallback(
    (event: DragOverEvent) => {
      const s = sessionRef.current;
      if (!enabled || !s.draggingThread) return;
      const { activeId, overId } = readEventIds(event);
      if (activeId === null) return;

      const decision = resolveSectionThreadDropDecision(
        lookup,
        activeId,
        overId,
        dragOverParentKey,
        projectedNestParentId,
        decisionFlags,
      );
      const projection = deriveDropVisualProjection({
        lookup,
        activeId,
        decision,
        pinnedReorderPending,
      });

      if (projection.nestTarget?.state !== "valid") {
        s.retainedNestTarget = null;
      } else if (
        s.retainedNestTarget?.threadId !== projection.nestTarget.threadId
      ) {
        const latest = s.latestRowCollision;
        s.retainedNestTarget =
          latest?.threadId === projection.nestTarget.threadId ? latest : null;
      }

      if (projection.targetKey === s.dwellTargetKey) return;
      if (!gateRef.current.allow(s.dwellTargetKey, projection.targetKey)) {
        return;
      }

      clearDwellTimer();
      s.dwellTargetKey = projection.targetKey;
      s.armedNestThreadId = projection.nestTarget?.threadId ?? null;
      setDragOverParentKey(projection.targetParentKey);
      setNestTarget(projection.nestTarget);
      if (isPinnedRootThread(activeId)) {
        setReorderTarget(projection.reorderTarget);
      }
      armAutoExpand(
        s.generation,
        projection.targetKey,
        projection.nestTarget,
        projection.targetParentKey,
      );
    },
    [
      armAutoExpand,
      clearDwellTimer,
      decisionFlags,
      dragOverParentKey,
      enabled,
      isPinnedRootThread,
      lookup,
      pinnedReorderPending,
      projectedNestParentId,
    ],
  );

  const onDragMove = useCallback(
    (event: DragMoveEvent) => {
      const s = sessionRef.current;
      if (!enabled || !s.draggingThread) return;
      const activeId =
        typeof event.active.id === "string" ? event.active.id : null;
      if (activeId === null || isPinnedRootThread(activeId)) return;

      const candidate = s.pinnedInsert;
      setReorderTarget((prev) =>
        prev?.threadId === candidate?.threadId &&
        prev?.placement === candidate?.placement
          ? prev
          : candidate,
      );
    },
    [enabled, isPinnedRootThread],
  );

  const onDragEnd = useCallback(
    (event: DragEndEvent) => {
      const s = sessionRef.current;
      const dragGeneration = s.generation;
      s.draggingThread = false;
      clearDwellTimer();
      clearNestTimer();
      detachInputListener();

      if (!enabled) {
        resetIfOwner(dragGeneration);
        return;
      }

      const { activeId, overId } = readEventIds(event);
      if (activeId === null) {
        resetIfOwner(dragGeneration);
        return;
      }

      if (overId !== null && sectionIdSet.has(activeId)) {
        const resolvedOver = sectionIdSet.has(overId)
          ? overId
          : resolveSectionThreadSectionOverId(lookup, overId);
        const reordered = reorderSidebarSectionOrder({
          activeId,
          overId: resolvedOver,
          order: stableOrder,
        });
        if (reordered) {
          onTopLevelSectionOrderChange(reordered);
        }
        resetIfOwner(dragGeneration);
        return;
      }

      const decision = resolveSectionThreadDropDecision(
        lookup,
        activeId,
        overId,
        dragOverParentKey,
        projectedNestParentId,
        decisionFlags,
      );
      if (!decision) {
        resetIfOwner(dragGeneration);
        return;
      }

      let settledSynchronously = false;
      const settleOwner = () => {
        settledSynchronously = true;
        resetIfOwner(dragGeneration);
      };

      const mode = commitDrop({
        decision,
        event,
        lookup,
        reorderTarget,
        handlePinnedDragEnd: handlePinnedReorder,
        onSettled: settleOwner,
      });

      if (mode === "immediate") {
        resetIfOwner(dragGeneration);
        return;
      }
      if (!settledSynchronously) {
        setPendingDrop({ generation: dragGeneration, decision });
      }
    },
    [
      clearDwellTimer,
      clearNestTimer,
      commitDrop,
      decisionFlags,
      detachInputListener,
      dragOverParentKey,
      enabled,
      handlePinnedReorder,
      lookup,
      onTopLevelSectionOrderChange,
      projectedNestParentId,
      reorderTarget,
      resetIfOwner,
      sectionIdSet,
      stableOrder,
    ],
  );

  const onDragCancel = useCallback(() => {
    const s = sessionRef.current;
    s.generation += 1;
    s.draggingThread = false;
    clearDwellTimer();
    detachInputListener();
    resetIfOwner();
  }, [clearDwellTimer, detachInputListener, resetIfOwner]);

  // Agent events rebuild the lookup and the mutation objects on every render. Stable handlers keep `dndContextProps`,
  // and so every row's `sectionDnd` prop, unchanged until drag state really changes.
  const { consumeClickSuppression, dndContextProps, onClickCapture } =
    useSidebarReorderDnd({
      axis: "free",
      collisionDetection,
      measuring: DRAG_MEASURING_CONFIG,
      onDragStart: useStableCallback(onDragStart),
      onDragOver: useStableCallback(onDragOver),
      onDragMove: useStableCallback(onDragMove),
      onDragEnd: useStableCallback(onDragEnd),
      onDragCancel: useStableCallback(onDragCancel),
    });

  const itemIdsByParentKey = useStableValue<
    ReadonlyMap<string, readonly string[]>
  >(lookup.itemIdsByParentKey, reuseSameListsByKey);

  const dropLanded =
    pendingDrop !== null && hasDropDecisionLanded(lookup, pendingDrop.decision);

  const state = useMemo<SectionThreadDndState>(
    () => ({
      activeThread: dropLanded ? null : activeThread,
      consumeClickSuppression,
      dndContextProps,
      itemIdsByParentKey,
      onClickCapture,
      dragOverParentKey: dropLanded ? null : dragOverParentKey,
      dropPreview: null,
      nestTarget: dropLanded ? null : nestTarget,
      reorderTarget: dropLanded ? null : reorderTarget,
      pinnedItemIds,
      pinnedReorderPending,
    }),
    [
      activeThread,
      consumeClickSuppression,
      dndContextProps,
      dragOverParentKey,
      dropLanded,
      itemIdsByParentKey,
      nestTarget,
      onClickCapture,
      pinnedItemIds,
      pinnedReorderPending,
      reorderTarget,
    ],
  );

  return enabled ? state : null;
}
