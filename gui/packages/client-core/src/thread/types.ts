import type { CreateThreadRequest } from "@cloudroom/server-contract";

export const PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID = "project-checkout";
export const GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID = "git-worktree";
export const PERSONAL_WORKSPACE_ENVIRONMENT_PROVIDER_ID = "personal-workspace";

type AppFilledField = "origin" | "startedOnBehalfOf" | "originKind";

/** The app's request layer fills in the origin fields when they are left out. */
export type AppCreateThreadRequest = Omit<CreateThreadRequest, AppFilledField> &
  Partial<Pick<CreateThreadRequest, AppFilledField>>;

export interface ThreadListFilters {
  archived: boolean;
  hasParent?: boolean;
  limit?: number;
  offset?: number;
  originKind?: "fork";
  parentThreadId?: string;
  projectId?: string;
  sectionId?: string;
  sourceThreadId?: string;
  unsectioned?: boolean;
}

export interface ThreadSearchFilters {
  hasParent?: boolean;
  limitPerGroup?: number;
  projectId?: string;
  query: string;
}
