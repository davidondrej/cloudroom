import { BRANCH_LIST_LIMIT_MAX } from "@cloudroom/server-contract";
import { parseBoundedPositiveOptionalInteger } from "../services/lib/validation.js";

export const normalizeBranchQuery = (
  query: string | undefined,
): string | undefined => {
  const trimmed = query?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
};

export const parseBranchListLimit = (value: string | undefined): number =>
  parseBoundedPositiveOptionalInteger({
    value,
    name: "limit",
    defaultValue: 50,
    max: BRANCH_LIST_LIMIT_MAX,
  });
