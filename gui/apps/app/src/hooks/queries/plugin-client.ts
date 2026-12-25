import { createBrowserRoomSdk } from "@cloudroom/sdk/browser";
import { appSurfaceRequestInit } from "@/lib/shell/surface";

export function createPluginsClient(fetchFn: typeof fetch) {
  return createBrowserRoomSdk({
    fetch: (resource, init) =>
      fetchFn.call(globalThis, resource, appSurfaceRequestInit(init)),
  }).plugins;
}
