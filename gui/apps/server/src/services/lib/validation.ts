import { ApiError } from "../../errors.js";

function badRequest(message: string): never {
  throw new ApiError(400, "invalid_request", message);
}

export function parseInteger(value: string, name: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) badRequest(`Invalid integer for ${name}`);
  return parsed;
}

export function parseOptionalInteger(
  value: string | undefined,
  name: string,
): number | undefined {
  return value === undefined ? undefined : parseInteger(value, name);
}

export function parsePaginationQuery(args: {
  limit: string | undefined;
  offset: string | undefined;
}): { limit: number | undefined; offset: number | undefined } {
  const limit = parseOptionalInteger(args.limit, "limit");
  if (limit !== undefined && limit <= 0) badRequest("limit must be positive");
  const offset = parseOptionalInteger(args.offset, "offset");
  if (offset !== undefined && offset < 0) {
    badRequest("offset must be non-negative");
  }
  return { limit, offset };
}

export function parseBoundedPositiveOptionalInteger(args: {
  defaultValue: number;
  max: number;
  name: string;
  value: string | undefined;
}): number {
  const clamped = Math.min(
    parseOptionalInteger(args.value, args.name) ?? args.defaultValue,
    args.max,
  );
  if (clamped <= 0) badRequest(`${args.name} must be a positive integer`);
  return clamped;
}
