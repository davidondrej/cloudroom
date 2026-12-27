import { jsonValueSchema, type JsonValue } from "@cloudroom/domain";

/** Null when `read` throws. Plugins are untyped at runtime, and a cycle ends as a stack overflow. */
function attempt<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

export const parsePersistedPluginPanelParams = (saved: string | null) =>
  attempt(() => jsonValueSchema.parse(JSON.parse(saved ?? "null")));

export function serializePluginPanelParams(
  params: JsonValue | undefined,
): string | null {
  if (params === undefined) return null;
  const json = attempt(() => JSON.stringify(jsonValueSchema.parse(params)));
  if (json === null) throw new Error('"params" must be a JSON value');
  return json;
}
