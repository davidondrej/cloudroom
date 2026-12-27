import type { TimelineFileChange } from "@cloudroom/server-contract";
import {
  getFileChangeAction,
  isPatchMetadataLine,
} from "@cloudroom/thread-view";

export interface RenderablePatchText {
  disableLineNumbers: boolean;
  patch: string;
}

const gitPath = (path: string) =>
  path.replaceAll("\\", "/").replace(/^\/+/u, "");

function gitPatch(
  path: string,
  body: string,
  { from = `a/${path}`, to = `b/${path}` } = {},
): string {
  return `diff --git a/${path} b/${path}\n--- ${from}\n+++ ${to}\n${body}\n`;
}

/** A whole file in one hunk: every line gets the sign, unless it has it already. */
function wholeFileBody(lines: readonly string[], sign: "+" | "-"): string[] {
  const otherSigns = sign === "+" ? /^[- ]/u : /^[+ ]/u;
  return lines
    .filter((line) => !otherSigns.test(line))
    .map((line) => (line.startsWith(sign) ? line : sign + line));
}

/** Turns whatever diff text an agent sent into something the diff viewer can draw. */
export function getRenderablePatchText(
  change: TimelineFileChange,
): RenderablePatchText | null {
  const { diff } = change;
  if (!diff) return null;
  const isWholePatch = ["--- ", "+++ ", "@@"].every((mark) =>
    diff.includes(mark),
  );
  if (isWholePatch || diff.startsWith("diff --git")) {
    return { disableLineNumbers: false, patch: diff };
  }

  const path = gitPath(change.movePath ?? change.path);
  if (diff.includes("@@")) {
    return { disableLineNumbers: false, patch: gitPatch(path, diff.trimEnd()) };
  }

  const lines = diff
    .replaceAll("\r\n", "\n")
    .replace(/\n$/u, "")
    .split("\n")
    .filter((line) => !isPatchMetadataLine(line));
  const action = getFileChangeAction(change);
  if (action === "created" || action === "deleted") {
    const isNew = action === "created";
    const body = wholeFileBody(lines, isNew ? "+" : "-");
    if (body.length > 0) {
      const counts = isNew
        ? `-1,0 +1,${body.length}`
        : `-1,${body.length} +1,0`;
      const patch = gitPatch(
        gitPath(change.path),
        [`@@ ${counts} @@`, ...body].join("\n"),
        isNew ? { from: "/dev/null" } : { to: "/dev/null" },
      );
      return { disableLineNumbers: true, patch };
    }
  }

  const count = (sign: string) =>
    lines.filter((line) => line.startsWith(sign)).length;
  const [removed, added] = [count("-"), count("+")];
  if (removed + added === 0) return null;
  const header = `@@ -1,${Math.max(removed, 1)} +1,${Math.max(added, 1)} @@`;
  const patch = gitPatch(path, [header, ...lines].join("\n"));
  return { disableLineNumbers: true, patch };
}

export function getPlainDiffFallback(
  change: TimelineFileChange,
  hasRenderablePatch: boolean,
): string | null {
  return hasRenderablePatch ? null : change.diff?.trimEnd() || null;
}
