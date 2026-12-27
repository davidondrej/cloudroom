import type { RawDiffFileStat } from "@cloudroom/domain";
import {
  letterToChangeKind,
  type DiffFileEntry,
} from "@cloudroom/server-contract";
import {
  DIFF_FILE_AUTO_LOAD_MAX_CHANGED_LINES,
  DIFF_FILE_TOO_LARGE_CHANGED_LINES,
  DIFF_FILES_INLINE_PATCH_MAX_FILES,
} from "../constants.js";

type PatchLoadRule = {
  matches: (stat: { binary: boolean; changedLines: number }) => boolean;
  mode: DiffFileEntry["loadMode"];
};

const PATCH_LOAD_RULES: readonly PatchLoadRule[] = [
  {
    matches: ({ changedLines }) =>
      changedLines > DIFF_FILE_TOO_LARGE_CHANGED_LINES,
    mode: "too_large",
  },
  {
    matches: ({ binary, changedLines }) =>
      binary || changedLines > DIFF_FILE_AUTO_LOAD_MAX_CHANGED_LINES,
    mode: "on_demand",
  },
];

function resolveLoadMode(stat: RawDiffFileStat): DiffFileEntry["loadMode"] {
  const context = {
    binary: stat.binary,
    changedLines: stat.additions + stat.deletions,
  };
  return PATCH_LOAD_RULES.find((rule) => rule.matches(context))?.mode ?? "auto";
}

export function rawDiffFileStatToEntry(stat: RawDiffFileStat): DiffFileEntry {
  return {
    additions: stat.additions,
    binary: stat.binary,
    changeKind: letterToChangeKind({ letter: stat.statusLetter }),
    deletions: stat.deletions,
    loadMode: resolveLoadMode(stat),
    origin: stat.origin,
    path: stat.path,
    previousPath: stat.previousPath,
  };
}

export function selectInitialPatchPaths(
  entries: readonly DiffFileEntry[],
): string[] {
  return entries.length > DIFF_FILES_INLINE_PATCH_MAX_FILES
    ? []
    : entries.filter((entry) => entry.loadMode === "auto").map((e) => e.path);
}
