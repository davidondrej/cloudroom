import type { InstalledPluginRow, PluginGitSelector } from "@cloudroom/db";

function hasDefinedValue(values: ReadonlyArray<unknown>): boolean {
  return values.some((value) => value !== null);
}

export function gitSelectorForRow(
  row: InstalledPluginRow,
): PluginGitSelector | null {
  const refPopulated = hasDefinedValue([
    row.sourceGitRequestedRef,
    row.sourceGitRefKind,
  ]);
  const rangePopulated = hasDefinedValue([
    row.sourceGitRange,
    row.sourceGitTagPrefix,
    row.sourceGitResolvedTag,
  ]);

  if (row.sourceKind !== "git") {
    if (refPopulated || rangePopulated) {
      throw new Error(
        `plugin "${row.id}" has git selector columns on a ${row.sourceKind} row`,
      );
    }
    return null;
  }

  if (
    !rangePopulated &&
    row.sourceGitRequestedRef !== null &&
    row.sourceGitRefKind !== null
  ) {
    return {
      kind: "ref",
      ref: row.sourceGitRequestedRef,
      refKind: row.sourceGitRefKind,
    };
  }

  if (
    !refPopulated &&
    row.sourceGitRange !== null &&
    row.sourceGitTagPrefix !== null &&
    row.sourceGitResolvedTag !== null
  ) {
    return {
      kind: "range",
      range: row.sourceGitRange,
      tagPrefix: row.sourceGitTagPrefix,
      resolvedTag: row.sourceGitResolvedTag,
    };
  }

  if (
    !rangePopulated &&
    row.sourceGitRequestedRef !== null &&
    row.sourceGitRefKind === null
  ) {
    return null;
  }

  throw new Error(`plugin "${row.id}" has corrupt normalized git selector`);
}

export function gitRefNameForRow(row: InstalledPluginRow): string | null {
  return row.sourceGitResolvedTag ?? row.sourceGitRequestedRef;
}

export function gitSelectorRefName(selector: PluginGitSelector): string {
  return selector.kind === "ref" ? selector.ref : selector.resolvedTag;
}
