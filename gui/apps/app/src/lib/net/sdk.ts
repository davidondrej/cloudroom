import { createBrowserRoomSdk, RoomHttpError } from "@cloudroom/sdk/browser";
import { countedFetch } from "@/lib/perf";

export { RoomHttpError };

export const sdk = createBrowserRoomSdk({
  baseUrl:
    typeof window === "undefined" ? "http://localhost" : window.location.origin,
  fetch: countedFetch,
});
