import { z } from "zod";
import { text } from "./shapes.js";

export interface JsonObject {
  [key: string]: JsonValue;
}
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | JsonObject;

export const jsonValueSchema: z.ZodType<JsonValue> = z.json();
export const jsonObjectSchema: z.ZodType<JsonObject> = z.record(
  text,
  jsonValueSchema,
);

export function toPositiveNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || value === Infinity) return undefined;
  return value > 0 ? value : undefined;
}
