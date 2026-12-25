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

function* childSchemas(
  node: Record<string, unknown>,
): IterableIterator<unknown> {
  for (const key of SINGLE_CHILD_KEYS) {
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) yield item;
    } else if (val !== undefined) {
      yield val;
    }
  }
  for (const key of ARRAY_CHILD_KEYS) {
    const list = node[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) yield item;
  }
  for (const key of MAP_CHILD_KEYS) {
    const map = node[key];
    if (!isRecordObject(map)) continue;
    for (const item of Object.values(map)) yield item;
  }
  const deps = node.dependencies;
  if (isRecordObject(deps)) {
    for (const dep of Object.values(deps)) {
      if (!Array.isArray(dep)) yield dep;
    }
  }
}

function closeSchemaVisits(
  visits: ReadonlyArray<{ children?: IterableIterator<unknown> }>,
): void {
  for (let i = visits.length - 1; i >= 0; i--) {
    try {
      visits[i]?.children?.return?.();
    } catch {
      // Preserve the validation error that triggered cleanup.
    }
  }
}

function collectAnchors(
  root: Record<string, unknown>,
): Map<string, Record<string, unknown>> {
  const anchors = new Map<string, Record<string, unknown>>();
  const seen = new Set<object>();

  type Visit = { node: unknown; children?: IterableIterator<unknown> };
  const stack: Visit[] = [{ node: root }];
  try {
    while (stack.length > 0) {
      const frame = stack.at(-1)!;
      const node = frame.node;
      if (frame.children === undefined) {
        if (!isRecordObject(node) || seen.has(node)) {
          stack.pop();
          continue;
        }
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
        frame.children = childSchemas(node);
      }
      const child = frame.children.next();
      if (child.done) {
        stack.pop();
        continue;
      }
      stack.push({ node: child.value });
    }
  } catch (error) {
    closeSchemaVisits(stack);
    throw error;
  }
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

  type Visit = {
    node: unknown;
    followed?: { keyword: string; value: string };
    stage?: "references" | "children";
    referenceIndex?: number;
    children?: IterableIterator<unknown>;
  };
  const stack: Visit[] = [{ node: schema }];
  try {
    while (stack.length > 0) {
      const frame = stack.at(-1)!;
      const node = frame.node;
      if (frame.stage === undefined) {
        if (typeof node === "boolean" || !isRecordObject(node)) {
          stack.pop();
          continue;
        }
        if (activeStack.has(node)) {
          const kw = frame.followed?.keyword ?? "$ref";
          const val = frame.followed?.value ?? "#";
          throw new Error(
            `${subject} contains recursive JSON Schema ${kw} ${JSON.stringify(val)}`,
          );
        }
        if (completed.has(node)) {
          stack.pop();
          continue;
        }
        activeStack.add(node);
        frame.stage = "references";
        frame.referenceIndex = 0;
      }
      if (frame.stage === "references") {
        const index = frame.referenceIndex!;
        if (index < REFERENCE_KEYS.length) {
          frame.referenceIndex = index + 1;
          const keyword = REFERENCE_KEYS[index]!;
          const refVal = (node as Record<string, unknown>)[keyword];
          if (typeof refVal === "string" && refVal.startsWith("#")) {
            const resolved = resolveLocalRef(
              schema as Record<string, unknown>,
              anchors,
              refVal,
            );
            if (resolved !== undefined) {
              stack.push({
                node: resolved,
                followed: { keyword, value: refVal },
              });
            }
          }
          continue;
        }
        frame.stage = "children";
        frame.children = childSchemas(node as Record<string, unknown>);
      }
      const child = frame.children!.next();
      if (child.done) {
        stack.pop();
        activeStack.delete(node as Record<string, unknown>);
        completed.add(node as Record<string, unknown>);
        continue;
      }
      stack.push({ node: child.value });
    }
  } catch (error) {
    closeSchemaVisits(stack);
    throw error;
  }
}
