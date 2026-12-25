import type { FilePreviewLineRange } from "@cloudroom/client-core";
import type { ExperimentalFileLocation } from "@cloudroom/plugin-sdk/app";

export { normalizeExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk/internal/file-navigation-validation";

export function getExperimentalFileLocationStart(
  location: ExperimentalFileLocation | null,
): { lineNumber: number | null; columnNumber: number | null } {
  return location?.kind === "range"
    ? { lineNumber: location.startLine, columnNumber: null }
    : {
        lineNumber: location?.line ?? null,
        columnNumber: location?.column ?? null,
      };
}

export function toFilePreviewLineRange(
  location: ExperimentalFileLocation | null,
): FilePreviewLineRange | null {
  if (!location) return null;
  return location.kind === "range"
    ? { startLineNumber: location.startLine, endLineNumber: location.endLine }
    : { startLineNumber: location.line, endLineNumber: location.line };
}

export const getFileBasename = (path: string): string =>
  path.split(/[/\\]/u).findLast(Boolean) ?? "";
