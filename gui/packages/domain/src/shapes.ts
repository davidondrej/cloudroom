import { z } from "zod";

/** The field shapes our contracts repeat most. */
export const text = z.string();
export const nonEmpty = z.string().min(1);
export const flag = z.boolean();
export const num = z.number();
/** A whole number, 0 or more. */
export const count = z.number().int().nonnegative();
/** A whole number, 1 or more. */
export const positive = z.number().int().positive();
