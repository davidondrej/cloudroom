import { createApiClient } from "@cloudroom/server-contract";
import { fetchWithAppSurface } from "@/lib/shell/surface";

const origin =
  typeof window === "undefined" ? "http://localhost" : window.location.origin;

export const apiClient = createApiClient(origin, { fetch: fetchWithAppSurface })
  .api.v1;

/** Path and query only, so the request also works through the relay. */
export function toRelativeUrl({ pathname, search }: URL): string {
  return pathname + search;
}
