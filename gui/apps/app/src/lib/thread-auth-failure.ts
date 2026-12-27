import type { TimelineRow } from "@cloudroom/server-contract";
import { PROVIDER_AUTH_FAILED_TITLE } from "@cloudroom/thread-view";
import { matchErrorRecovery } from "@/components/thread/timeline/ErrorRecoveryRow";

export function hasThreadAuthFailure(rows: readonly TimelineRow[]): boolean {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row === undefined) continue;
    if (row.kind === "turn") return hasThreadAuthFailure(row.children ?? []);
    const recoveryKind = matchErrorRecovery(row)?.kind;
    if (
      row.kind === "system" &&
      row.systemKind === "error" &&
      (row.title === PROVIDER_AUTH_FAILED_TITLE ||
        recoveryKind === "credits-empty" ||
        recoveryKind === "free-cap" ||
        recoveryKind === "locked-model")
    ) {
      return true;
    }
  }
  return false;
}
