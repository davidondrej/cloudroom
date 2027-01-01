import { getAppSettings, type DbQueryConnection } from "@cloudroom/db";
import { LOOPS_PLUGIN_ID } from "../cloudroom/protocol.js";
import type { PluginService } from "../plugins/plugin-service.js";

const RETRY_MS = 60_000;

/** This computer's zone. Node keeps the one it started with, so a laptop that travelled needs it to look again: removing
 *  TZ, even an unset one, makes it. On Windows it takes an app restart. */
function computerTimeZone(): string {
  if (!process.env.TZ) delete process.env.TZ;
  // Node knows no name for a TZ like `:/etc/localtime`.
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** The user's time zone: their pick in Settings → General, else this computer's. */
export const userTimeZone = (db: DbQueryConnection): string =>
  getAppSettings(db).timeZone ?? computerTimeZone();

/** Moves loops on "My time" once the user's zone changes, in Settings or on this computer. Runs with the server's sweeps. */
export function timeZoneFollower(
  db: DbQueryConnection,
  plugins: Pick<PluginService, "getRpcHandler" | "invokeRpcHandler">,
  onChange: () => void,
): () => Promise<void> {
  // Undefined before the first check. Null after a failed one: some loops may have moved, so the next check goes over them all.
  let movedTo: string | null | undefined;
  let nextTry = 0;
  let moving = false;
  return async () => {
    const zone = userTimeZone(db);
    if (moving || zone === movedTo || Date.now() < nextTry) return;
    const handler = plugins.getRpcHandler(LOOPS_PLUGIN_ID, "move_my_time");
    if (handler.outcome !== "found") return;
    moving = true;
    const result = await plugins
      .invokeRpcHandler(
        LOOPS_PLUGIN_ID,
        "move_my_time",
        handler.value,
        null,
        { kind: "client" },
        { recordUse: false },
      )
      .finally(() => {
        moving = false;
      });
    // A loop that couldn't move, like a Cloud one while offline, is tried again.
    if (!result.ok) {
      movedTo = null;
      nextTry = Date.now() + RETRY_MS;
      return;
    }
    const first = movedTo === undefined;
    movedTo = zone;
    if (!first) onChange();
  };
}
