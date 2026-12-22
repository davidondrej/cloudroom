import type {
  NeighborReorderRequest,
  ProjectThreadItem,
  ProjectThreadNode,
} from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import type { ClientRect, Collision, UniqueIdentifier } from "@dnd-kit/core";
import type { MouseEventHandler } from "react";
import type { ConsumeDragClickSuppression } from "@/components/ui/use-drag-click-suppression";
import type { ReorderDndContextProps } from "@/components/ui/useReorderDnd";
import type { SidebarSectionId } from "../sidebarCollapsedAtoms";
import type { SidebarDropPreviewPlacement } from "../sidebarDropPreviewPlacement";
import type {
  SidebarNestTargetState,
  SidebarReorderPlacement,
} from "../sidebarThreadRowDroppable";

export const PINNED_THREAD_PARENT_KEY = "sidebar:pinned-threads";
export const NEST_BAND_FRACTION = 0.5;
export const NEST_BAND_ARMED_FRACTION = 0.8;
export const NEST_CANCEL_OFFSET_PX = 12;
export const NEST_HOVER_DELAY_MS = 350;
export const SECTION_AUTO_EXPAND_MS = 200;

export interface SectionThreadNestTarget {
  threadId: string;
  state: SidebarNestTargetState;
}

export interface SectionThreadReorderTarget {
  threadId: string;
  placement: SidebarReorderPlacement;
}

export interface SectionThreadDndState {
  activeThread: ThreadListEntry | null;
  consumeClickSuppression: ConsumeDragClickSuppression;
  dndContextProps: ReorderDndContextProps;
  itemIdsByParentKey: ReadonlyMap<string, readonly string[]>;
  onClickCapture: MouseEventHandler<HTMLElement>;
  dragOverParentKey: string | null;
  dropPreview: SidebarDropPreviewPlacement | null;
  nestTarget: SectionThreadNestTarget | null;
  reorderTarget: SectionThreadReorderTarget | null;
  pinnedItemIds: readonly string[];
  pinnedReorderPending: boolean;
}

export interface UseSectionThreadDndArgs {
  containerId: string;
  enabled: boolean;
  rootItems: readonly ProjectThreadItem[];
  topLevelSectionOrder: readonly SidebarSectionId[];
  onTopLevelSectionOrderChange: (order: SidebarSectionId[]) => void;
  onExpandThread?: (threadId: string) => void;
  groups?: boolean;
  projectMoves?: boolean;
  pinnedReorderPending: boolean;
  pinnedThreads: readonly ThreadListEntry[];
  pinnedRootNodes?: readonly ProjectThreadNode[];
  onReorderPinnedThread: (
    request: NeighborReorderRequest,
    callbacks: { onSettled: () => void },
  ) => void;
}

export interface SectionThreadDndLookup {
  sectionParentKeyBySectionId: Map<string, string>;
  sectionSectionIdByParentKey: Map<string, SidebarSectionId>;
  sectionIdByParentKey: Map<string, string | null>;
  sectionNameByParentKey: Map<string, string>;
  itemIdsByParentKey: Map<string, string[]>;
  itemKindById: Map<string, ProjectThreadItem["kind"]>;
  parentKeyByItemId: Map<string, string>;
  threadByItemId: Map<string, ThreadListEntry>;
  nodeByItemId: Map<string, ProjectThreadNode>;
  nestParentIdByItemId: Map<string, string>;
}

export type SectionThreadDropDecision =
  | {
      kind: "move";
      activeId: string;
      sectionId: string | null;
      toParentKey: string;
    }
  | {
      kind: "detach";
      activeId: string;
      sectionId?: string | null;
      toParentKey: string;
    }
  | { kind: "pin"; activeId: string; detachFromParentId?: string }
  | {
      kind: "unpin";
      activeId: string;
      sectionId: string | null;
      move: boolean;
      toParentKey: string;
    }
  | { kind: "reorder-pinned"; activeId: string; overId: string }
  | {
      kind: "move-project";
      activeId: string;
      projectId: string;
      projectName: string;
      toParentKey: string;
      unpin: boolean;
    }
  | {
      kind: "nest";
      activeId: string;
      parentThreadId: string;
      sectionId?: string | null;
      unpin: boolean;
    }
  | {
      kind: "rejected";
      activeId: string;
      overThreadId: string;
      reason: "own-subtree" | "already-child" | "other-project";
    };

export interface ThreadRowPointerInfo {
  threadId: string;
  relativeY: number;
  nesting: boolean;
}

export interface ResolvedThreadRowInfo {
  threadId: string;
  rect: ClientRect;
  retaining: boolean;
}

export interface ResolveThreadRowNestCollisionsArgs {
  collisions: Collision[];
  draggedLeft?: number | null;
  droppableRects: ReadonlyMap<UniqueIdentifier, ClientRect>;
  pointerCoordinates: { x: number; y: number } | null;
  getBandFraction: (threadId: string) => number | null;
  fallbackRowRects?: ReadonlyMap<string, ClientRect>;
  fallbackScrollDelta?: { x: number; y: number };
  retainedRect?: ClientRect | null;
  retainedThreadId?: string | null;
  onRowPointer?: (info: ThreadRowPointerInfo) => void;
  onResolvedRow?: (info: ResolvedThreadRowInfo) => void;
  holdNestCandidate?: (threadId: string | null) => boolean;
}

export interface RetainedNestTarget {
  threadId: string;
  rect: ClientRect;
}

export interface ResolveSectionThreadDropDecisionOptions {
  groups?: boolean;
  projectMoves?: boolean;
}

export interface CollectSectionThreadDndLookupOptions {
  groups?: boolean;
}
