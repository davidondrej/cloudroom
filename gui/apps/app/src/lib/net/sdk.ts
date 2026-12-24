import { createBrowserRoomSdk, RoomHttpError } from "@cloudroom/sdk/browser";
import { fetchWithAppSurface } from "@/lib/shell/surface";

export { RoomHttpError };

export const sdk = createBrowserRoomSdk({
  baseUrl:
    typeof window === "undefined" ? "http://localhost" : window.location.origin,
  fetch: fetchWithAppSurface,
});
