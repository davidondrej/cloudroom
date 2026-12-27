import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError } from "../../errors.js";
import type { CloudRuntime } from "./runtime.js";
import { sandboxThread } from "./sandboxes.js";
import type { Binding } from "./store.js";

/** Cloud threads are locked while this computer has no login (docs/scopes/sandboxes.md): a message would only be saved and
 *  stay on "Working". The saved connection must confirm it, so an outage or an unreadable file never locks anyone out. */
export async function requireSignedIn(rt: CloudRuntime, saved: Binding): Promise<void> {
  if (sandboxThread(saved.coreUrl) !== null && await rt.savedConnection().then((connection) => !connection?.sandboxToken, () => false))
    throw new ApiError(409, "cloudroom_signed_out", "You were signed out of Cloudroom. Sign in to use this Cloud thread.");
}

const marker = (rt: CloudRuntime) => join(rt.host.config.dataDir, "cloudroom-signed-out-by-website");
/** Whether the website, not the user, ended the last sign-in (say, a password reset), so the lock screen can say why. */
export const endedByWebsite = (rt: CloudRuntime): boolean => existsSync(marker(rt));
export const markEndedByWebsite = (rt: CloudRuntime, ended: boolean): Promise<void> =>
  (ended ? writeFile(marker(rt), "") : rm(marker(rt), { force: true })).catch(() => {});
