import { COMPUTER, DIRECTOR_PLUGIN_ID, reasoningLevelSchema } from "@cloudroom/domain";
import type { Hono, MiddlewareHandler } from "hono";
import { stream } from "hono/streaming";
import type { NativeSessionBatch } from "@cloudroom/sdk";
import type { AppDeps } from "../../types.js";
import type { PluginService } from "../plugins/plugin-service.js";
import type { PluginCatalogService } from "../plugin-catalog/plugin-catalog-service.js";
import { ApiError } from "../../errors.js";
import { assertHumanClick, assertUserClick, isHumanClick } from "../../human-click.js";
import { HUMAN_CLICK_REQUIRED_CODE } from "@cloudroom/config/human-click";
import { getThread, getThreadSectionById } from "@cloudroom/db";
import { z } from "zod";
import { piSetupEventSchema, threadGoalSetRequestSchema, updateThreadRequestSchema } from "@cloudroom/server-contract";
import { cloudGitThreadId } from "@cloudroom/domain";
import { connectPage, type ConnectLink } from "@cloudroom/domain/connect-page";
import { cloudGitResponse } from "./git.js";
import { cloudroom, importedThreadIds, isCloudThread } from "./commands.js";
import { hostedSiteSchema, openHostedBrowserTab } from "./hosting-tab.js";
import { linkName, linkNameSchema } from "./link-name.js";
import { publishable, publishSchema, publishState, startPublish } from "./publish-site.js";
import { movableFile, saveAttachmentsState, savePathSchema, saveState, startSave, startSaveAttachments } from "./save-file.js";
import { sendStoredFilePart, startStoredFile } from "./stored-files.js";
import { cloudroomAccount } from "./account.js";
import { packPlugin } from "./plugin-publish.js";
import { checkPreviewsNow, macAccess, macAccessLevels, setMacAccess } from "./previews.js";
import { cloudSkills, copyLogins, markLogin, setCloudSkills, setCopyLogins, skillInCloud, withCloudSkillChange } from "./sync.js";
import { secondsSinceFirstLaunch } from "./setup-telemetry.js";
import { teleports } from "./teleport.js";
import {
  binding,
  isFailedStart,
  sessionThreads,
  teleportBlocked,
  teleportFailure,
  teleportProgress,
} from "./store.js";
import { browserRequestProblem } from "../../browser-request-guard.js";
import { cancelClaudeToken, claudePlan, connectClaude, hasActiveClaudeTokenRun, hasLocalClaudeToken, isClaudeApiKey, submitClaudeTokenCode, withClaudeTokenRun } from "./claude-token.js";
import { startClaudeVersionSync } from "./harness-versions.js";
import { macAgentWarnings, macHermesSignIn, macInstalledAgents, macSignedInAgents } from "./mac-agents.js";
import { disconnectAgent, restoreAgent, signOutMac } from "./agent-logins.js";
import { autoDeleteDaysSchema, readAutoDelete, saveAutoDelete, startAutoDeleteSync } from "./auto-delete.js";
import { threadAccessSchema, threadAccessSettingSchema } from "./thread-access.js";
import { importRoomThreads, requireThisComputer } from "./bb-import.js";
import { claudeHome, findSessions, importConductorExport, importNativeSessions, listConductorExport, listNativeSessions, type LeftOut } from "./session-import.js";
import { conductorAppFound } from "./session-import-more.js";
import { exportableChats, exportChats } from "./chat-export.js";
import { takeEdits } from "./child-edits.js";
import { copyToMac, openOnMac, teleportingToLocal, teleportToLocal } from "./teleport-local.js";
import { cancelMacCodexLogin, cloudEnvironmentRequestSchema, macCodexLogin, macMcpServers, macSkills, macVariables, sandboxThread, startMacCodexLogin, type CloudEnvironmentRequest } from "./sandboxes.js";
import { CloudroomError } from "./client.js";
import { adoptLoops, loopHome, projectLoopSettings, type HomedLoop } from "./project-loops.js";
import { recentCloudRuns, tokenUsageSince, weightedRun, type CloudRun } from "./loop-usage.js";
import { macClis } from "./clis.js";
import { deepSearch } from "./deep-search.js";
import { finishMcpSignIn, isRemoteMcp, startMcpSignIn } from "./mcp-login.js";
import { archiveFromWebsite, archiveThreadAndChildren, listThreadWithDescendants } from "../threads/thread-archive.js";
import { unarchiveThreadKeepingOpenParent } from "../threads/thread-ownership.js";
import { deleteThreadOnMac } from "../threads/thread-lifecycle.js";
import {
  cancelPendingThreadTeleport,
  requestDeferredTeleportToCloud,
  scheduleDeferredTeleportToLocal,
} from "../threads/thread-teleport.js";
import { emitPluginThreadUnarchived } from "../plugins/plugin-thread-events.js";
import { assertValidParentThread } from "../threads/thread-parent.js";
import { invalidateConnectorNamesCache } from "../threads/thread-connectors.js";
import { queueChildThreadStuckNotice, queueChildThreadTurnNotificationBestEffort } from "../threads/child-thread-notifications.js";
import { acceptThreadSendRequest } from "../threads/thread-send-request.js";
import { reportBug } from "./bug-reports.js";
import { threadCredits } from "./thread-credits.js";
import { hostingRequest, publishThreadSite, threadSite } from "./thread-site.js";
import { continueShare, redactSecrets, setShareAutoUpdate, shareClicked, shareThread, stopSharing, threadShare } from "./shares.js";
import { downloadsFor as localModelDownloads, getLocalModelsSnapshot, removeLocalModelDownloads, startLocalModelDownload, useDetectedLocalModel } from "./local-models.js";
import { teamStateFailed, teamStateReader } from "../skills/team-skills.js";
import { applySetupBundle, exportSetupBundle, setupApplyBodySchema, shareSetupBundle, summarizeSetupBundle } from "./setup-bundle.js";
import { connectAccount, registerConnect } from "./connect-relay.js";
import { getGateAuthKind } from "../../request-context.js";
import { noteActiveMinute, timeInApp } from "./time-in-app.js";
import { starPrompt, starRepo } from "./star-prompt.js";
import { callTicket, cardsLeft, confirmLocalHandoff, confirmManualWarning, confirmStrike, directorTrialOpen, freePlanLoopsReady, inviteTicket, popupState, recordChecklistHide, recordCorner, recordPlanLoops, recordPopup } from "./popups.js";
import { releaseNotes, saveReleaseNotesSeen } from "./release-notes.js";
import { loopCard } from "./loop-card.js";
import { quietNudge, quietNudgeOpened } from "./quiet-nudge.js";
import { activation, noteSkillDone } from "./activation.js";
import { GHOST_AGENTS, GHOST_ASKS, ghostOffer } from "./ghost-chats.js";
import { copyMacGithub, disconnectGithub, githubAccount, githubAuth } from "./github-login.js";
import { addGitlabRepo, addGithubRepo, projectBranches, macRepoSuggestions, repoSuggestions } from "./repo-suggestions.js";
import { projectSuggestion } from "./project-nudge.js";
import { acceptGpuOffer, gpuOffer } from "./gpu-offer.js";
import { answerLoopOffer, loopOffer } from "./loop-offer.js";
import { answerMemoryOffer } from "./memory-offer.js";
import { answerCpuOffer, cpuOffer } from "./cpu-offer.js";
import { promptSuggestion, promptSuggestionDefaultModel, promptSuggestionEvent } from "../threads/prompt-suggestion.js";
import { reviewOffer, reviewOfferEvent, startReview } from "../threads/review-offer.js";
import { skillSuggestion, skillSuggestionEvent } from "../threads/skill-suggestion.js";
import { startsAgentsByHand } from "../system/agent-starts.js";
import { readUiPreferences } from "../system/ui-preferences.js";
import { readWrapped } from "../system/wrapped.js";
import { forgetCloudAccountSwitch, noteCloudAccountSwitch } from "./account-switches.js";
import { ACTIVATION_STEPS, CLOUD_CHOICE_ACTIONS, CLOUD_CHOICE_REASONS, CORNER_ANSWERS, CORNER_CARDS, FEATURE_USAGE_EXECUTIONS, FEATURE_USAGE_KEYS, GHOST_ACTIONS, POPUP_DETAILS, POPUPS, SETUP_ACTIONS, SETUP_AGENTS, SETUP_DETAILS, SETUP_STEPS, SHARE_CLICKS, UPGRADE_PROMPT_DETAILS, UPGRADE_PROMPTS, WRAPPED_ACTIONS } from "../system/telemetry.js";

const SAFE_SETTINGS_SEARCH = /^(?=.{2,40}$)\p{L}+(?: \p{L}+){0,3}$/u;
// A Cloud loop run's request (auto_<loop>_<due>), the website's name for the run that starts its thread.
const CLOUD_RUN = /^auto_[a-f0-9]{32}_[0-9]{1,16}$/;

function gitlabRouteError(error: unknown): never {
  if (!(error instanceof CloudroomError)) throw error;
  const status = error.status ?? 503;
  throw new ApiError(status as ConstructorParameters<typeof ApiError>[0], error.code ?? "gitlab_request", error.message);
}

/** One switch-on at a time, so two reads at once can't start the plugin twice. */
let directorTrialStarting = false;

export function installCloudroomRoutes(app: Hono, deps: AppDeps, plugins: PluginService, catalog?: PluginCatalogService): void {
  cloudroom(deps).teleportRecovery = () => teleports(deps).recover();
  cloudroom(deps).archiveRequest = (threadId, websiteHasIt) => {
    const thread = getThread(deps.db, threadId);
    if (!thread || thread.archivedAt || thread.deletedAt) return;
    try { archiveThreadAndChildren(deps, { parentThread: thread, includeLive: true, websiteHasRoot: websiteHasIt }); }
    catch (error) { deps.logger.warn({ error, threadId }, "Cloud self-archive failed"); }
  };
  // The website's list applies through the same local parts as a click, without their website calls (#237).
  cloudroom(deps).sync.local = {
    archive: (thread) => archiveFromWebsite(deps, thread),
    unarchive: (thread) => { const restored = unarchiveThreadKeepingOpenParent(deps, thread.id, true); if (restored) emitPluginThreadUnarchived(restored); },
    remove: (thread) => deleteThreadOnMac(deps, thread),
  };
  cloudroom(deps).childTurnEnded = (child, turnStatus, failureReason, turnId, edits) => void queueChildThreadTurnNotificationBestEffort(deps, { childThread: child, parentThreadId: child.parentThreadId, turnStatus, failureReason, cloud: true, ...(turnId ? { turnId } : {}), ...(edits ? { edits } : {}) });
  cloudroom(deps).childNotStarted = (childThreadId, reason, queued) => queueChildThreadStuckNotice(deps, { childThreadId, kind: "not-started", reason, queued });
  cloudroom(deps).childTold = (parent, childId, text, queue) => acceptThreadSendRequest(deps, { skipRepeatGuard: true, thread: parent, payload: { input: [{ type: "text", text, mentions: [] }], mode: queue ? "queue-if-active" : "steer-if-active", senderThreadId: childId } });
  startClaudeVersionSync(deps, () => cloudroom(deps).teleportClient());
  startAutoDeleteSync(deps);
  const localOnly: MiddlewareHandler = async (context, next) => {
    // JSON keeps out another site's plain form post. A PUT can't be one, so a stored file's parts may be plain bytes.
    const bytes = context.req.method === "PUT" && context.req.path.startsWith("/api/v1/cloudroom/stored-files/");
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: !bytes });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    return next();
  };
  app.use("/api/v1/environments/:id/*", async (context, next) => {
    const threadId = cloudGitThreadId(context.req.param("id"));
    if (!threadId) return next();
    const problem = browserRequestProblem(context, deps);
    if (problem) throw new ApiError(problem.status, "forbidden_origin", problem.error);
    // Only `room-cli thread show --git-diff` asks for the whole diff, maybe long after the thread finished, so it wakes the sandbox.
    const wake = context.req.path.endsWith("/diff");
    return context.json(await cloudGitResponse(deps, threadId, context, (script, stdin) => cloudroom(deps).runInCheckout(threadId, script, stdin, context.req.raw.signal, wake)));
  });
  app.use("/api/v1/cloudroom", localOnly);
  app.use("/api/v1/cloudroom/*", localOnly);
  app.get("/api/v1/cloudroom/threads/:id/teleport", context => {
    const id = context.req.param("id");
    const progress = teleportProgress(deps.db, id);
    const error = progress && progress.owner !== id && teleportFailure(deps.db, id, progress);
    return context.json(error ? { ...progress, phase: "error", error } : progress);
  });
  app.post("/api/v1/cloudroom/threads/:id/teleport", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    const body = z.object({ action: z.enum(["start", "cancel", "local", "copy", "move", "check"]).default("start"), model: z.string().min(1).optional(), reasoning: z.string().min(1).optional(), defer: z.boolean().optional() }).strict().parse(await context.req.json());
    const id = context.req.param("id");
    if (body.action === "cancel") {
      const cancelledDeferred = cancelPendingThreadTeleport(deps.db, id);
      if (cancelledDeferred && !teleportProgress(deps.db, id)) {
        return context.json({ id: "", owner: id, phase: "cancelled", completed: 0, total: 0, deferred: true }, 202);
      }
      await teleports(deps).cancel(id);
      return context.json(teleportProgress(deps.db, id), 202);
    }
    if (body.action === "local") {
      if (body.defer) return context.json(scheduleDeferredTeleportToLocal(deps, id), 202);
      return context.json(await teleportToLocal(deps, id));
    }
    if (body.action === "copy") return context.json(await copyToMac(deps, id));
    if (Boolean(body.model) !== Boolean(body.reasoning)) {
      throw new ApiError(400, "invalid_request", "Use model and reasoning together.");
    }
    const choice = body.model && body.reasoning ? { model: body.model, reasoning: body.reasoning } : undefined;
    if (body.action === "move") return context.json(await moveToSandbox(deps, id, choice), 202);
    if (body.action === "check") return context.json(await teleports(deps).check(id, choice));
    if (body.defer) return context.json(await requestDeferredTeleportToCloud(deps, id, choice), 202);
    return context.json(await teleports(deps).begin(id, choice), 202);
  });
  // `fresh`: the share menu opened, so a Cloud thread's share is read from the website; otherwise the local copy.
  app.get("/api/v1/cloudroom/threads/:id/share", async context => context.json(await threadShare(deps, context.req.param("id"), context.req.query("fresh") === "1")));
  app.post("/api/v1/cloudroom/threads/:id/share", async context => {
    const body = z.union([
      z.object({ action: z.enum(["save", "stop", ...SHARE_CLICKS]) }).strict(),
      z.object({ action: z.literal("auto-update"), enabled: z.boolean() }).strict(),
    ]).parse(await context.req.json());
    const id = context.req.param("id");
    if (body.action === "save") return context.json(await shareThread(deps, id));
    if (body.action === "auto-update") return context.json(await setShareAutoUpdate(deps, id, body.enabled));
    if (body.action === "stop") await stopSharing(deps, id);
    else await shareClicked(deps, id, body.action);
    return context.json(null);
  });
  // The Share menu's "The site" (docs/scopes/hosting-offering.md#share-menu).
  app.get("/api/v1/cloudroom/threads/:id/site", async context => context.json(await threadSite(deps, context.req.param("id"))));
  app.post("/api/v1/cloudroom/threads/:id/site", async context => {
    const input = z.object({ name: z.string().min(1).max(63), update: z.boolean() }).strict().parse(await context.req.json());
    return context.json(await publishThreadSite(deps, context.req.param("id"), input));
  });
  // The built-in browser's Publish button (docs/scopes/hosting-offering.md#publish-button).
  app.get("/api/v1/cloudroom/threads/:id/publish", context => context.json(publishState(deps, context.req.param("id"))));
  app.get("/api/v1/cloudroom/threads/:id/publishable", async context => context.json(await publishable(deps, context.req.param("id"), z.array(publishSchema.shape.url).min(1).max(10).parse(context.req.queries("url")))));
  app.post("/api/v1/cloudroom/threads/:id/publish", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    return context.json(startPublish(deps, context.req.param("id"), publishSchema.parse(await context.req.json())));
  });
  // The file preview's Save card (docs/scopes/storage-offering.md#save-card).
  app.get("/api/v1/cloudroom/threads/:id/save-file", async context => context.json(await saveState(deps, context.req.param("id"), savePathSchema.parse(context.req.query("path")))));
  app.post("/api/v1/cloudroom/threads/:id/save-file", async context => {
    const { path, move } = z.object({ path: savePathSchema, move: z.boolean().optional() }).strict().parse(await context.req.json());
    return context.json(startSave(deps, context.req.param("id"), path, move));
  });
  app.get("/api/v1/cloudroom/threads/:id/disk-use", async context => context.json(await cloudroom(deps).diskUse(context.req.param("id"))));
  app.get("/api/v1/cloudroom/threads/:id/movable-file", async context => context.json(await movableFile(deps, context.req.param("id"))));
  // Auto-saving uploaded chat attachments to Cloud Storage (docs/scopes/storage-offering.md#auto-save-uploads).
  app.post("/api/v1/cloudroom/save-attachments", async context => context.json(startSaveAttachments(deps, await context.req.json())));
  app.get("/api/v1/cloudroom/save-attachments/:id", context => context.json(saveAttachmentsState(context.req.param("id"))));
  // A file too big to attach, on its way to cloud storage (docs/scopes/storage-offering.md#too-big-to-attach).
  app.post("/api/v1/cloudroom/stored-files", async context => context.json(await startStoredFile(deps, await context.req.json())));
  app.put("/api/v1/cloudroom/stored-files/:id", async context => {
    const at = z.coerce.number().int().nonnegative().parse(context.req.query("at")), part = context.req.raw.body;
    if (!part) return context.json({ message: "This part is empty." }, 400);
    await sendStoredFilePart(deps, context.req.param("id"), at, part);
    return context.body(null, 204);
  });
  // The relay's signal that the account's Cloud threads changed, or the connect plugin after its tunnel came up or went
  // down (#237). The relay strips this header from visitors' requests; a forged one only makes the app list, every 5 s.
  app.post("/api/v1/cloudroom/threads-changed", async context => {
    if (context.req.header("x-cloudroom-relay") !== "threads") return context.json({ message: "Not found" }, 404);
    const { tunnel } = z.object({ tunnel: z.boolean().optional() }).catch({}).parse(await context.req.json().catch(() => ({})));
    cloudroom(deps).sandboxes.recheckReach();
    cloudroom(deps).sync.changed(tunnel);
    return context.json(null, 202);
  });
  // The relay's signal that a new phone or other Mac just signed in over Connect. The relay strips this header from visitors.
  app.post("/api/v1/cloudroom/connect/session-connected", async context => {
    if (context.req.header("x-cloudroom-relay") !== "session-connected") return context.json({ message: "Not found" }, 404);
    const input = z.object({
      label: z.string().trim().min(1).max(64),
      kind: z.enum(["phone", "mac"]),
      at: z.number().int().positive(),
    }).strict().safeParse(await context.req.json().catch(() => null));
    if (!input.success) return context.json({ message: "Invalid event" }, 400);
    deps.hub.notifyPluginSignal("connect", "session-connected", input.data);
    return context.json(null, 202);
  });
  // The Archive dialog asks before it stops working children (#237, App 8): their real state, read once.
  app.get("/api/v1/cloudroom/threads/:id/running", async context => {
    const thread = getThread(deps.db, context.req.param("id"));
    if (!thread) return context.json({ message: "Thread not found" }, 404);
    const cloud = listThreadWithDescendants(deps, thread).filter((item) => item.executionTarget === "cloud" && !item.archivedAt && !item.deletedAt);
    const signal = AbortSignal.any([context.req.raw.signal, AbortSignal.timeout(8_000)]);
    return context.json({ running: await cloudroom(deps).runningInCloud(cloud.map(item => item.id), signal) });
  });
  app.get("/api/v1/cloudroom/connect", async context => context.json(await connectAccount(deps)));
  app.post("/api/v1/cloudroom/connect", async context => {
    if (getGateAuthKind(context) !== null) return context.json({ message: `Register from the ${COMPUTER}, not remotely.` }, 403);
    return context.json(await registerConnect(deps));
  });
  app.post("/api/v1/cloudroom/shares/continue", async context => {
    const { link } = z.object({ link: z.string().trim().min(1).max(500) }).strict().parse(await context.req.json());
    return context.json(await continueShare(deps, link));
  });
  app.post("/api/v1/cloudroom/threads/:id/open-file", async context => {
    const input = z.object({ path: z.string().regex(/^\/[^\0]*$/).max(4096) }).strict().parse(await context.req.json());
    return context.json(await openOnMac(deps, context.req.param("id"), input.path));
  });
  app.post("/api/v1/cloudroom/import/bb", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    const input = z.object({ hostId: z.string().min(1) }).strict().parse(await context.req.json());
    return context.json(await importRoomThreads(deps, input.hostId));
  });
  app.get("/api/v1/cloudroom/import/sessions", async context => {
    if (context.req.header("Accept") === "application/x-ndjson") {
      context.header("Content-Type", "application/x-ndjson; charset=utf-8");
      context.header("Cache-Control", "no-store");
      return stream(context, async output => {
        const send = (batch: NativeSessionBatch) => output.writeln(JSON.stringify(batch));
        await findSessions(deps, claudeHome(), {
          signal: context.req.raw.signal,
          report: (harness, chats, error) => void send({ harness, sessions: chats.map(({ id, updatedAt }) => ({ id, updatedAt })), error }),
        });
        await send({ conductorApp: conductorAppFound() });
      });
    }
    const left: LeftOut = { skipped: [], leftOut: [] };
    const sessions = await listNativeSessions(deps, context.req.query("claudeConfigDir") || undefined, left);
    return context.json({ sessions, ...left, conductorApp: conductorAppFound() });
  });
  app.post("/api/v1/cloudroom/import/sessions", async context => {
    const input = z.object({
      hostId: z.string().min(1),
      sessions: z.array(z.object({ harness: z.enum(["claude-code", "codex", "pi", "acp-hermes-agent", "acp-antigravity", "acp-opencode", "acp-cursor", "acp-grok", "t3code", "conductor"]), id: z.string().min(1) }).strict()).min(1).max(2000),
      claudeConfigDir: z.string().min(1).max(4096).optional(),
      allOrNothing: z.boolean().optional(),
    }).strict().parse(await context.req.json());
    return context.json(await importNativeSessions(deps, input.hostId, input.sessions, input.claudeConfigDir, input.allOrNothing));
  });
  app.post("/api/v1/cloudroom/import/conductor-export", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    const input = z.object({ path: z.string().min(1).max(4096), hostId: z.string().min(1).optional() }).strict().parse(await context.req.json());
    try {
      return context.json(input.hostId ? await importConductorExport(deps, input.hostId, input.path) : { sessions: await listConductorExport(deps, input.path) });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, "conductor_export", error instanceof Error ? error.message : String(error));
    }
  });
  app.get("/api/v1/cloudroom/export", context => context.json({ threads: exportableChats(deps) }));
  app.post("/api/v1/cloudroom/export", async context => {
    const input = z.object({
      scope: z.enum(["all", "local", "cloud"]),
      days: z.number().int().positive().nullable(),
      format: z.enum(["markdown", "json"]),
    }).strict().parse(await context.req.json());
    return context.json(await exportChats(deps, input));
  });
  app.get("/api/v1/cloudroom/setup/export", async (context) => {
    return context.json(await exportSetupBundle(deps, plugins, catalog));
  });
  app.post("/api/v1/cloudroom/setup/share", async (context) => {
    const input = z.object({ action: z.enum(["save", "get", "stop"]), rotate: z.boolean().optional() }).strict().parse(await context.req.json());
    return context.json({ share: await shareSetupBundle(deps, plugins, catalog, input.action, { rotate: input.rotate }) });
  });
  app.post("/api/v1/cloudroom/setup/preview", async (context) => {
    const parsed = setupApplyBodySchema.parse(await context.req.json());
    return context.json(summarizeSetupBundle(parsed.bundle, { author: parsed.author, source: parsed.source }));
  });
  app.post("/api/v1/cloudroom/setup/apply", async (context) => {
    assertHumanClick(context);
    return context.json(await applySetupBundle(deps, plugins, catalog, await context.req.json()));
  });
  app.post("/api/v1/cloudroom/account/project", async (context) => {
    const input = z.object({ projectId: z.string().min(1) }).strict().parse(await context.req.json());
    await cloudroom(deps).selectOnboardingProject(input.projectId);
    void cloudroom(deps).warmSandbox(input.projectId).catch(() => {});
    return context.json({ ok: true });
  });
  app.get("/api/v1/cloudroom/account", async (context) => context.json(await cloudroomAccount(deps).status()));
  app.post("/api/v1/cloudroom/account/activity", async (context) => {
    z.object({}).strict().parse(await context.req.json());
    await cloudroom(deps).noteActivity();
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/refresh-usage", async (context) => {
    z.object({}).strict().parse(await context.req.json());
    await cloudroom(deps).sandboxes.refreshUsageNow();
    return context.json({ ok: true });
  });
  app.get("/api/v1/cloudroom/activation", async (context) => context.json(await activation(deps, plugins)));
  app.post("/api/v1/cloudroom/activation", async (context) => {
    const body = await context.req.json().catch(() => null);
    const parsed = z.object({ step: z.enum(ACTIVATION_STEPS), action: z.enum(["clicked", "hidden"]).default("clicked") }).strict().safeParse(body);
    if (!parsed.success) throw new ApiError(400, "invalid_activation_step", "Invalid checklist step.");
    deps.telemetry.capture({ name: "activation_step", properties: parsed.data });
    const hides = parsed.data.action === "hidden" ? await recordChecklistHide(deps).catch(() => null) : null;
    return context.json({ ok: true, hides });
  });
  app.get("/api/v1/cloudroom/ghost-chats", async (context) => {
    const { hostId, closed, turn } = z.object({ hostId: z.string().min(1), closed: z.string(), turn: z.enum(["true", "false"]) }).parse(context.req.query());
    requireThisComputer(deps, hostId);
    return context.json(await ghostOffer(deps, { hostId, closed: closed.split(","), turn: turn === "true" }));
  });
  app.post("/api/v1/cloudroom/ghost-chats", async (context) => {
    const properties = z.object({ ask: z.enum(GHOST_ASKS), action: z.enum(GHOST_ACTIONS), agent: z.enum(GHOST_AGENTS).optional() }).strict().parse(await context.req.json());
    deps.telemetry.capture({ name: "ghost_chats", properties });
    return context.json({ ok: true });
  });
  app.get("/api/v1/cloudroom/time-in-app", async (context) => {
    return context.json(await timeInApp(deps));
  });
  app.post("/api/v1/cloudroom/time-in-app", async (context) => {
    z.object({}).strict().parse(await context.req.json());
    await noteActiveMinute(deps);
    return context.json({ ok: true });
  });
  // Monthly & Yearly Wrapped (docs/scopes/wrapped.md): GET works out one month (`YYYY-MM`) or year (`YYYY`), POST counts a click.
  const wrappedMonth = z.string().regex(/^\d{4}(?:-(0[1-9]|1[0-2]))?$/);
  app.get("/api/v1/cloudroom/wrapped", async (context) => {
    const query = z.object({ month: wrappedMonth, utcOffsetMinutes: z.coerce.number().int().min(-840).max(840), monthEnd: z.coerce.number().int().optional() }).parse(context.req.query());
    return context.json(await readWrapped(deps, query));
  });
  app.post("/api/v1/cloudroom/wrapped", async (context) => {
    const input = z.object({ month: wrappedMonth, action: z.enum(WRAPPED_ACTIONS) }).strict().parse(await context.req.json());
    deps.telemetry.capture({ name: "wrapped", properties: input });
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/wrapped/share", async (context) => {
    const input = z.object({ month: wrappedMonth, image: z.string().min(100).max(2_100_000), slide: z.number().int().min(1).max(4).optional(), ref: z.string().max(256).nullable().optional() }).strict().parse(await context.req.json());
    return context.json({ url: await cloudroom(deps).sandboxes.wrappedShare(input) });
  });
  // `?fresh=1` reads the website again (at most every 30 s): a strike is saved seconds after the turn that caused it.
  app.get("/api/v1/cloudroom/popups", async (context) => {
    const state = await popupState(deps, context.req.query("fresh") === "1");
    if (!state) return context.json(null);
    // The Director trial (docs/scopes/director.md#trial): switch it on once, after plugins finished starting (a
    // switch-on during startup can be lost). Its tour then asks the user to turn it on. A failed try runs again.
    if (!directorTrialStarting && state.directorTrial && directorTrialOpen(deps)) {
      directorTrialStarting = true;
      void deps.providerRegistry.whenRegistrationsSettled().then(() => plugins.setEnabled(DIRECTOR_PLUGIN_ID, true))
        .catch((error: unknown) => deps.logger.warn({ error }, "Director trial: could not switch the Director on"))
        .finally(() => { directorTrialStarting = false; });
    }
    const { releases, ...answers } = state;
    const hideEarlyFree = state.planLoops?.mode === "free" && state.planLoops.day < 3 && !(await freePlanLoopsReady(deps));
    return context.json({ ...answers, ...(hideEarlyFree ? { planLoops: null } : {}), releaseNotes: await releaseNotes(deps, releases ?? []), cardsLeft: cardsLeft(state), byHand: startsAgentsByHand(deps.db, await importedThreadIds(deps)) });
  });
  // "I understand" on the first-strike banner and on a warning from the team, and dismissal of the Cloud-to-Local handoff band (docs/scopes/uncensored.md).
  app.post("/api/v1/cloudroom/strike", async (context) => context.json({ ok: await confirmStrike(deps).catch(() => false) }));
  app.post("/api/v1/cloudroom/manual-warning", async (context) => {
    const { id } = z.object({ id: z.string().min(1).max(80) }).strict().parse(await context.req.json());
    return context.json({ ok: await confirmManualWarning(deps, id).catch(() => false) });
  });
  app.post("/api/v1/cloudroom/local-handoff", async (context) => context.json({ ok: await confirmLocalHandoff(deps).catch(() => false) }));
  // The user closed "New in v222", or read it and moved on (docs/scopes/release-notes.md).
  app.post("/api/v1/cloudroom/release-notes", async (context) => {
    await saveReleaseNotesSeen(deps);
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/popups", async (context) => {
    const input = z.object({ popup: z.enum(POPUPS), event: z.enum(["shown", "closed"]), detail: z.enum(POPUP_DETAILS).optional() }).strict().parse(await context.req.json());
    return context.json({ ok: await recordPopup(deps, input.popup, input.event, input.detail) });
  });
  app.post("/api/v1/cloudroom/plan-loops", async (context) => {
    const input = z.object({ event: z.enum(["enabled", "skipped"]) }).strict().parse(await context.req.json());
    return context.json({ ok: await recordPlanLoops(deps, input.event) });
  });
  // The cards at the top right (docs/scopes/corner-cards.md): claims a showing, or saves the user's answer.
  app.post("/api/v1/cloudroom/corner", async (context) => {
    const input = z.object({ card: z.enum(CORNER_CARDS), key: z.string().max(80), event: z.enum(["shown", ...CORNER_ANSWERS]), variant: z.string().regex(/^[a-z0-9_-]{1,24}$/).optional() })
      .strict().parse(await context.req.json());
    return context.json({ ok: await recordCorner(deps, input.card, input.key, input.event, input.variant) });
  });
  // The call ticket at the top right (docs/scopes/calls.md#the-ticket-in-the-app): null when the account is owed none.
  app.get("/api/v1/cloudroom/call-ticket", async (context) => context.json({ ticket: await callTicket(deps) }));
  // The friend invite ticket above the sidebar's credits (docs/scopes/invites.md): what it pays, then the link to copy.
  app.get("/api/v1/cloudroom/invite", async (context) => context.json({ ticket: await inviteTicket(deps) }));
  app.post("/api/v1/cloudroom/invite", async (context) => {
    z.object({}).strict().parse(await context.req.json());
    try { return context.json({ url: await cloudroom(deps).sandboxes.inviteLink() }); }
    catch (error) { referralsRouteError(error); }
  });
  // The rotating Loops discovery card at the top right (docs/scopes/corner-cards.md).
  app.get("/api/v1/cloudroom/loop-card", async (context) => context.json(await loopCard(deps, plugins)));
  app.get("/api/v1/cloudroom/star-prompt", async (context) => context.json(await starPrompt(deps)));
  app.post("/api/v1/cloudroom/star-prompt", async (context) => {
    z.object({}).strict().parse(await context.req.json());
    return context.json(await starRepo());
  });
  let desktopUpdate: { version: string; installAt: number | null; seenAt: number; install: boolean } | null = null;
  app.post("/api/v1/cloudroom/desktop-update", async (context) => {
    const input = z.object({ version: z.string().min(1).max(40), installAt: z.number().nullable() }).strict().parse(await context.req.json());
    const install = desktopUpdate?.version === input.version && desktopUpdate.install;
    desktopUpdate = { ...input, seenAt: Date.now(), install };
    return context.json({ install });
  });
  app.get("/api/v1/cloudroom/desktop-update", (context) =>
    context.json(desktopUpdate && Date.now() - desktopUpdate.seenAt < 60_000
      ? { version: desktopUpdate.version, installAt: desktopUpdate.installAt, installing: desktopUpdate.install }
      : null));
  app.post("/api/v1/cloudroom/desktop-update/install", async (context) => {
    z.object({}).strict().parse(await context.req.json());
    if (!desktopUpdate) throw new ApiError(409, "no_desktop_update", "No downloaded update to install.");
    desktopUpdate.install = true;
    return context.json({ ok: true }, 202);
  });
  app.post("/api/v1/cloudroom/setup-step", async (context) => {
    const parsed = z.object({ step: z.enum(SETUP_STEPS), action: z.enum(SETUP_ACTIONS), detail: z.enum(SETUP_DETAILS).nullable().default(null), agents: z.array(z.enum(SETUP_AGENTS)).max(SETUP_AGENTS.length).optional() }).strict().safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_setup_step", "Invalid setup step.");
    const { agents, ...step } = parsed.data;
    const choices = step.step === "agent" && step.action === "done" ? { copy_logins: await copyLogins(deps), mac_access: await macAccess(deps) } : {};
    deps.telemetry.capture({ name: "setup_step", properties: { ...step, ...(agents ? { agents: agents.join(",") } : {}), ...choices, seconds_since_first_launch: secondsSinceFirstLaunch() } });
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/pi-setup", async (context) => {
    const parsed = piSetupEventSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_pi_setup", "Invalid Pi setup event.");
    deps.telemetry.capture({ name: "pi_setup", properties: parsed.data });
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/settings-search-miss", async (context) => {
    const parsed = z.object({ query: z.string().max(200) }).strict().safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_settings_search", "Invalid settings search.");
    const query = parsed.data.query.trim().toLowerCase().replace(/\s+/g, " ");
    if (SAFE_SETTINGS_SEARCH.test(query)) deps.telemetry.capture({ name: "settings_search_no_results", properties: { query } });
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/bug-report-clicked", (context) => {
    deps.telemetry.capture({ name: "bug_report_clicked" });
    return context.json({ ok: true });
  });
  const viewedUpgradePrompts = new Set<string>();
  app.post("/api/v1/cloudroom/upgrade-prompt", async (context) => {
    const parsed = z.object({ where: z.enum(UPGRADE_PROMPTS), action: z.enum(["viewed", "clicked"]), detail: z.enum(UPGRADE_PROMPT_DETAILS).optional() }).strict().safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_upgrade_prompt", "Invalid upgrade prompt.");
    const key = parsed.data.detail ? `${parsed.data.where}:${parsed.data.detail}` : parsed.data.where;
    if (parsed.data.action === "clicked" || !viewedUpgradePrompts.has(key)) {
      if (parsed.data.action === "viewed") viewedUpgradePrompts.add(key);
      deps.telemetry.capture({ name: "upgrade_prompt", properties: parsed.data });
    }
    return context.json({ ok: true });
  });
  const viewedLimitCards = new Set<string>();
  app.post("/api/v1/cloudroom/limit-card", async (context) => {
    const parsed = z.object({
      key: z.string().min(1).max(200),
      provider: z.string().min(1).max(100),
      execution: z.enum(["local", "cloud_sandbox"]),
      can_switch_account: z.boolean(),
      other_agents: z.number().int().min(0).max(100),
    }).strict().safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_limit_card", "Invalid limit card.");
    const { key, ...properties } = parsed.data;
    if (!viewedLimitCards.has(key)) {
      if (viewedLimitCards.size >= 1_000) viewedLimitCards.clear();
      viewedLimitCards.add(key);
      deps.telemetry.capture({ name: "limit_card", properties });
    }
    return context.json({ ok: true });
  });
  const sentCloudChoices = new Set<string>();
  app.post("/api/v1/cloudroom/cloud-choice", async (context) => {
    const parsed = z.object({ action: z.enum(CLOUD_CHOICE_ACTIONS), reason: z.enum(CLOUD_CHOICE_REASONS).nullable() }).strict().safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_cloud_choice", "Invalid cloud choice.");
    const key = `${parsed.data.action}:${parsed.data.reason}`;
    if (parsed.data.action === "picked_local" || parsed.data.action === "switched_agent" || !sentCloudChoices.has(key)) {
      sentCloudChoices.add(key);
      deps.telemetry.capture({ name: "cloud_choice", properties: parsed.data });
    }
    return context.json({ ok: true });
  });
  const featureUsageSchema = z.object({
    execution: z.enum(FEATURE_USAGE_EXECUTIONS),
    counts: z.partialRecord(z.enum(FEATURE_USAGE_KEYS), z.number().int().min(1).max(10_000)),
  }).strict();
  app.post("/api/v1/cloudroom/feature-usage", async (context) => {
    const parsed = featureUsageSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_feature_usage", "Invalid feature usage.");
    deps.telemetry.recordFeatureUsage(parsed.data.execution, parsed.data.counts);
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/voice-token", async (context) => {
    const parsed = z.object({ seconds: z.number().min(0), done: z.boolean(), problem: z.string().max(64).optional() }).safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_request", "Invalid live voice request.");
    // No live words is no error for the user: the recording is transcribed as before.
    return context.json(await cloudroom(deps).sandboxes.voiceToken(parsed.data).catch((error: unknown) => {
      if (error instanceof CloudroomError) throw new ApiError(502, "voice_token_unavailable", error.message);
      throw error;
    }));
  });
  app.post("/api/v1/cloudroom/bug-reports", async (context) => {
    const parsed = z.object({ message: z.string().trim().min(1).max(4000), threadId: z.string().min(1).max(200).optional(), rating: z.number().int().min(1).max(4).optional() }).strict().safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_request", "Feedback must be 1 to 4,000 characters. Send a longer report as several messages.");
    return context.json(await reportBug(deps, parsed.data));
  });
  const referralsRouteError = (error: unknown): never => {
    if (!(error instanceof CloudroomError)) throw error;
    const status = error.status ?? 503;
    throw new ApiError(status as ConstructorParameters<typeof ApiError>[0], error.code ?? "referrals_request", error.message);
  };
  app.get("/api/v1/cloudroom/account/referrals", async (context) => {
    try { return context.json(await cloudroom(deps).sandboxes.referrals("get")); }
    catch (error) { referralsRouteError(error); }
  });
  app.get("/api/v1/cloudroom/account/usage-wave", async (context) => context.json({ wave: await cloudroom(deps).sandboxes.usageWave() }));
  app.get("/api/v1/cloudroom/account/usage", async (context) => context.json(await cloudroom(deps).sandboxes.usageView(context.req.query("view"))));
  app.get("/api/v1/cloudroom/threads/:id/credits", async (context) => context.json(await threadCredits(deps, context.req.param("id"))));
  app.post("/api/v1/cloudroom/account/referrals", async (context) => {
    z.object({}).strict().parse(await context.req.json());
    try { return context.json(await cloudroom(deps).sandboxes.referrals("create")); }
    catch (error) { referralsRouteError(error); }
  });
  const leaderboardRouteError = (error: unknown): never => {
    if (!(error instanceof CloudroomError)) throw error;
    throw new ApiError((error.status ?? 503) as ConstructorParameters<typeof ApiError>[0], error.code ?? "leaderboard_request", error.message);
  };
  app.get("/api/v1/cloudroom/account/leaderboard", async (context) => {
    const raw = context.req.query("range");
    const range = raw === "week" || raw === "month" ? raw : "day";
    try { return context.json(await cloudroom(deps).sandboxes.leaderboard(range)); }
    catch (error) { leaderboardRouteError(error); }
  });
  app.post("/api/v1/cloudroom/account/leaderboard/visibility", async (context) => {
    const body = z.object({ public: z.boolean() }).strict().parse(await context.req.json());
    try { return context.json(await cloudroom(deps).sandboxes.setLeaderboardVisibility(body.public)); }
    catch (error) { leaderboardRouteError(error); }
  });
  app.post("/api/v1/cloudroom/account/more-usage", async (context) => {
    z.object({}).strict().parse(await context.req.json());
    return context.json(await cloudroom(deps).sandboxes.requestMoreUsage().catch((error: unknown) => {
      throw new ApiError(503, "cloud_usage_request", error instanceof Error ? error.message : String(error));
    }));
  });
  app.post("/api/v1/cloudroom/account/mac-access", async (context) => {
    const input = z.union([z.object({ level: z.enum(macAccessLevels) }).strict(), z.object({ enabled: z.boolean() }).strict()]).parse(await context.req.json());
    const level = "level" in input ? input.level : input.enabled ? "full" : "off";
    // Lowering Mac access is always fine. Raising it needs a click in the app or on a signed-in phone (ADR 0260).
    if (macAccessLevels.indexOf(level) > macAccessLevels.indexOf(await macAccess(deps) ?? "off")) assertHumanClick(context);
    await setMacAccess(deps, level);
    cloudroom(deps).applyMacAccess();
    return context.json({ ok: true });
  });
  // The website's own message (say, an invalid key) reaches the user instead of "Internal server error".
  const environment = (request: CloudEnvironmentRequest) => cloudroom(deps).sandboxes.environment(request).catch((error: unknown) => {
    throw new ApiError(error instanceof CloudroomError && error.status ? 400 : 503, "cloud_environment", error instanceof Error ? error.message : String(error));
  });
  // Cloud environment settings live on the website, so the app and the dashboard always show the same values.
  app.get("/api/v1/cloudroom/account/environment", async (context) => {
    const envId = context.req.query("envId") || undefined;
    return context.json(await environment({ action: "get", ...(envId ? { envId } : {}) }));
  });
  app.post("/api/v1/cloudroom/account/environment", async (context) => context.json(await environment(cloudEnvironmentRequestSchema.parse(await context.req.json()))));
  const autoDelete = <T>(work: Promise<T>) => work.catch((error: unknown) => {
    throw new ApiError(error instanceof CloudroomError && error.status ? 400 : 503, "cloud_auto_delete", error instanceof Error ? error.message : String(error));
  });
  app.get("/api/v1/cloudroom/account/auto-delete", async (context) => context.json(await autoDelete(readAutoDelete(deps))));
  app.post("/api/v1/cloudroom/account/auto-delete", async (context) => {
    const { days } = z.object({ days: autoDeleteDaysSchema }).strict().parse(await context.req.json());
    return context.json(await autoDelete(saveAutoDelete(deps, days)));
  });
  const threadAccess = (body: { action: "get" } | { action: "set" | "lower"; level: string }) => cloudroom(deps).sandboxes.threadAccess(body).then((value) => threadAccessSettingSchema.parse(value)).catch((error: unknown) => {
    if (error instanceof CloudroomError && error.code === HUMAN_CLICK_REQUIRED_CODE) throw new ApiError(403, HUMAN_CLICK_REQUIRED_CODE, error.message);
    throw new ApiError(error instanceof CloudroomError && error.status ? 400 : 503, "cloud_thread_access", error instanceof Error ? error.message : String(error));
  });
  app.get("/api/v1/cloudroom/account/thread-access", async (context) => context.json(await threadAccess({ action: "get" })));
  app.post("/api/v1/cloudroom/account/thread-access", async (context) => {
    const { level } = z.object({ level: threadAccessSchema }).strict().parse(await context.req.json());
    // Lowering is always fine. Raising lets Cloud agents read and message more threads, Local ones on this Mac too, so
    // it needs a click in the app or on a signed-in phone, as for Mac access (ADR 0260). Without one, the website saves
    // it only if that doesn't raise the level it holds, in the same write (`lower`), so it can't undo the user's change.
    // A separate action, so an older website refuses it instead of raising the level.
    return context.json(await threadAccess({ action: isHumanClick(context) ? "set" : "lower", level }));
  });
  // The user's own VPS (ADR 0319) lives on the website, which routes Cloud threads to it.
  const vps = (body: Parameters<ReturnType<typeof cloudroom>["sandboxes"]["vps"]>[0]) => cloudroom(deps).sandboxes.vps(body).catch((error: unknown) => {
    throw new ApiError(error instanceof CloudroomError && error.status ? 400 : 503, "cloud_vps", error instanceof Error ? error.message : String(error));
  });
  app.get("/api/v1/cloudroom/account/vps", async (context) => context.json(await vps({ action: "status" })));
  app.post("/api/v1/cloudroom/account/vps", async (context) => context.json(await vps(z.discriminatedUnion("action", [
    z.object({ action: z.enum(["code", "disconnect"]) }).strict(),
    z.object({ action: z.literal("settings"), useForCloud: z.boolean().optional(), fallback: z.boolean().optional() }).strict(),
  ]).parse(await context.req.json()))));
  // Cloud automations (ADR 0212): the website stores and runs them, so they keep running while this Mac is off.
  app.post("/api/v1/cloudroom/account/automations", async (context) => {
    const { cached, ...input } = z.object({ action: z.enum(["list", "create", "update", "run", "runs", "loop_keys", "history", "delete", "hook", "unhook", "events", "ack", "settings", "report", "reports", "averages", "experimental_agents"]), thread: z.string().min(1).max(64).optional(), project: z.string().min(1).max(64).optional(), cached: z.boolean().optional() }).passthrough().parse(await context.req.json());
    let body: Record<string, unknown> = input;
    // A fresh-thread loop made from a project needs no thread: this Mac sends the project's settings (ADR 20261101-004659).
    // From a Local thread, with no Cloud thread to re-prompt, it is made from that thread's project.
    const local = input.action === "create" && input.thread && !input.project ? getThread(deps.db, input.thread) : null;
    const project = input.project ?? (local && !isCloudThread(local) && !local.archivedAt && !local.deletedAt && input.new_thread !== false ? local.projectId : undefined);
    if (input.action === "create" && project && (!input.thread || !input.project && local && !isCloudThread(local))) {
      const { thread: _thread, ...rest } = input;
      const model = typeof rest.model === "string" ? rest.model : undefined;
      const names = typeof rest.secrets === "string" && rest.secrets !== "all" ? rest.secrets.split(",") : rest.secrets;
      const secrets = z.array(z.string().trim()).safeParse(names).data;
      body = { ...rest, project, settings: await projectLoopSettings(deps, project, cloudroom(deps).sandboxes.vpsConnected, model, secrets) };
    } else if (input.action === "reports") {
      // Loops → Review (ADR 0298): a Cloud loop run's report is found by the run's request, which started its thread's session.
      const ids = z.object({ runs: z.array(z.string()).max(300), threads: z.array(z.string()).max(300) }).parse(input);
      const requests = ids.threads.flatMap((id) => binding(deps.db, id)?.startRequestId ?? []).filter((request) => CLOUD_RUN.test(request));
      body = { action: "reports", runs: [...ids.runs, ...requests] };
    } else if (input.action === "create") {
      const thread = input.thread ? getThread(deps.db, input.thread) : null;
      if (!thread || !isCloudThread(thread) || thread.archivedAt || thread.deletedAt) throw new ApiError(400, "cloud_automation", "Cloud automations need an open Cloud thread.");
      const saved = binding(deps.db, thread.id);
      if (saved?.sessionId) body = { ...input, thread: sandboxThread(saved.coreUrl) ?? thread.id, session: saved.sessionId };
    } else if (input.action === "list" && input.thread) {
      // A shared-sandbox child's are filed under the sandbox's thread.
      body = { ...input, thread: sandboxThread(binding(deps.db, input.thread)?.coreUrl ?? "") ?? input.thread };
    }
    const { sandboxes } = cloudroom(deps);
    const home = input.computer || input.action === "list" || input.action === "create" ? await loopHome(deps, sandboxes) : null;
    if (input.computer) {
      if (!home) throw new ApiError(409, "cloud_automation", `Turn on computer access on this ${COMPUTER} first.`);
      body = { ...body, computer: home };
    }
    const answer = await sandboxes.automations(body, { cached: cached === true }).catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      throw new ApiError(status === 404 || status === 429 ? status : status ? 400 : 503, "cloud_automation", error instanceof Error ? error.message : String(error));
    });
    // Usage estimates: what loops with these names usually use, weighted here like every other token count.
    if (input.action === "averages") {
      const averages = (answer as { averages?: (CloudRun & { name: string; runs: number; accounts: number })[] } | null)?.averages ?? [];
      return context.json({ averages: averages.map((average) => ({ name: average.name, harness: average.harness, runs: average.runs, accounts: average.accounts, tokens: weightedRun(average) })) });
    }
    // A child's loop names the sandbox's root thread and the child's session; `session_thread_id` is that session's
    // thread here, so the sidebar marks the child (#1136). One read for the whole list.
    const { automation, automations: loops } = answer as { automation?: HomedLoop; automations?: HomedLoop[] };
    if (home) adoptLoops(deps, sandboxes, home, loops ?? (automation ? [automation] : []), input.action === "create");
    if (!loops?.length) return context.json(answer);
    const threads = sessionThreads(deps.db, [...new Set(loops.flatMap((loop) => loop.session_id ?? []))]);
    return context.json({
      ...(answer as object),
      automations: loops.map((loop) => {
        const thread = loop.session_id ? threads.get(loop.session_id) : undefined;
        const computer = { name: loop.computer?.name ?? null, here: home && loop.computer?.picker === home.picker };
        return { ...loop, computer, ...(thread ? { session_thread_id: thread } : {}) };
      }),
    });
  });
  // Loop usage estimates (docs/scopes/loops.md): tokens the Loops plugin's runs used, and all of the provider's.
  app.post("/api/v1/cloudroom/account/token-usage", async (context) => {
    const input = z.object({ providerId: z.string().min(1).max(100), threadIds: z.array(z.string().min(1).max(64)).max(500), threadsSince: z.number().int().nonnegative(), totalSince: z.number().int().nonnegative() }).parse(await context.req.json());
    const sandboxes = cloudroom(deps).sandboxes, account = await sandboxes.account().catch(() => null);
    const cloud = await recentCloudRuns(account && `${account.website} ${account.userId}`, () => sandboxes.automations({ action: "tokens", since: 0 }));
    return context.json(tokenUsageSince(deps.db, input, cloud));
  });
  app.post("/api/v1/cloudroom/account/snippets", async (context) => {
    if (getGateAuthKind(context) !== null) return context.json({ message: "Use the Snippets plugin on this device." }, 403);
    const body = z.record(z.string(), z.unknown()).parse(await context.req.json());
    // The website's 409 (the library changed) and 413 (too big) pass through, not as a 500 (#3791).
    return context.json(await cloudroom(deps).sandboxes.snippets(body).catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      throw new ApiError(status === 403 || status === 409 || status === 413 ? status : status ? 400 : 503, "cloud_snippets", error instanceof Error ? error.message : String(error));
    }) as Record<string, unknown>);
  });

  // Organizations (docs/scopes/organizations.md): the Organization plugin's requests, passed to the website as this account.
  const orgFailed = (error: unknown): never => {
    const status = error instanceof CloudroomError ? error.status : null;
    throw new ApiError(status === 403 || status === 404 || status === 409 ? status : status ? 400 : 503, "cloud_org", error instanceof Error ? error.message : String(error));
  };
  const org = (body: { action: string } & Record<string, unknown>) => cloudroom(deps).sandboxes.org(body).catch(orgFailed) as Promise<Record<string, unknown>>;
  const SETUP_CLICK = "Only an admin can change the team's setup script, with a click in the Cloudroom app.";
  app.post("/api/v1/cloudroom/account/org", async (context) => {
    const body = z.object({ action: z.string().min(1).max(40) }).passthrough().parse(await context.req.json());
    // Their own routes below take the click: answering the team's setup script, and an admin's edit of it.
    const change = body.action === "settings" ? (body.change as { action?: unknown; setup?: unknown } | undefined) : undefined;
    if (body.action === "script") assertUserClick(deps, context);
    if (change?.action === "environment" && typeof change.setup === "string") assertUserClick(deps, context, SETUP_CLICK);
    // Redact locally before cutting, so secrets near the 2,000-char boundary never split before leaving this computer.
    const outbound = body.action === "check" ? {
      ...body,
      ...(typeof body.title === "string" && { title: redactSecrets(body.title, []) }),
      ...(typeof body.first === "string" && { first: redactSecrets(body.first, []) }),
      ...(typeof body.reply === "string" && { reply: redactSecrets(body.reply, []).slice(0, 2_000) }),
    } : body;
    const readTeam = body.action === "state" ? teamStateReader(deps) : null;
    const reply = await org(outbound).catch(async (error: unknown) => {
      if (readTeam) await teamStateFailed(deps);
      throw error;
    });
    readTeam?.(reply);
    return context.json(reply);
  });
  // The team's setup script runs next to the user's logins and Mac, so only their own click approves it.
  app.post("/api/v1/cloudroom/account/team-script", async (context) => {
    assertUserClick(deps, context);
    const body = z.object({ id: z.string().min(1).max(64), approve: z.boolean() }).strict().parse(await context.req.json());
    return context.json(await cloudroom(deps).sandboxes.teamScript(body).catch(orgFailed) as Record<string, unknown>);
  });
  // An admin's edit of it, from Settings: it counts as their own yes, so it takes their click too.
  app.post("/api/v1/cloudroom/account/team-setup", async (context) => {
    assertUserClick(deps, context, SETUP_CLICK);
    const { setup } = z.object({ setup: z.string().max(20_000) }).strict().parse(await context.req.json());
    return context.json(await org({ action: "settings", change: { action: "environment", setup } }));
  });

  // Team API keys (docs/scopes/organizations.md#api-keys): only the user's own click shares or copies one, so no agent
  // reads a team's keys or hands them out. An agent can still read the list, which never holds a key.
  const teamKeyId = z.string().min(1).max(64), teamKeyTo = z.array(z.string().max(254)).max(500);
  const teamKeySchema = z.discriminatedUnion("op", [
    z.object({ op: z.literal("save"), name: z.string().max(200), value: z.string().max(10_000), to: teamKeyTo }).strict(),
    z.object({ op: z.literal("share"), id: teamKeyId, add: teamKeyTo, drop: teamKeyTo }).strict(),
    z.object({ op: z.enum(["remove", "copy"]), id: teamKeyId }).strict(),
  ]);
  app.post("/api/v1/cloudroom/account/team-key", async (context) => {
    assertUserClick(deps, context, "Only the user can share or copy a team API key, with a click in the Cloudroom app.");
    return context.json(await cloudroom(deps).sandboxes.teamKey(teamKeySchema.parse(await context.req.json())).catch(orgFailed) as Record<string, unknown>);
  });

  // Connectors (docs/scopes/connectors.md): cloud-native MCP auth & tool gateway. Tokens never leave the website.
  app.post("/api/v1/cloudroom/account/connectors", async (context) => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    const body = z.object({ action: z.string().min(1).max(40) }).passthrough().parse(await context.req.json());
    const timeoutMs = body.action === "call" ? 55_000 : 30_000;
    const reply = await cloudroom(deps).sandboxes.connectors(body, timeoutMs, context.req.raw.signal).catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      const mapped = status === 401 || status === 403 || status === 404 || status === 409 || status === 502 ? status : status ? 400 : 503;
      throw new ApiError(mapped, "cloud_connectors", error instanceof Error ? error.message : String(error));
    });
    if (body.action === "add" || body.action === "remove" || body.action === "refresh" || body.action === "startOAuth" || body.action === "list") {
      invalidateConnectorNamesCache();
    }
    return context.json(reply as Record<string, unknown>);
  });
  // Publishing a plugin for everyone (docs/scopes/plugins.md): the folder is packed here, and the website stores it as this account.
  app.post("/api/v1/cloudroom/account/plugins", async (context) => {
    if (getGateAuthKind(context) !== null) return context.json({ message: `Publish plugins from the ${COMPUTER}, not remotely.` }, 403);
    const body = z.union([z.object({ action: z.literal("publish"), path: z.string().min(1) }), z.object({ action: z.literal("hide"), id: z.string().min(1).max(100) })]).parse(await context.req.json());
    const sandboxes = cloudroom(deps).sandboxes;
    if (!(await sandboxes.account())) throw new ApiError(401, "cloud_plugins", "Sign in to Cloudroom to publish plugins.");
    let request: Record<string, unknown> = body;
    if (body.action === "publish") {
      const tarball = await packPlugin(body.path);
      if (tarball.length > 3 * 1024 * 1024) throw new ApiError(400, "cloud_plugins", "A published plugin must be under 3 MB packed. Keep node_modules and other large files out of it with .gitignore.");
      request = { action: "publish", tarball: tarball.toString("base64") };
    }
    return context.json(await sandboxes.plugins(request).catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      throw new ApiError(status === 403 || status === 404 || status === 409 ? status : status ? 400 : 503, "cloud_plugins", error instanceof Error ? error.message : String(error));
    }) as Record<string, unknown>);
  });
  // Shared projects (docs/scopes/shared-projects.md): the Shared projects plugin's requests, passed to the website as this account.
  app.post("/api/v1/cloudroom/account/project-shares", async (context) => {
    const body = z.object({ action: z.string().min(1).max(40) }).passthrough().parse(await context.req.json());
    return context.json(await cloudroom(deps).sandboxes.projectShares(body).catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      throw new ApiError(status === 403 || status === 404 || status === 409 ? status : status ? 400 : 503, "cloud_project_shares", error instanceof Error ? error.message : String(error));
    }) as Record<string, unknown>);
  });
  // Phone push (ADR 20261119-190200): the push-notifications plugin's Local-thread notifications, sent to the website,
  // whether the account has any (`phones`), and Connect's "Sign out all phones" (`forget`).
  // Only this computer's own plugin: a remote host or phone must not send the owner's phones words of its own.
  app.post("/api/v1/cloudroom/account/push", async (context) => {
    if (getGateAuthKind(context) !== null) return context.json({ message: "Only this computer sends its phone notifications." }, 403);
    const body = z.union([
      z.object({ request_id: z.string().min(1).max(64), thread: z.string().min(1).max(64), kind: z.enum(["finished", "error", "question"]), title: z.string().max(200).optional(), text: z.string().max(400).optional() }).strict(),
      z.object({ action: z.enum(["forget", "phones"]) }).strict(),
    ]).parse(await context.req.json());
    // Signed out answers 401 like its sibling routes, not an unhandled 500 in the log (#4582).
    return context.json(await cloudroom(deps).sandboxes.push(body).catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      throw new ApiError(status === 401 || status === 403 ? status : status ? 400 : 503, "cloud_push", error instanceof Error ? error.message : String(error));
    }) as Record<string, unknown>);
  });

  // The notification a quiet paying customer gets, for the push-notifications plugin (quiet-nudge.ts), and its click.
  app.post("/api/v1/cloudroom/account/quiet-nudge", async (context) => {
    if (getGateAuthKind(context) !== null) return context.json({ message: "Only this computer asks for its notifications." }, 403);
    const { opened } = z.object({ opened: z.literal(true).optional() }).strict().parse(await context.req.json());
    const nudge = await (opened ? quietNudgeOpened(deps).then(() => null) : quietNudge(deps, plugins)).catch((error: unknown) => {
      deps.logger.debug({ error }, "Quiet notification failed");
      return null;
    });
    return context.json({ nudge });
  });

  // The Director's lessons, settings, and Cloud state (docs/scopes/director.md): passed to the website as this account.
  app.post("/api/v1/cloudroom/account/director", async (context) => {
    if (getGateAuthKind(context) !== null) return context.json({ message: "Use the Director plugin on this device." }, 403);
    const body = z.object({ action: z.enum(["read", "teach", "sync", "claim_ping", "save_scan", "match"]) }).passthrough().parse(await context.req.json());
    // Redact locally before taking the last 1,000 chars, so a password's label isn't cut off before leaving this computer.
    const outbound = body.action === "match" && typeof body.message === "string"
      ? { ...body, message: redactSecrets(body.message, []).slice(-1_000) }
      : body;
    return context.json(await cloudroom(deps).sandboxes.director(outbound).catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      throw new ApiError(status === 401 || status === 403 ? status : status ? 400 : 503, "cloud_director", error instanceof Error ? error.message : String(error));
    }) as Record<string, unknown>);
  });
  // GPUs and Macs (docs/scopes/gpus.md): the GPU plugin's `room-cli gpu` and `room-cli macos` steps, passed to the website as this account. Never
  // an approval: this server sends those itself, after a click on the card it shows (services/cloudroom/gpu.ts).
  app.post("/api/v1/cloudroom/account/gpu", async (context) => {
    const body = z.object({ argv: z.array(z.string().max(32_768)).max(200), thread: z.string().max(100).optional() }).strict().parse(await context.req.json());
    const service = cloudroom(deps);
    const reply = await service.sandboxes.gpu(body).catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      throw new ApiError(status === 403 || status === 404 || status === 409 ? status : status ? 400 : 503, "cloud_gpu", error instanceof Error ? error.message : String(error));
    }) as Record<string, unknown>;
    if (body.thread && reply.approval) service.gpuApprovals.show(body.thread, reply.approval);
    // A stop cancels a request that may still have its card open: close it now, not at the next minute's re-check.
    else if (body.thread && body.argv[body.argv[0] === "macos" ? 1 : 0] === "stop") void service.gpuApprovals.recheck(body.thread);
    if (typeof reply.output === "string" && reply.output.includes("refunded automatically")) {
      void service.sandboxes.refreshUsageNow().catch(() => {});
    }
    return context.json(reply);
  });
  // `room-cli deploy` (docs/scopes/hosting-offering.md) and `room-cli storage` (docs/scopes/storage-offering.md) from Local threads.
  for (const product of ["hosting", "storage"] as const) app.post(`/api/v1/cloudroom/account/${product}`, async (context) => {
    const body = z.object({ action: z.string().min(1).max(40), thread: z.string().max(100).optional() }).passthrough().parse(await context.req.json());
    const { thread, ...forward } = body;
    const reply = await hostingRequest<Record<string, unknown>>(deps, forward, product);
    if (body.action === "deploy-commit" && thread) {
      const site = hostedSiteSchema.safeParse(reply.site);
      if (site.success) {
        try { openHostedBrowserTab(deps.db, (id, revealTabId) => deps.hub.notifyThread(id, ["tabs-changed"], { revealTabId }), thread, site.data); } catch { /* best-effort */ }
      }
    }
    return context.json(reply);
  });
  // `room-cli decide` from Local threads and loops (docs/scopes/decide.md): the website checks the files and questions.
  app.post("/api/v1/cloudroom/account/decide", async (context) => {
    return context.json(await cloudroom(deps).sandboxes.decide(await context.req.json()).catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      throw new ApiError(status === 401 || status === 402 ? status : status ? 400 : 503, "cloud_decide", error instanceof Error ? error.message : String(error));
    }) as Record<string, unknown>);
  });
  // Cloudroom Agent (docs/scopes/cloudroom-agent.md): its plugin asks for a token that can only buy inference, signed
  // in as this account. The account's own sign-in never leaves this server.
  app.post("/api/v1/cloudroom/account/inference", async (context) => {
    return context.json(await cloudroom(deps).sandboxes.inference().catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      throw new ApiError(status === 401 || status === 403 ? status : 503, "cloud_inference", error instanceof Error ? error.message : String(error));
    }) as Record<string, unknown>);
  });
  // Uncensored harness (docs/scopes/uncensored.md): eligibility, one-time acceptance, and scoped token.
  app.post("/api/v1/cloudroom/account/uncensored", async (context) => {
    const parsed = z.object({ action: z.enum(["status", "accept", "refresh", "poll"]).optional() }).strict().safeParse(await context.req.json().catch(() => ({})));
    const action = parsed.success ? (parsed.data.action ?? "status") : "status";
    const result = await cloudroom(deps).sandboxes.uncensored(action === "poll" ? "status" : action).catch((error: unknown) => {
      const status = error instanceof CloudroomError ? error.status : null;
      throw new ApiError(status === 401 || status === 403 ? status : 503, "cloud_uncensored", error instanceof Error ? error.message : String(error));
    });
    if (getGateAuthKind(context) !== null) {
      const { token: _token, expiresAt: _expiresAt, baseUrl: _baseUrl, ...safe } = result;
      return context.json(safe);
    }
    return context.json(result);
  });
  // Import from this Mac: the list shows names only, and values go straight to the website.
  app.get("/api/v1/cloudroom/account/environment/mac", async (context) => context.json({ names: Object.keys(await macVariables()).sort() }));
  app.post("/api/v1/cloudroom/account/environment/mac", async (context) => {
    const { names, envId } = z.object({ names: z.array(z.string()).min(1).max(100), envId: z.string().nullable().optional() }).strict().parse(await context.req.json());
    const found = await macVariables();
    const variables = Object.fromEntries(names.flatMap(name => found[name] ? [[name, found[name]]] : []));
    if (!Object.keys(variables).length) throw new ApiError(404, "mac_variables_missing", `Those variables are no longer set in your shell on this ${COMPUTER}.`);
    return context.json(await environment({ action: "set", ...(envId ? { envId } : {}), variables }));
  });
  // Skills from this Mac that every new cloud thread gets. A change saves at once; the upload runs in the background.
  const skillList = async () => {
    const choice = await cloudSkills(deps);
    const inCloud = skillInCloud(choice);
    const skills = (await macSkills()).map(({ name, description }) => ({ name, description, cloud: inCloud(name) }));
    const service = cloudroom(deps);
    const { sandboxes } = service;
    const [copiedAt, me, devBlocked] = await Promise.all([
      sandboxes.configCopiedAt(),
      sandboxes.computerIdentity(),
      service.devProdSyncBlocked(),
    ]);
    return {
      auto: choice.auto,
      skills,
      issue: sandboxes.configIssue,
      leftOut: sandboxes.configLeftOut,
      copiedAt,
      owner: sandboxes.configOwner,
      computerId: me?.id ?? null,
      devBlocked,
    };
  };
  app.get("/api/v1/cloudroom/account/skills", async (context) => context.json(await skillList()));
  app.post("/api/v1/cloudroom/account/skills", async (context) => {
    if (await cloudroom(deps).devProdSyncBlocked()) {
      throw new ApiError(409, "cloud_skills_dev_blocked", "Dev builds don't sync skills to production cloudroom.dev. Point to a local website or set CLOUDROOM_DEV_SYNC=1.");
    }
    const input = z.union([
      z.object({ names: z.array(z.string().min(1)).min(1).max(1000), cloud: z.boolean() }).strict(),
      z.object({ auto: z.boolean() }).strict(),
      z.object({ claim: z.literal(true) }).strict(),
    ]).parse(await context.req.json());
    // One change at a time, so quick clicks never overwrite each other.
    await withCloudSkillChange(async () => {
      const choice = await cloudSkills(deps);
      if ("claim" in input) {
        const sandboxes = cloudroom(deps).sandboxes;
        const me = await sandboxes.computerIdentity();
        const wasOwner = Boolean(me && sandboxes.configOwner?.id === me.id);
        try {
          await sandboxes.copyMacConfig(skillInCloud(choice), true, true);
        } catch (error) {
          // If ownership already moved and the bundle uploaded (only a skipped-skill warning or awake push failed),
          // return 200 with skillList() so Settings reflects the new owner and displays `issue` cleanly.
          if (!wasOwner && me && sandboxes.configOwner?.id === me.id) return;
          const status = error instanceof CloudroomError && error.status ? 400 : 503;
          throw new ApiError(status, "cloud_skills_claim", error instanceof Error ? error.message : String(error));
        }
        return;
      }
      if ("auto" in input) {
        // Skills already on this Mac keep their place; only skills added later follow the new setting.
        const inCloud = skillInCloud(choice);
        for (const { name } of await macSkills()) choice.chosen[name] = inCloud(name);
        choice.auto = input.auto;
      } else for (const name of input.names) choice.chosen[name] = input.cloud;
      await setCloudSkills(deps, choice);
      if ("cloud" in input && input.cloud) void noteSkillDone(deps).catch(() => {});
      void cloudroom(deps).sandboxes.copyMacConfig(skillInCloud(choice), true).catch((error: unknown) => deps.logger.warn({ error }, "Skills could not be copied to cloud sandboxes"));
    });
    return context.json(await skillList());
  });
  // CLIs on this Mac that Cloudroom knows how to install in a sandbox. The app adds them to the setup script.
  app.get("/api/v1/cloudroom/account/clis", (context) => context.json({ clis: macClis() }));
  // MCP servers from this Mac. The Cloud environment answer says which are in the cloud; their keys go straight to the website.
  // `signIn` marks cloud servers that use OAuth: "needed" until the user signs in once for the cloud, then "done".
  app.get("/api/v1/cloudroom/account/mcp", async (context) => {
    const servers = await macMcpServers();
    const signIns = await cloudroom(deps).sandboxes.mcpSignIns(servers, context.req.query("envId") || null).catch((): Record<string, "needed" | "done"> => ({}));
    return context.json({ servers: servers.map(({ name, server }) => ({ name, macOnly: !server, ...(signIns[name] ? { signIn: signIns[name] } : {}) })) });
  });
  // The browser sign-in returns to this Mac; the tokens go straight to the website and never reach the app.
  app.post("/api/v1/cloudroom/account/mcp/sign-in", async (context) => {
    const { name } = z.object({ name: z.string().min(1) }).strict().parse(await context.req.json());
    const account = await cloudroom(deps).sandboxes.account();
    if (!account) throw new ApiError(409, "cloud_mcp", "Sign in to Cloudroom first.");
    const server = (await macMcpServers()).find(entry => entry.name === name)?.server ?? null;
    if (!isRemoteMcp(server)) throw new ApiError(400, "cloud_mcp", `${name} doesn't use a sign-in Cloudroom can do.`);
    const redirect = `${new URL(context.req.url).origin}/api/v1/cloudroom/account/mcp/callback`;
    return context.json({ url: await startMcpSignIn(name, server, redirect, account).catch((error: unknown) => {
      throw new ApiError(error instanceof CloudroomError && error.status ? 400 : 503, "cloud_mcp", error instanceof Error ? error.message : String(error));
    }) });
  });
  app.get("/api/v1/cloudroom/account/mcp/callback", async (context) => {
    const page = (link: ConnectLink, title: string, text: string) => context.html(connectPage({ peer: "app", link, title, text }));
    try {
      const sandboxes = cloudroom(deps).sandboxes;
      const { name, server, signIn, account } = await finishMcpSignIn(new URL(context.req.url).searchParams, await sandboxes.account());
      await sandboxes.saveMcpSignIn(name, server, signIn, account);
      return page("ok", `Signed in to ${name}`, "Claude Code cloud threads can use it from their next message. You can close this tab.");
    } catch (error) {
      deps.logger.warn({ error: error instanceof Error ? error.message : String(error) }, "Cloud MCP sign-in failed");
      return page("bad", "Sign-in didn't finish", `${error instanceof Error ? error.message : String(error)} Try again in Cloudroom.`);
    }
  });
  app.post("/api/v1/cloudroom/account/mcp", async (context) => {
    const { names, cloud, envId } = z.object({ names: z.array(z.string().min(1)).min(1).max(50), cloud: z.boolean(), envId: z.string().nullable().optional() }).strict().parse(await context.req.json());
    return context.json(await cloudroom(deps).sandboxes.setMacMcp(names, cloud, envId).catch((error: unknown) => {
      throw new ApiError(error instanceof CloudroomError && error.status ? 400 : 503, "cloud_mcp", error instanceof Error ? error.message : String(error));
    }));
  });
  app.post("/api/v1/cloudroom/account/copy-logins", async (context) => {
    const input = z.object({ enabled: z.boolean() }).strict().parse(await context.req.json());
    await setCopyLogins(deps, input.enabled);
    if (input.enabled) cloudroom(deps).resetSignInCopy();
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/deepapi-consent", async (context) => {
    const { thread, id } = z.object({ thread: z.string().min(1).max(100), id: z.string().uuid() }).strict().parse(await context.req.json());
    const approved = await cloudroom(deps).deepapiConsent(thread, id, context.req.raw.signal).catch(() => false);
    return context.json({ approved });
  });
  app.post("/api/v1/cloudroom/account/deepapi", async (context) => {
    const input = z.object({ enabled: z.boolean().optional(), capPercent: z.number().int().min(0).max(100).optional(), replace: z.literal(true).optional() }).strict().parse(await context.req.json());
    await cloudroom(deps).sandboxes.copyDeepapiKey(input.enabled, input.capPercent, input.replace);
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/vm/run", async (context) => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    const { threadId, ...input } = z.object({ command: z.string().min(1).max(65536), stdin: z.string().max(32 * 1024 * 1024).regex(/^(?:[0-9a-f]{2})*$/).optional(), cwd: z.string().min(1).max(4096).optional(), threadId: z.string().min(1).max(200).optional() }).strict().parse(await context.req.json());
    return context.json(await cloudroom(deps).runOnVm(input, threadId, context.req.raw.signal));
  });
  const claudeStatus = async () => withClaudeTokenRun(await cloudroom(deps).claudeAuth());
  app.get("/api/v1/cloudroom/account/claude", async context => context.json(await claudeStatus()));
  app.post("/api/v1/cloudroom/account/claude/setup-token", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app." }, problem.status);
    const { requestId } = z.object({ requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/) }).strict().parse(await context.req.json());
    // The token is written only to the Cloudroom sign-in this started under (#1924).
    const owner = await cloudroom(deps).loginOwner();
    await connectClaude(requestId, async token => cloudroom(deps).claudeAuth("token", requestId, token, await claudePlan(), false, owner), deps);
    return context.json(await claudeStatus());
  });
  // The Accounts plugin names the accounts a switch moves between, for the line it leaves in limited threads.
  const switchedSchema = z.object({ from: z.string().min(1).max(320), to: z.string().min(1).max(320) }).strict().optional();
  // The Accounts plugin saves the account in use as the Cloud login (ADR 0197).
  app.post("/api/v1/cloudroom/account/claude/token", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app." }, problem.status);
    const input = z.object({ requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), token: z.string().regex(/^sk-ant-oat[A-Za-z0-9_-]{20,}$/), plan: z.string().regex(/^[a-z_]{1,32}$/).optional(), follow: z.boolean().optional(), switched: switchedSchema }).strict().parse(await context.req.json());
    const undoSwitch = noteCloudAccountSwitch("claude-code", input.switched);
    const status = await cloudroom(deps).claudeAuth("token", input.requestId, input.token, input.plan, input.follow).catch((error: unknown) => {
      undoSwitch?.();
      throw error;
    });
    if (status.state !== "connected") undoSwitch?.();
    else cancelClaudeToken();
    cloudroom(deps).restartAwake("claude-code");
    return context.json(status);
  });
  app.post("/api/v1/cloudroom/account/claude/key", async context => {
    const parsed = z.object({ requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), apiKey: z.string().refine(isClaudeApiKey) }).strict().safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_claude_key", "Paste an Anthropic API key from the Claude Console. It starts with sk-ant-.");
    const status = await cloudroom(deps).claudeAuth("key", parsed.data.requestId, parsed.data.apiKey);
    if (status.state === "connected") cancelClaudeToken();
    return context.json(status);
  });
  for (const action of ["login", "cancel", "complete"] as const) {
    app.post(`/api/v1/cloudroom/account/claude/${action}`, async context => {
      const input = z.object({ requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), ...(action === "complete" ? { code: z.string().min(1).max(2048), state: z.string().min(1).max(512) } : {}) }).strict().parse(await context.req.json());
      if (action === "cancel" && (cancelClaudeToken(input.requestId) || hasLocalClaudeToken())) return context.json(await claudeStatus());
      if (action === "complete" && hasActiveClaudeTokenRun()) {
        const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
        if (problem) return context.json({ message: "Use the local Cloudroom app." }, problem.status);
        const code = String("code" in input ? input.code : "");
        const state = String("state" in input ? input.state : "");
        await submitClaudeTokenCode(code.includes("#") || !state ? code : `${code}#${state}`);
        return context.json(await claudeStatus());
      }
      return context.json(await cloudroom(deps).claudeAuth(action, input.requestId, "code" in input ? String(input.code) : undefined, "state" in input ? String(input.state) : undefined));
    });
  }
  app.get("/api/v1/cloudroom/account/cursor", async context => context.json(await cloudroom(deps).cursorAuth()));
  app.post("/api/v1/cloudroom/account/antigravity", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app." }, problem.status);
    const ticket = z.string().min(1).max(4096), requestId = z.string().uuid();
    const input = z.discriminatedUnion("action", [
      z.object({ action: z.literal("status") }).strict(),
      z.object({ action: z.literal("refresh") }).strict(),
      z.object({ action: z.literal("disconnect") }).strict(),
      z.object({ action: z.literal("begin"), requestId }).strict(),
      z.object({ action: z.literal("complete"), ticket, code: z.string().min(1).max(4096) }).strict(),
      z.object({ action: z.literal("cancel"), ticket }).strict(),
      z.object({ action: z.literal("key"), requestId, apiKey: z.string().min(1).max(4096) }).strict(),
      z.object({
        action: z.literal("sync"),
        oauth: z.record(z.string(), z.unknown()),
        catalog: z.string().max(32768).optional(),
        switched: switchedSchema,
      }).strict(),
    ]).safeParse(await context.req.json().catch(() => null));
    if (!input.success) throw new ApiError(400, "invalid_antigravity_auth", "Invalid Antigravity sign-in request.");
    if (input.data.action === "sync") {
      const { switched, ...payload } = input.data;
      noteCloudAccountSwitch("acp-antigravity", switched);
      const result = await cloudroom(deps).antigravityLogin(payload).catch((error: unknown) => {
        forgetCloudAccountSwitch("acp-antigravity");
        throw error;
      });
      if (!result.connected) forgetCloudAccountSwitch("acp-antigravity");
      return context.json(result);
    }
    return context.json(await cloudroom(deps).antigravityLogin(input.data));
  });
  for (const action of ["login", "cancel", "key"] as const) {
    app.post(`/api/v1/cloudroom/account/cursor/${action}`, async context => {
      const schema = z.object({ requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), ...(action === "key" ? { apiKey: z.string().min(1).max(4096).regex(/^[!-~]+$/) } : {}) }).strict();
      const parsed = schema.safeParse(await context.req.json().catch(() => null));
      if (!parsed.success) throw new ApiError(400, "invalid_cursor_auth", "Invalid Cursor account request.");
      const input = parsed.data;
      return context.json(await cloudroom(deps).cursorAuth(action, input.requestId, "apiKey" in input ? String(input.apiKey) : undefined));
    });
  }
  // The Accounts plugin's Cursor account in use becomes the Cloud login; `null` goes back to this computer's own login.
  app.post("/api/v1/cloudroom/account/cursor/account", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app." }, problem.status);
    const parsed = z.object({ requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), apiKey: z.string().min(1).max(4096).regex(/^[!-~]+$/).nullable(), follow: z.boolean().optional(), switched: switchedSchema }).strict().safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_cursor_auth", "Invalid Cursor account request.");
    noteCloudAccountSwitch("acp-cursor", parsed.data.switched);
    const status = await cloudroom(deps).cursorAccount(parsed.data.requestId, parsed.data.apiKey, parsed.data.follow).catch((error: unknown) => {
      forgetCloudAccountSwitch("acp-cursor");
      throw error;
    });
    if (status.state !== "connected") forgetCloudAccountSwitch("acp-cursor");
    return context.json(status);
  });
  app.post("/api/v1/cloudroom/account/pi/key", async context => {
    const parsed = z.object({ provider: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), apiKey: z.string().min(1).max(8192).regex(/^[!-~]+$/) }).strict().safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_pi_auth", "Invalid Pi key request.");
    return context.json(await cloudroom(deps).piApiKey(parsed.data.provider, parsed.data.apiKey));
  });
  app.get("/api/v1/cloudroom/account/codex", async context => context.json(await cloudroom(deps).codexAuth()));
  // Agents Cloud refused for their login, with the threads and loops waiting on each (the "disconnected in Cloud" banner).
  app.get("/api/v1/cloudroom/cloud-logins", async context => context.json({ issues: await cloudroom(deps).cloudLogins() }));
  // The Accounts plugin's Codex accounts (ADR 0195). Responses never hold tokens.
  app.post("/api/v1/cloudroom/account/codex-accounts", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app." }, problem.status);
    const id = z.string().min(1).max(100);
    const parsed = z.discriminatedUnion("action", [
      z.object({ action: z.enum(["list", "start"]) }).strict(),
      z.object({ action: z.literal("poll"), sessionId: id }).strict(),
      z.object({ action: z.literal("use"), id: id.nullable() }).strict(),
      z.object({ action: z.enum(["remove", "check"]), id }).strict(),
      z.object({ action: z.literal("rename"), id, name: z.string().max(60) }).strict(),
      z.object({ action: z.literal("move"), id, direction: z.enum(["up", "down"]) }).strict(),
    ]).safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_codex_accounts", "Invalid Codex accounts request.");
    const result = await cloudroom(deps).codexAccounts.request(parsed.data);
    // Adding or picking a Codex account connects Codex again (ADR 0327).
    if (parsed.data.action === "use" || (parsed.data.action === "poll" && (result as { status?: string }).status === "complete")) await markLogin(deps, "codex", null);
    return context.json(result);
  });
  for (const action of ["login", "cancel"] as const) {
    app.post(`/api/v1/cloudroom/account/codex/${action}`, async context => {
      const input = z.object({ requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/) }).strict().parse(await context.req.json());
      return context.json(await cloudroom(deps).codexAuth(action, input.requestId));
    });
  }
  const macCodexStatus = (run: ReturnType<typeof macCodexLogin>) =>
    !run ? { state: "idle" as const } : !run.done ? { state: "waiting" as const, installing_since: run.installingSince, verification_url: run.url } : run.error ? { state: "error" as const, message: run.error } : { state: "done" as const };
  app.post("/api/v1/cloudroom/mac/codex-login", async context => {
    await markLogin(deps, "codex", null);
    return context.json(macCodexStatus(startMacCodexLogin(deps)));
  });
  app.get("/api/v1/cloudroom/mac/codex-login", context => context.json(macCodexStatus(macCodexLogin())));
  app.delete("/api/v1/cloudroom/mac/codex-login", context => {
    cancelMacCodexLogin();
    return context.json({ state: "idle" as const });
  });
  app.get("/api/v1/cloudroom/mac/agents", async context => {
    const [agents, warnings] = await Promise.all([macSignedInAgents(), macAgentWarnings()]);
    return context.json({ agents, installed: macInstalledAgents(), warnings });
  });
  app.get("/api/v1/cloudroom/local-models", async context => context.json(await getLocalModelsSnapshot(deps)));
  app.get("/api/v1/cloudroom/local-models/downloads", context => context.json(localModelDownloads(deps)));
  app.post("/api/v1/cloudroom/local-models/download", async context => {
    const body = z.union([
      z.object({ action: z.literal("download"), modelId: z.string().min(1), engine: z.enum(["ollama", "lmstudio", "llamacpp"]).optional() }).strict(),
      z.object({ action: z.literal("cancel"), modelId: z.string().min(1).optional() }).strict(),
      z.object({ action: z.literal("ack"), modelId: z.string().min(1).optional() }).strict(),
      z.object({ action: z.literal("use"), modelId: z.string().min(1), detectedModelId: z.string().min(1), engine: z.enum(["ollama", "lmstudio", "llamacpp", "vllm", "mlx"]) }).strict(),
    ]).parse(await context.req.json());
    if (body.action === "cancel" || body.action === "ack") return context.json(removeLocalModelDownloads(deps, body.modelId));
    if (body.action === "use") return context.json(await useDetectedLocalModel(deps, { modelId: body.modelId, detectedModelId: body.detectedModelId, engine: body.engine }));
    return context.json(await startLocalModelDownload(deps, { modelId: body.modelId, ...(body.engine ? { engine: body.engine } : {}) }), 202);
  });
  app.post("/api/v1/cloudroom/mac/logins", async context => { await cloudroom(deps).copyLoginsNow(); return context.json({ ok: true }); });
  app.post("/api/v1/cloudroom/mac/hermes-login", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app." }, problem.status);
    const parsed = z.object({ provider: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), apiKey: z.string().regex(/^[\w.:-]{8,500}$/).optional() }).strict().safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "invalid_hermes_login", "That doesn't look like an API key.");
    await macHermesSignIn(parsed.data.provider, parsed.data.apiKey).catch((error: Error) => { throw new ApiError(400, "hermes_login", error.message); });
    return context.json({ ok: true });
  });
  app.get("/api/v1/cloudroom/account/github", async context => context.json(await githubAuth(deps)));
  app.post("/api/v1/cloudroom/account/github/mac", async context => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app." }, problem.status);
    const body = await context.req.json().catch(() => null);
    const parsed = z.object({ expectedLogin: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/).nullish() }).strict().safeParse(body);
    if (!parsed.success) throw new ApiError(400, "invalid_github_mac", "Invalid GitHub request.");
    return context.json(await copyMacGithub(deps, parsed.data.expectedLogin));
  });
  app.get("/api/v1/cloudroom/account/github/account", async context => context.json(await githubAccount(deps)));
  app.post("/api/v1/cloudroom/account/github/disconnect", async context => { await disconnectGithub(deps); return context.json({ ok: true }); });
  const agentId = (context: { req: { param: (name: string) => string | undefined } }) => z.string().min(1).max(100).parse(context.req.param("providerId"));
  app.post("/api/v1/cloudroom/account/agents/:providerId/disconnect", async context => {
    const { remove, macOnly } = z.object({ remove: z.boolean().default(false), macOnly: z.boolean().default(false) }).strict().parse(await context.req.json().catch(() => ({})));
    // `macOnly`: the Accounts page removes "This Mac" and keeps the added accounts.
    await (macOnly ? signOutMac(deps, agentId(context)) : disconnectAgent(deps, plugins, agentId(context), remove));
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/agents/:providerId/restore", async context => {
    await restoreAgent(deps, agentId(context));
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/previews/check", async context => { cloudroom(deps).retryPreviews(); await checkPreviewsNow(deps); return context.json({ ok: true }); });
  app.get("/api/v1/cloudroom/account/repo-suggestions", async context => context.json(await repoSuggestions(deps)));
  app.get("/api/v1/cloudroom/account/repo-suggestions/mac", async context => context.json(await macRepoSuggestions(deps)));
  app.post("/api/v1/cloudroom/account/project-suggestion", async context => {
    const input = z.object({ prompt: z.string().min(1).max(20_000), projectId: z.string().min(1) }).strict().parse(await context.req.json());
    const projectId = await projectSuggestion(deps, input.prompt, input.projectId).catch((error: unknown) => {
      deps.logger.debug({ error }, "Project suggestion failed");
      return null;
    });
    return context.json({ projectId });
  });
  app.post("/api/v1/cloudroom/account/gpu-offer", async context => {
    const input = z.object({ threadId: z.string().min(1).max(200), itemId: z.string().min(1).max(500), early: z.boolean() }).strict().parse(await context.req.json());
    const offer = await gpuOffer(deps, input).catch((error: unknown) => {
      deps.logger.debug({ error }, "GPU offer check failed");
      return null;
    });
    return context.json({ offer });
  });
  app.post("/api/v1/cloudroom/account/gpu-offer/accept", async context => {
    await acceptGpuOffer(deps, z.object({ threadId: z.string().min(1).max(200), itemId: z.string().min(1).max(500) }).strict().parse(await context.req.json()));
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/loop-offer", async context => {
    const { threadId, action } = z.object({ threadId: z.string().min(1).max(200), action: z.enum(["accepted", "dismissed"]).optional() }).strict().parse(await context.req.json());
    if (action) await answerLoopOffer(deps, threadId, action);
    return context.json({ offer: action ? null : await loopOffer(deps, plugins, threadId) });
  });
  app.post("/api/v1/cloudroom/account/memory-offer", async context => {
    assertUserClick(deps, context);
    const { threadId, action } = z.object({ threadId: z.string().min(1).max(200), action: z.enum(["accepted", "dismissed"]) }).strict().parse(await context.req.json());
    await answerMemoryOffer(deps.db, cloudroom(deps).sandboxes, threadId, action);
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/cpu-offer", async context => {
    const { threadId } = z.object({ threadId: z.string().min(1).max(200) }).strict().parse(await context.req.json());
    return context.json(await cpuOffer(deps, threadId).catch((error: unknown) => {
      deps.logger.debug({ error }, "CPU offer check failed");
      return {};
    }));
  });
  app.post("/api/v1/cloudroom/account/cpu-offer/answer", async context => {
    assertUserClick(deps, context);
    const { threadId, action } = z.object({ threadId: z.string().min(1).max(200), action: z.enum(["accepted", "dismissed"]) }).strict().parse(await context.req.json());
    await answerCpuOffer(deps, threadId, action);
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/more-disk", async context => {
    const { threadId, accept } = z.object({ threadId: z.string().min(1).max(200), accept: z.object({ add_gb: z.number(), disk_gb: z.number(), credits_per_day: z.number() }).strict().optional() }).strict().parse(await context.req.json());
    if (accept) assertUserClick(deps, context);
    return context.json(await cloudroom(deps).moreDisk(threadId, accept));
  });
  app.post("/api/v1/cloudroom/account/refusal-check", async context => {
    const input = z.object({ userMessage: z.string().max(20_000), agentReply: z.string().min(1).max(20_000) }).strict().parse(await context.req.json());
    // Redact locally and enforce the disclosed 2,000-char limit before anything leaves this computer.
    const refused = await cloudroom(deps).sandboxes.isSoftRefusal({
      userMessage: redactSecrets(input.userMessage, []).slice(0, 2_000),
      agentReply: redactSecrets(input.agentReply, []).slice(0, 2_000),
    }, context.req.raw.signal).catch((error: unknown) => {
      deps.logger.debug({ error }, "Soft refusal check failed");
      return false;
    });
    return context.json({ refused });
  });
  app.post("/api/v1/cloudroom/account/prompt-suggestion", async context => {
    const { threadId } = z.object({ threadId: z.string().min(1).max(200) }).strict().parse(await context.req.json());
    return context.json({ suggestion: await promptSuggestion(deps, threadId, context.req.raw.signal, plugins) });
  });
  app.get("/api/v1/cloudroom/account/prompt-suggestion/model", async context => {
    return context.json({ model: await promptSuggestionDefaultModel(deps, plugins) });
  });
  app.post("/api/v1/cloudroom/account/prompt-suggestion/event", async context => {
    const input = z.object({ threadId: z.string().min(1).max(200), action: z.enum(["shown", "accepted"]) }).strict().parse(await context.req.json());
    await promptSuggestionEvent(deps, input.threadId, input.action);
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/link-name", async context => context.json(await linkName(deps, linkNameSchema.parse(await context.req.json()), plugins)));
  app.post("/api/v1/cloudroom/account/skill-suggestion", async context => {
    const { threadId } = z.object({ threadId: z.string().min(1).max(200) }).strict().parse(await context.req.json());
    return context.json({ suggestion: await skillSuggestion(deps, threadId) });
  });
  app.post("/api/v1/cloudroom/account/skill-suggestion/event", async context => {
    const input = z.object({ threadId: z.string().min(1).max(200), action: z.enum(["shown", "accepted", "dismissed"]) }).strict().parse(await context.req.json());
    await skillSuggestionEvent(deps, input.threadId, input.action);
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/review-offer", async context => {
    const { threadId, onScreen } = z.object({ threadId: z.string().min(1).max(200), onScreen: z.boolean() }).strict().parse(await context.req.json());
    return context.json({ offer: await reviewOffer(deps, threadId, onScreen) });
  });
  app.post("/api/v1/cloudroom/account/review-offer/event", async context => {
    const input = z.object({ threadId: z.string().min(1).max(200), action: z.enum(["shown", "dismissed"]) }).strict().parse(await context.req.json());
    return context.json(reviewOfferEvent(deps, input.threadId, input.action));
  });
  app.post("/api/v1/cloudroom/account/review-offer/start", async context => {
    // The model and the name go into a command the agent runs.
    const reviewer = z.object({ providerId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u), model: z.string().regex(/^[\w./:@[\]-]{1,120}$/u), reasoningLevel: reasoningLevelSchema, name: z.string().regex(/^[\p{L}\p{N} ._()-]{1,60}$/u) }).strict();
    const input = z.object({ threadId: z.string().min(1).max(200), reviewer }).strict().parse(await context.req.json());
    await startReview(deps, input.threadId, input.reviewer);
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/search-rank", async context => {
    const item = z.object({ id: z.string().min(1).max(200), title: z.string().max(500), text: z.string().max(2_000) }).strict();
    const input = z.object({ query: z.string().min(1).max(500), items: z.array(item).min(1).max(1_500) }).strict().parse(await context.req.json());
    const off = { probabilities: null, ranked: [] };
    // Smart search (docs/scopes/search.md): nothing leaves the Mac unless the plan is confirmed paid and the switch isn't off.
    const plan = cloudroom(deps).sandboxes.currentPlan();
    if (plan === null || plan === "free" || readUiPreferences(deps)["search.smart"].value === false) return context.json(off);
    const rank = await cloudroom(deps).sandboxes.searchRank(input, context.req.raw.signal).catch((error: unknown) => {
      deps.logger.debug({ error }, "Search rank failed");
      return off;
    });
    return context.json(rank);
  });
  app.post("/api/v1/cloudroom/account/deep-search", async context => {
    const { query } = z.object({ query: z.string().trim().min(1).max(500) }).strict().parse(await context.req.json());
    return context.json({ threads: await deepSearch(deps, query, context.req.raw.signal) });
  });
  // Existing desktop SDKs call github-branches.
  for (const path of ["github-branches", "project-branches"]) app.get("/api/v1/cloudroom/account/"+path, async context => {
    const projectId = z.string().min(1).parse(context.req.query("project"));
    return context.json(await projectBranches(projectId, deps).catch(gitlabRouteError));
  });
  app.post("/api/v1/cloudroom/account/gitlab", async context => {
    const input = z.object({action:z.enum(["status","start","cancel","disconnect"])}).strict().parse(await context.req.json());
    return context.json(await cloudroom(deps).sandboxes.gitlabConnection(input.action).catch(gitlabRouteError));
  });
  app.post("/api/v1/cloudroom/account/gitlab/check", async context => {
    const {repo}=z.object({repo:z.string().max(1024)}).strict().parse(await context.req.json());
    return context.json(await cloudroom(deps).sandboxes.gitlabCheck(repo).catch(gitlabRouteError));
  });
  app.post("/api/v1/cloudroom/account/repo-suggestions/gitlab", async context => {
    const {repo}=z.object({repo:z.string().max(1024)}).strict().parse(await context.req.json());
    return context.json(await addGitlabRepo(deps, repo).catch(gitlabRouteError));
  });
  app.post("/api/v1/cloudroom/account/repo-suggestions/github", async context => {
    const input = z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), verify: z.boolean().optional() }).strict().parse(await context.req.json());
    return context.json(await addGithubRepo(deps, input.repo, input.verify));
  });
  for (const action of ["login", "cancel"] as const) {
    app.post(`/api/v1/cloudroom/account/github/${action}`, async context => {
      // `repos` stays accepted for older clients, though login always uses the GitHub App now.
      const input = z.object({ requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), repos: z.boolean().optional(), mode: z.enum(["default", "add"]).optional(), envId: z.string().nullable().optional() }).strict().parse(await context.req.json());
      return context.json(await githubAuth(deps, action, input.requestId, input.mode ? { mode: input.mode, envId: input.envId ?? null } : undefined));
    });
  }
  app.post("/api/v1/cloudroom/account/sign-in", async (context) => context.json(await cloudroomAccount(deps).signIn(await context.req.json())));
  app.post("/api/v1/cloudroom/account/browser-launch", async (context) => {
    cloudroomAccount(deps).browserLaunch(await context.req.json());
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/sign-in-code", async (context) => {
    await cloudroomAccount(deps).submitCode(await context.req.json());
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/account/cancel", (context) => { cloudroomAccount(deps).cancel(); return context.json({ ok: true }); });
  app.post("/api/v1/cloudroom/account/logout", async (context) => { await cloudroomAccount(deps).logout(); return context.json({ ok: true }); });
  app.get("/api/v1/cloudroom", async (context) => context.json(await cloudroom(deps).status()));
  app.post("/api/v1/cloudroom", async (context) => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    await cloudroom(deps).configure(await context.req.json());
    // A browser sign-in still open would replace this Core with a hosted account if the user finished it.
    cloudroomAccount(deps).cancel();
    return context.json(await cloudroom(deps).status());
  });
  app.get("/api/v1/cloudroom/threads/:id", async (context) => {
    const id = context.req.param("id");
    const status = cloudroom(deps).threadStatus(id);
    const thread = getThread(deps.db, id);
    if (!status || !thread) return context.json(null);
    return context.json(status);
  });
  app.get("/api/v1/cloudroom/threads/:id/delivery/:requestId", async (context) => {
    const { id, requestId } = context.req.param();
    context.header("Cache-Control", "no-store");
    return context.json(await cloudroom(deps).messageDelivery(id, requestId));
  });
  app.get("/api/v1/cloudroom/threads/:id/workspace", async (context) => context.json(await cloudroom(deps).threadWorkspace(context.req.param("id"), context.req.raw.signal)));
  app.post("/api/v1/cloudroom/threads/:id/retry-hermes", async (context) => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    await cloudroom(deps).retryHermes(context.req.param("id"));
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/threads/:id/retry-start", async (context) => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    await cloudroom(deps).retryStart(context.req.param("id"));
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/threads/:id/clear-disk", async (context) => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    return context.json(await cloudroom(deps).clearDisk(context.req.param("id")));
  });
  app.post("/api/v1/cloudroom/threads/:id/move", async (context) => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    await cloudroom(deps).moveToCloud(context.req.param("id"));
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/threads/:id/from-copy", async (context) => {
    const problem = browserRequestProblem(context, deps, { requireJsonForMutation: true });
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    await cloudroom(deps).continueFromCopy(context.req.param("id"));
    return context.json({ ok: true });
  });
  app.post("/api/v1/cloudroom/threads/:id/take", async (context) => context.json({ message: await takeEdits(deps, context.req.param("id")) }));
  app.post("/api/v1/cloudroom/threads/:id/retry-copy", async (context) => {
    const result = await cloudroom(deps).retryCopy(context.req.param("id"));
    return context.json({ ok: true, ...result });
  });
  app.post("/api/v1/cloudroom/threads/:id/wake", async (context) => {
    const { reason } = await context.req.json<{ reason?: unknown }>().catch(() => ({ reason: undefined }));
    const id = context.req.param("id");
    if (reason === "hover") return context.json({ ok: true }, 202);
    if (reason === "retry") {
      void cloudroom(deps).retryReconnect(id).catch(() => {});
      return context.json({ ok: true }, 202);
    }
    void cloudroom(deps).wakeAhead(id, reason === "typing" ? "thread_typing" : "thread_view", true).catch(() => {});
    return context.json({ ok: true }, 202);
  });
  app.post("/api/v1/cloudroom/preload", async (context) => {
    const { threads } = await context.req.json<{ threads?: unknown }>().catch(() => ({ threads: undefined }));
    const ids = Array.isArray(threads) ? threads.filter((id): id is string => typeof id === "string").slice(0, 50) : [];
    if (ids.length) void cloudroom(deps).preload(ids).catch(() => {});
    return context.json({ ok: true }, 202);
  });
  const guard: MiddlewareHandler = async (context, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(context.req.method)) return next();
    // This runs before publicApi's browser guard, and the Cloud handlers below answer on their own, so check here too.
    const problem = browserRequestProblem(context, deps);
    if (problem) return context.json({ message: "Use the local Cloudroom app or CLI." }, problem.status);
    const id = context.req.param("id");
    if (!id) return next();
    const thread = getThread(deps.db, id);
    const toLocal = teleportingToLocal(id);
    if (toLocal || teleportBlocked(deps.db, id)) {
      // UI-only writes (tabs, read state, rename) never touch the conversation, so they pass during any Teleport.
      const suffix = context.req.path.slice(`/api/v1/threads/${id}`.length);
      const rename = context.req.method === "PATCH" && suffix === "" && await context.req.json<unknown>().then((body) => Boolean(body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).join() === "title"), () => false);
      const uiOnly = rename || ["/read", "/unread", "/tabs"].includes(suffix);
      if (toLocal && !uiOnly) return context.json({ message: "Teleport to Local is in progress.", code: "teleport_in_progress" }, 409);
      if (!toLocal && !uiOnly && suffix !== "/archive-all" && !(suffix === "/stop" && teleportProgress(deps.db, id)?.cloudStarted)) {
        const message = teleportFailure(deps.db, id) ?? "Teleport is in progress. Wait for completion, or use Cancel before cloud execution starts.";
        return context.json({ message, code: "teleport_in_progress" }, 409);
      }
    }
    if (!thread || !isCloudThread(thread)) return next();
    const path = context.req.path.slice(`/api/v1/threads/${thread.id}`.length);
    if (context.req.method === "PATCH" && path === "") {
      const body = await context.req.json<unknown>();
      // A model or harness change switches the thread in place (ADR 0211); a new parent is saved to the website first.
      // Visibility, like the section, is sidebar state on this computer only (#2210).
      if (body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).every((key) => ["title", "reasoningLevel", "serviceTier", "model", "providerId", "parentThreadId", "sectionId", "visibility", "resend", "idleSessionOnly"].includes(key))) {
        const parentId = (body as { parentThreadId?: unknown }).parentThreadId;
        // Clearing a shared child's parent again still reaches Core, which may keep an archived parent's link (#4451).
        const shared = sandboxThread(binding(deps.db, thread.id)?.coreUrl ?? "");
        if (parentId === undefined || (parentId === thread.parentThreadId && (parentId !== null || !shared || shared === thread.id)) || thread.deletedAt || (parentId !== null && typeof parentId !== "string") || !updateThreadRequestSchema.safeParse(body).success) return next();
        if (["model", "providerId", "reasoningLevel"].some((key) => key in body)) return context.json({ message: "Change a Cloud thread's parent on its own, then change its model.", code: "cloudroom_parent_alone" }, 400);
        const sectionId = (body as { sectionId?: unknown }).sectionId;
        if (typeof sectionId === "string" && !getThreadSectionById(deps.db, sectionId)) throw new ApiError(404, "section_not_found", "Section not found");
        const saved = binding(deps.db, thread.id), newParent = typeof parentId === "string" ? binding(deps.db, parentId) : null;
        const sandbox = saved && sandboxThread(saved.coreUrl);
        const onVm = Boolean(saved && !sandbox);
        const ownSandbox = sandbox === thread.id;
        const sameCore = ownSandbox && parentId !== thread.id && newParent?.coreUrl === saved?.coreUrl;
        if (parentId === null ? !onVm : ownSandbox && !sameCore) {
          if (typeof parentId === "string") assertValidParentThread(deps, { childThreadId: thread.id, parentThreadId: parentId, cloudChild: true });
          for (const own of [saved, newParent]) if (own) await cloudroom(deps).requireOwnThread(own);
          await cloudroom(deps).changeParent(thread.id, parentId as string | null, () => next());
          return;
        }
        return context.json({ message: sameCore ? "A Cloud thread can't move under a thread that shares its sandbox." : onVm ? "A thread on your cloud VM can't change its parent." : `Only a Cloud thread in its own sandbox can ${thread.parentThreadId ? "move under another parent. Clear its parent (--clear-parent-thread) to make it top-level." : "get a parent."}`, code: "cloudroom_unsupported" }, 409);
      }
    }
    if (["/tabs", "/read", "/unread", "/pin", "/unpin", "/pin-order"].includes(path)) return next();
    if (context.req.method === "PATCH" && path === "/plugin-metadata") return next();
    if (context.req.method === "POST" && ["/archive-all", "/unarchive"].includes(path)) return next();
    if (context.req.method === "DELETE" && path === "") return next();
    if (context.req.method === "POST" && ["/send", "/queued-messages", "/stop", "/compact", "/context/clear", "/edit-message", "/move", "/host-files/exist"].includes(path)) return next();
    if (context.req.method === "PATCH" && /^\/queued-messages\/[^/]+(\/order)?$/.test(path)) return next();
    if (context.req.method === "DELETE" && /^\/queued-messages\/[^/]+$/.test(path)) return next();
    if (context.req.method === "POST" && /^\/interactions\/[^/]+\/(respond|cancel)$/.test(path)) return next();
    if (context.req.method === "POST" && (path === "/goal" || path === "/goal/clear")) {
      const goal = path === "/goal" ? threadGoalSetRequestSchema.parse(await context.req.json()) : { clear: true };
      await cloudroom(deps).goal(thread, goal);
      return context.json({ ok: true });
    }
    if (context.req.method === "POST" && /^\/queued-messages\/[^/]+\/send$/.test(path)) {
      return context.json(await cloudroom(deps).sendQueued(thread, path.split("/")[2]!));
    }
    // `thread retry` is a Local action; name the Cloud recovery instead of the generic refusal (#1325).
    if (context.req.method === "POST" && path === "/retry") {
      // A rejected start, prompt or side chat alike, is the one retryStart() accepts.
      const recovery = thread.deletedAt ? "This Cloud thread has been deleted and cannot be retried."
        : thread.archivedAt ? `Restore it first with \`room-cli thread unarchive ${thread.id}\`.`
        : isFailedStart(deps.db, thread.id)
          ? `This Cloud start was rejected; retry it with \`room-cli cloud retry-start ${thread.id}\`.`
          : `Check \`room-cli thread show ${thread.id}\` and \`room-cli thread output ${thread.id}\` first, and send a follow-up only if work is really unfinished.`;
      return context.json({ message: `thread retry is for Local threads. ${recovery}`, code: "cloudroom_unsupported" }, 409);
    }
    return context.json({ message: "This action is not enabled for Cloud threads. Native execution is blocked.", code: "cloudroom_unsupported" }, 409);
  };
  app.use("/api/v1/threads/:id/*", guard);
}

/** Moves a VM thread into its own sandbox (moving off the VM): Teleport to Local, then Teleport to Cloud, which picks a
 *  sandbox. The VM keeps its copy, so moving back only needs the account switch (docs/scopes/sandboxes.md). */
async function moveToSandbox(deps: AppDeps, threadId: string, choice?: { model: string; reasoning: string }) {
  const saved = binding(deps.db, threadId);
  if (!saved || sandboxThread(saved.coreUrl)) throw new ApiError(409, "cloudroom_move_unavailable", "Only a thread on your cloud VM can move to its own sandbox.");
  if (!await cloudroom(deps).newThreadsInSandboxes()) throw new ApiError(409, "cloudroom_move_unavailable", "Cloud sandboxes are off for this account.");
  await teleportToLocal(deps, threadId);
  return teleports(deps).begin(threadId, choice);
}
