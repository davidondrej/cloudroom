import { arch, release } from "node:os";
import { readOrCreateSecretFile } from "@cloudroom/secret-storage";
import { getAppSettings, getThread } from "@cloudroom/db";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { createTelemetryPrivacyFilter } from "../system/telemetry.js";
import { cloudroom, configuredWebsite } from "./commands.js";
import { scrubFeedback } from "./setup-telemetry.js";

/** A Local agent's report of a Cloudroom bug (ADR 0158). Signed-out apps report without an account, using the install ID.
 *  With `rating`, it is what the user typed in the rating pill: the agents' switch doesn't hold it back. */
export async function reportBug(deps: AppDeps, input: { message: string; threadId?: string; rating?: number }): Promise<{ sent: boolean }> {
  if (input.rating === undefined && !getAppSettings(deps.db).bugReportsEnabled) return { sent: false };
  const scrubbed = scrubFeedback(input.message);
  const message = (scrubbed && input.rating !== undefined ? `Rated Cloudroom ${input.rating} of 5 stars: ${scrubbed}` : scrubbed).slice(0, 4000);
  if (!message) throw new ApiError(400, "invalid_request", "Bug report message is empty.");
  const account = await cloudroom(deps).sandboxes.account();
  const thread = input.threadId ? getThread(deps.db, input.threadId) : undefined;
  const privacy = createTelemetryPrivacyFilter({
    db: deps.db,
    getCustomModels: () => deps.config.customModels,
    providerRegistry: deps.providerRegistry,
  });
  const privateProvider = thread ? privacy.isPrivateProvider(thread.providerId) : false;
  const context = {
    app: deps.config.appVersion, cloudroom: process.env.ROOM_DESKTOP_VERSION ?? null, os: `${process.platform} ${release()} ${arch()}`,
    ...(input.rating === undefined ? {} : { kind: "rating", rating: input.rating }),
    ...(thread ? {
      thread: thread.id,
      project: thread.projectId,
      provider: privateProvider ? "custom" : thread.providerId,
      model: thread.modelOverride && (privateProvider || privacy.isPrivateModel(thread.modelOverride)) ? "custom" : thread.modelOverride,
      target: thread.executionTarget,
    } : {}),
  };
  const installId = await readOrCreateSecretFile({ bytes: 16, dataDir: deps.config.dataDir, encoding: "hex", fileName: "telemetry-id" });
  const response = await fetch(`${account?.website ?? configuredWebsite()}/api/desktop/bug-reports`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json", ...(account ? { Authorization: `Basic ${Buffer.from(`${account.userId}:${account.token}`).toString("base64")}` } : {}) },
    body: JSON.stringify({ message, context, installId }),
  }).catch((error: unknown) => { throw new ApiError(503, "bug_report_failed", `Cloudroom could not reach the website: ${error instanceof Error ? error.message : String(error)}`); });
  if (!response.ok) {
    const value = await response.json().catch(() => ({})) as { error?: unknown };
    throw new ApiError(response.status === 429 ? 429 : 503, "bug_report_failed", typeof value.error === "string" ? value.error : `The website returned HTTP ${response.status}.`);
  }
  return { sent: true };
}
