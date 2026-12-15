import { MAX_PANES } from "./ops";
import type { LayoutNode, PaneContent, SplitLayout } from "./types";

export const SPLIT_LAYOUT_SCHEMA_VERSION = 1;
export const SPLIT_LAYOUT_STORAGE_KEY = "room.splitLayout";

const SIZE_SUM_TOLERANCE = 1e-9;

function exactRecord(
  raw: unknown,
  keys: readonly string[],
): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length) return null;
  return keys.every((key) => Object.hasOwn(record, key)) ? record : null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parsePaneContent(raw: unknown): PaneContent | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const kind = (raw as Record<string, unknown>).kind;
  if (kind === "new-thread") {
    return exactRecord(raw, ["kind"]) ? { kind: "new-thread" } : null;
  }
  if (kind === "thread") {
    const rec = exactRecord(raw, ["kind", "projectId", "threadId"]);
    if (
      !rec ||
      !nonEmptyString(rec.projectId) ||
      !nonEmptyString(rec.threadId)
    ) {
      return null;
    }
    return { kind: "thread", projectId: rec.projectId, threadId: rec.threadId };
  }
  if (kind === "plugin-panel") {
    const rec = exactRecord(raw, ["kind", "pluginId", "panelPath", "subPath"]);
    if (
      !rec ||
      !nonEmptyString(rec.pluginId) ||
      !nonEmptyString(rec.panelPath) ||
      typeof rec.subPath !== "string"
    ) {
      return null;
    }
    return {
      kind: "plugin-panel",
      pluginId: rec.pluginId,
      panelPath: rec.panelPath,
      subPath: rec.subPath,
    };
  }
  return null;
}

function parseLayoutNode(
  raw: unknown,
  paneIds: Set<string>,
  depth: number,
): LayoutNode | null {
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    depth > MAX_PANES
  ) {
    return null;
  }
  const type = (raw as Record<string, unknown>).type;

  if (type === "pane") {
    const rec = exactRecord(raw, ["type", "paneId", "content"]);
    if (
      !rec ||
      !nonEmptyString(rec.paneId) ||
      paneIds.has(rec.paneId) ||
      paneIds.size >= MAX_PANES
    ) {
      return null;
    }
    const content = parsePaneContent(rec.content);
    if (content === null) return null;
    paneIds.add(rec.paneId);
    return { type: "pane", paneId: rec.paneId, content };
  }

  if (type === "split") {
    const rec = exactRecord(raw, ["type", "dir", "sizes", "children"]);
    if (
      !rec ||
      (rec.dir !== "row" && rec.dir !== "col") ||
      !Array.isArray(rec.children) ||
      !Array.isArray(rec.sizes) ||
      rec.children.length < 2 ||
      rec.sizes.length !== rec.children.length
    ) {
      return null;
    }
    const sizes: number[] = [];
    let sum = 0;
    for (const entry of rec.sizes) {
      if (typeof entry !== "number" || !Number.isFinite(entry) || entry <= 0) {
        return null;
      }
      sizes.push(entry);
      sum += entry;
    }
    if (Math.abs(sum - 1) > SIZE_SUM_TOLERANCE) return null;

    const children: LayoutNode[] = [];
    for (const rawChild of rec.children) {
      const child = parseLayoutNode(rawChild, paneIds, depth + 1);
      if (child === null) return null;
      children.push(child);
    }
    return { type: "split", dir: rec.dir, sizes, children };
  }

  return null;
}

export function serializeSplitLayout(layout: SplitLayout): string {
  return JSON.stringify({ version: SPLIT_LAYOUT_SCHEMA_VERSION, layout });
}

export function deserializeSplitLayout(
  storedValue: string | null,
): SplitLayout | null {
  if (!storedValue) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(storedValue);
  } catch {
    return null;
  }
  const envelope = exactRecord(parsed, ["version", "layout"]);
  if (!envelope || envelope.version !== SPLIT_LAYOUT_SCHEMA_VERSION) {
    return null;
  }
  const layoutRec = exactRecord(envelope.layout, ["root", "focusedPaneId"]);
  if (!layoutRec || !nonEmptyString(layoutRec.focusedPaneId)) return null;

  const paneIds = new Set<string>();
  const root = parseLayoutNode(layoutRec.root, paneIds, 0);
  if (root === null || !paneIds.has(layoutRec.focusedPaneId)) return null;

  return { root, focusedPaneId: layoutRec.focusedPaneId };
}
