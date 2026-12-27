import parcelWatcher from "@parcel/watcher";
import type { ParcelWatcherBackend } from "./parcel-watcher-backend.js";

// Windows: the default backend first asks Watchman for its socket through _popen, which starts
// cmd.exe in a new, visible console from this console-less process. That console flashes at the
// top left whenever watching starts, as when the app opens. Naming the native backend skips it.
export const realParcelWatcher: ParcelWatcherBackend =
  process.platform === "win32"
    ? {
        subscribe: (dir, callback, opts) =>
          parcelWatcher.subscribe(dir, callback, {
            ...opts,
            backend: opts?.backend ?? "windows",
          }),
      }
    : parcelWatcher;
