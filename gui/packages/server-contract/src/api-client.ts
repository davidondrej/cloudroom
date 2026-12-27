import type { Hono } from "hono";
import { hc } from "hono/client";
// Types only, so apps that call the API don't load the route table.
import type { PublicApiSchema } from "./public-api.js";

interface ClientOptions {
  fetch: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;
}
export function createPublicApiClient(
  baseUrl: string,
  options?: ClientOptions,
) {
  return hc<Hono<{}, PublicApiSchema, "/">>(`${baseUrl}/api/v1`, options);
}
export function createApiClient(baseUrl: string, options?: ClientOptions) {
  return { api: { v1: createPublicApiClient(baseUrl, options) } };
}
export type ApiClient = ReturnType<typeof createApiClient>;
