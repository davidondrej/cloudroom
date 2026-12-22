import type { PathListIncludeQueryValue } from "@cloudroom/server-contract";
import { ApiError } from "../errors.js";

export interface PathKindFilter {
  includeDirectories: boolean;
  includeFiles: boolean;
}

export function parsePathKindInclusion(query: {
  includeDirectories: PathListIncludeQueryValue;
  includeFiles: PathListIncludeQueryValue;
}): PathKindFilter {
  const includeFiles = query.includeFiles === "true";
  const includeDirectories = query.includeDirectories === "true";
  if (!includeFiles && !includeDirectories) {
    throw new ApiError(
      400,
      "invalid_request",
      "At least one path kind must be included",
    );
  }
  return { includeDirectories, includeFiles };
}
