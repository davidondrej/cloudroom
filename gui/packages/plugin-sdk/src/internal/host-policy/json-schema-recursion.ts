import { isRecordObject } from "./primitives.js";

const SINGLE_CHILD_KEYS = [
  "additionalItems",
  "additionalProperties",
  "contains",
  "contentSchema",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
] as const;

const ARRAY_CHILD_KEYS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;

const MAP_CHILD_KEYS = [
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties",
] as const;

const REFERENCE_KEYS = ["$ref", "$recursiveRef", "$dynamicRef"] as const;
const ARRAY_INDEX_REGEX = /^(0|[1-9][0-9]*)$/;
const FRAGMENT_ANCHOR_ID_REGEX = /^#[^/]+$/;

function unescapePointerSegment(segment: string): string {
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

function walkChildSchemas(
  node: Record<string, unknown>,
  visitor: (child: unknown) => void,
): void {
  for (const key of SINGLE_CHILD_KEYS) {
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) visitor(item);
    } else if (val !== undefined) {
      visitor(val);
    }
  }
  for (const key of ARRAY_CHILD_KEYS) {
    const list = node[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) visitor(item);
  }
  for (const key of MAP_CHILD_KEYS) {
    const map = node[key];
    if (!isRecordObject(map)) continue;
    for (const item of Object.values(map)) visitor(item);
  }
  const deps = node.dependencies;
  if (isRecordObject(deps)) {
    for (const dep of Object.values(deps)) {
      if (!Array.isArray(dep)) visitor(dep);
    }
  }
}

function collectAnchors(
  root: Record<string, unknown>,
): Map<string, Record<string, unknown>> {
  const anchors = new Map<string, Record<string, unknown>>();
  const seen = new Set<object>();

  function scan(node: unknown): void {
    if (!isRecordObject(node) || seen.has(node)) return;
    seen.add(node);

    for (const key of ["$anchor", "$dynamicAnchor"] as const) {
      const val = node[key];
      if (typeof val === "string") {
        anchors.set(val, node);
      }
    }
    for (const key of ["$id", "id"] as const) {
      const val = node[key];
      if (typeof val === "string" && FRAGMENT_ANCHOR_ID_REGEX.test(val)) {
        anchors.set(val.slice(1), node);
      }
    }
    walkChildSchemas(node, scan);
  }

  scan(root);
  return anchors;
}

function resolveLocalRef(
  root: Record<string, unknown>,
  anchors: ReadonlyMap<string, Record<string, unknown>>,
  ref: string,
): unknown {
  if (!ref.startsWith("#")) return undefined;

  let fragment: string;
  try {
    fragment = decodeURIComponent(ref.slice(1));
  } catch {
    return undefined;
  }

  if (fragment.length === 0) return root;
  if (!fragment.startsWith("/")) return anchors.get(fragment);

  let cursor: unknown = root;
  for (const rawSeg of fragment.slice(1).split("/")) {
    const key = unescapePointerSegment(rawSeg);
    if (Array.isArray(cursor)) {
      if (!ARRAY_INDEX_REGEX.test(key)) return undefined;
      cursor = cursor[Number(key)];
      continue;
    }
    if (!isRecordObject(cursor) || !Object.hasOwn(cursor, key)) {
      return undefined;
    }
    cursor = cursor[key];
  }
  return cursor;
}

export function assertNoRecursiveJsonSchemaReferences(
  schema: unknown,
  subject: string,
): void {
  if (!isRecordObject(schema)) return;

  const anchors = collectAnchors(schema);
  const completed = new Set<object>();
  const activeStack = new Set<object>();

  function traverse(
    node: unknown,
    followed?: { keyword: string; value: string },
  ): void {
    if (typeof node === "boolean" || !isRecordObject(node)) return;
    if (activeStack.has(node)) {
      const kw = followed?.keyword ?? "$ref";
      const val = followed?.value ?? "#";
      throw new Error(
        `${subject} contains recursive JSON Schema ${kw} ${JSON.stringify(val)}`,
      );
    }
    if (completed.has(node)) return;

    activeStack.add(node);
    for (const keyword of REFERENCE_KEYS) {
      const refVal = node[keyword];
      if (typeof refVal === "string" && refVal.startsWith("#")) {
        const resolved = resolveLocalRef(
          schema as Record<string, unknown>,
          anchors,
          refVal,
        );
        if (resolved !== undefined) {
          traverse(resolved, { keyword, value: refVal });
        }
      }
    }
    walkChildSchemas(node, (child) => traverse(child));
    activeStack.delete(node);
    completed.add(node);
  }

  traverse(schema);
}
