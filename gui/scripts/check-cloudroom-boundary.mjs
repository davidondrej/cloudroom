// Enforces modularity and direct-import boundaries in the rewritten Cloudroom command stack.
// 1. Only host-bridge.ts in the command stack may directly import ../threads/, ../plugins/, ../system/, or ../lib/.
// 2. Every file in the command stack must exist and stay <= MAX_CODE_LINES non-comment, non-blank code lines.
// 3. Git and gh run programs that the folder's own Git config names, and agents and downloaded repos can write that config
//    (docs/scopes/security.md, #3721). So app code starts them with the guard in the call, or is in REVIEWED_GIT.
// 4. A remote host may reach only its own threads and projects (docs/scopes/mac-to-mac.md). A request it is allowed to make can
//    still name another thread, project, plugin, file or secret. So every name it can send is in REVIEWED_REMOTE, with what checks it.
//    Not covered: the /plugins routes (MACHINE_ALLOWED_PLUGIN_… in machine-access-guard.ts), the fields of an upload form, free-form
//    data like pluginMetadata, and what the host answers to the server's own commands (host-rpc.response).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { tsImport } from "tsx/esm/api";

const DIR = fileURLToPath(new URL("../apps/server/src/services/cloudroom", import.meta.url));
const MAX_CODE_LINES = 650;
const HOST_BRIDGE = "host-bridge.ts";
const MODULAR_FILES = [
  "commands.ts",
  "protocol.ts",
  "runtime.ts",
  "account-auth.ts",
  "status-previews.ts",
  "transfers.ts",
  "children.ts",
  "lifecycle.ts",
  "queue.ts",
  "messaging.ts",
  "stream.ts",
  "delivery.ts",
  "session-controls.ts",
];

const FORBIDDEN_IMPORT = /(?:from|import)\s*\(?\s*["']\.\.\/(?:threads|plugins|system|lib)\//g;

const GUI = fileURLToPath(new URL("..", import.meta.url));
/** Files with Git or gh starts that have no guard in the call: how many, and why the folder's config runs nothing there. */
const REVIEWED_GIT = {
  "apps/cli/src/commands/thread/worktree.ts": [2, "the user runs it, and it ends in `git worktree add`, hooks included"],
  "apps/host-daemon/src/environment-hook-scripts.ts": [1, "`cat-file` with every fetch and transport off"],
  "apps/server/src/assets/publish-site.mjs": [2, "runs only in a Cloud sandbox, as the agent"],
  "apps/server/src/services/machines/git-credentials.ts": [1, "`gh auth` and `gh api`, not in a project folder"],
  "apps/server/src/services/plugins/managed-plugin-artifacts.ts": [2, "a clone it just made: a repo can't bring its own .git/config"],
  "apps/server/src/services/plugins/update-resolver.ts": [3, "`ls-remote URL`, not in a project folder"],
  "packages/environment-provider-host/src/git.ts": [1, "the guard's own `git config`, which runs nothing"],
  "packages/host-watcher/src/workspace-status-watcher.ts": [1, "calls repoConfigSafety() first and sets the rest itself"],
  "packages/host-workspace/src/core-git.ts": [1, "`cloudroom git`: Core has its own guard"],
  "packages/host-workspace/src/git.ts": [4, "each builds its arguments with gitSafetyArgs() just above"],
  "packages/process-utils/src/index.ts": [1, "`git var` and `git --exec-path`, not in a project folder"],
  "plugins/automations/skills/cyber-scan/collect.py": [1, "the GIT settings all its Git calls use"],
  "plugins/github/src/gh.ts": [1, "`gh` with -R, not in a project folder"],
};
const GIT_START = /(?:[([]\s*|command:\s*)["'](?:git|gh)["']\s*,(?!\s*\{)|\bexec(?:Sync|Async)?\(\s*["'`](?:git|gh) /g;
const GUARDED = /gitSafetyArgs\(|ghEnv\(/;
/** These start no program from the config. */
const HARMLESS = /^[^"'`]*["'](?:git|gh)["']\s*,\s*\[?\s*(?:["']-C["']\s*,[^,]+,\s*)?["'](?:rev-parse|config|auth|api|remote["']\s*,\s*["']get-url)["']/;
/** Without --ignore-submodules, these start a Git in each submodule, under that submodule's own config. */
const GIT_COMPARE = /["'](?:status|diff(?:-index|-files)?)["']\s*,(?=[^;]{0,300}["'](?:--porcelain|--short|--name-only|--name-status|--numstat|--stat|--quiet|-z)\b)/g;
const SKIPS_SUBMODULES = /--ignore-submodules|--cached|--no-index/;

/** What a remote host can name in each request it may make, and what keeps it to its own threads and projects. */
const REVIEWED_REMOTE = {
  "GET /hosts/:id": [":id", "any computer's name and state, no keys"],
  "GET /projects/:id": [":id", "any project's name, folders, Git address and MCP choice, no logins"],
  "GET /projects/:id/default-execution-options": [":id", "any project's last provider, model and run settings"],
  "POST /projects/:id/attachments": [":id", "assertMachineProjectAttachmentAllowed()"],
  "GET /environments": ["environmentProviderId hostId path projectId", "lists only its own host's"],
  "GET /environments/:id": [":id", "enforceMachineAccessGuard()"],
  "GET /system/execution-options": ["environmentId hostId projectId providerId", "scopeMachineSystemLookupQuery(), without logins. The project only gives its folder on that host"],
  "GET /system/providers": ["environmentId hostId providerId", "scopeMachineSystemLookupQuery()"],
  "GET /threads": ["environmentId originPluginId parentThreadId projectId providerId sourceThreadId", "machineVisibilityFilter() lists only its own"],
  "GET /threads/by-request-id": ["projectId", "threadBelongsToHost()"],
  "GET /threads/count": ["hostId parentThreadId projectId providerId", "counts only its own"],
  "GET /threads/search": ["projectId", "machineVisibilityFilter() finds only its own"],
  "POST /threads": ["cloudEnvironmentId cloudSecrets environment.environmentId environment.environmentProviderId environment.hostId environment.machine.hostId environment.machine.machineProviderId environment.workspace.path executionInputSources.providerId input launcherThreadId originPluginId parentThreadId pluginSubmission.pluginId projectId providerId sourceThreadId startedOnBehalfOf.senderThreadId", "assertMachineThreadCreateAllowed(). The sender must be the parent or source. Its plugin IDs open nothing else: they label this new thread and let that plugin hold its first message. The launcher and the Cloud environment and secrets need a Cloud thread, which it can't start"],
  "POST /threads/fork": ["agentContextSeed environment.environmentId environment.environmentProviderId environment.hostId environment.machine.hostId environment.machine.machineProviderId environment.workspace.path input originPluginId providerId sourceThreadId", "assertMachineThreadForkAllowed(). The plugin ID opens nothing else: it labels this new thread"],
  "POST /threads/resolve-mentions": ["threadIds", "threadBelongsToHost()"],
  "PATCH /threads/:id": ["parentThreadId providerId", "assertMachineThreadAllowed() on the parent. The provider is its own thread's"],
  "GET /threads/:id/plugin-metadata": ["pluginId", "its own thread's. The server's own records have a dot in their name, which pluginIdSchema refuses"],
  "PATCH /threads/:id/plugin-metadata": ["pluginId", "its own thread's. The server's own records have a dot in their name, which pluginIdSchema refuses"],
  "POST /threads/:id/queued-messages": ["input senderThreadId", "assertMachinePromptInputAllowed(), assertMachineThreadAllowed() on the sender"],
  "PATCH /threads/:id/queued-messages/:queuedMessageId": ["input", "assertMachinePromptInputAllowed()"],
  "POST /threads/:id/send": ["input pluginSubmission.pluginId senderThreadId", "assertMachinePromptInputAllowed(), assertMachineThreadAllowed() on the sender. The plugin can only hold this message"],
  "a prompt": ["mentions.resource.path mentions.resource.pluginId mentions.resource.projectId mentions.resource.threadId path", "assertMachinePromptInputAllowed() refuses plugin mentions, and the others stay text. A file is read on the thread's own host, or from its own project's uploads"],
  "an event the server writes": ["client/thread/start client/turn/rejected client/turn/requested client/turn/requested.input client/turn/requested.inputGroups client/turn/requested.senderThreadId client/turn/requested.systemMessageSubject.threadId client/turn/start system/error system/interaction/lifecycle system/interaction/lifecycle.interaction.id system/interaction/lifecycle.interaction.origin.pluginId system/interaction/lifecycle.interaction.origin.providerId system/interaction/lifecycle.interaction.origin.rendererId system/interaction/lifecycle.interaction.payload.questions.id system/interaction/lifecycle.interaction.payload.subject.actions.path system/interaction/lifecycle.interaction.payload.subject.cwd system/interaction/lifecycle.interaction.payload.subject.planFilePath system/interaction/lifecycle.interaction.payload.subject.tool system/interaction/lifecycle.interaction.payload.subject.toolName system/manager/user_message system/operation system/operation.operationId system/permissionGrant/lifecycle system/permissionGrant/lifecycle.providerId system/permissionGrant/lifecycle.subject.toolName system/provider-turn-watchdog system/provider-turn-watchdog.providerId system/thread-provisioning system/thread-provisioning.environmentId system/thread-provisioning.provisioningId system/thread/interrupted system/userQuestion/lifecycle system/userQuestion/lifecycle.payload.questions.id system/userQuestion/lifecycle.providerId", "internal/events.ts drops client/*, system/operation and the three lifecycle ones. The rest can change its own thread's state and message its parent"],
  "an event an agent's CLI causes": ["item/agentMessage/delta item/backgroundTask/completed item/backgroundTask/completed.item.familyId item/backgroundTask/completed.item.id item/backgroundTask/progress item/backgroundTask/progress.item.familyId item/backgroundTask/progress.item.id item/commandExecution/outputDelta item/completed item/completed.item.changes.movePath item/completed.item.changes.path item/completed.item.content.path item/completed.item.cwd item/completed.item.familyId item/completed.item.id item/completed.item.path item/completed.item.providerCheckpointId item/completed.item.tool item/delegation/completed item/delegation/completed.item.id item/delegation/progress item/delegation/progress.item.id item/fileChange/outputDelta item/mcpToolCall/progress item/plan/delta item/reasoning/summaryTextDelta item/reasoning/textDelta item/started item/started.item.changes.movePath item/started.item.changes.path item/started.item.content.path item/started.item.cwd item/started.item.familyId item/started.item.id item/started.item.path item/started.item.providerCheckpointId item/started.item.tool item/toolCall/progress provider.env-resolved provider/error provider/modelFallback provider/rateLimits/updated provider/rateLimits/updated.rateLimits.providerId provider/unhandled provider/unhandled.providerId provider/unhandled.rawEvent.id provider/warning thread/compacted thread/context/cleared thread/contextWindowUsage/updated thread/contextWindowUsage/updated.contextWindowUsage.snapshot.categories.entries.id thread/contextWindowUsage/updated.contextWindowUsage.snapshot.categories.id thread/extensionState/updated thread/goal/cleared thread/goal/updated thread/identity thread/name/updated thread/started thread/tokenUsage/updated turn/completed turn/completed.providerCheckpointId turn/diff/updated turn/input/accepted turn/plan/updated turn/started", "internal/events.ts files it under its own thread. It can change that thread's state and message its parent. Plugins hear of it too"],
  "/internal/plugins/:pluginId/host/:digest": [":digest :pluginId", "a plugin's own code, by its hash (internal/plugin-host-artifacts.ts)"],
  "/internal/provider-bridges/:sha256": [":sha256", "nothing answers it any more"],
  "/internal/skills/tree/:hash": [":hash", "any skill the Mac has read, by its hash (internal/skills.ts)"],
  "desktop-browser.changed": ["tabs.profile.id tabs.threadId threadId", "STILL OPEN, minor: the thread's host isn't checked (services/desktop-browsers.ts). The profile isn't kept"],
  "environment-change": ["environmentId", "must be on its host (internal/environment-changes.ts)"],
  "environment-metadata-change": ["environmentId workspace.path", "must be on its host, at that path (internal/environment-changes.ts)"],
  "environment.hook.progress": ["operationId", "must run on its host (services/environments/environment-hooks.ts)"],
  "plugin-host.signal": ["pluginId", "the plugin is told which host sent it (services/plugins/plugin-service.ts)"],
  "plugin-host.worker-exited": ["pluginId", "the plugin is told which host sent it (services/plugins/plugin-service.ts)"],
  "terminal.exited": ["terminalId", "must be on its host (services/terminals/reconnect.ts)"],
  "terminal.output": ["terminalId", "must be on its host (services/terminals/viewers.ts)"],
  hostDaemonEnrollRequestSchema: ["hostId", "must match its enroll key (internal/hosts.ts)"],
  hostDaemonEventBatchRequestSchema: ["eventGroups.threadId", "must be on its host (internal/events.ts)"],
  hostDaemonInteractiveInterruptRequestSchema: ["providerId threadIds", "must be on its host (internal/interactive-requests.ts). The provider only narrows them"],
  hostDaemonInteractiveRequestSchema: ["interaction.payload.questions.id interaction.payload.subject.actions.path interaction.payload.subject.cwd interaction.payload.subject.planFilePath interaction.payload.subject.tool interaction.payload.subject.toolName interaction.providerId interaction.providerThreadId interaction.threadId", "must be on its host, with its thread's provider (internal/interactive-requests.ts). The provider's IDs find an earlier card only with the same content. The rest fills the card"],
  hostDaemonProjectAttachmentContentQuerySchema: ["path projectId threadId", "must be on its host and in the project (internal/session.ts)"],
  hostDaemonSessionOpenRequestSchema: ["activeThreads.threadId dataDir hostId loadedEnvironments.environmentId", "must match its key, and only threads and folders on its host change (internal/session.ts). STILL OPEN, minor: a thread's turn-end timer isn't checked (services/threads/thread-lifecycle.ts)"],
  hostDaemonThreadMemoryLimitRequestSchema: ["threadId", "must be on its host (internal/thread-memory-limit.ts)"],
  hostDaemonToolCallRequestSchema: ["providerThreadId threadId tool", "must be on its host, and a tool that remote hosts may call (internal/tool-calls.ts)"],
};
/** How the contracts call an ID, a file or folder, a tool, and the user's secrets. */
const NAME = /[sS]ecret|(?:^ids?|Ids?|[pP]aths?|[dD]ir|^cwd|^tool(?:Name)?)$/;
const PROMPT = /^(?:input|inputGroups|agentContextSeed)$/;
/** IDs that mean something only inside the thread, session or list the request is about, or that name nothing at all. Never a secret's. */
const INNER_ID = /^(?!.*secret).*(?:request|session|turn|call|item|section|message|interaction|before|anchor|lease|tab|instance)Id$/i;

/** Count non-blank, non-comment code lines so preserving "why" comments never trips the file cap. */
function countCodeLines(source) {
  let codeLines = 0;
  let inBlockComment = false;
  for (const raw of source.split("\n")) {
    let line = raw.trim();
    if (!line) continue;
    if (inBlockComment) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      inBlockComment = false;
      line = line.slice(end + 2).trim();
      if (!line) continue;
    }
    while (line.startsWith("/*")) {
      const end = line.indexOf("*/", 2);
      if (end === -1) {
        inBlockComment = true;
        line = "";
        break;
      }
      line = line.slice(end + 2).trim();
    }
    if (!line || line.startsWith("//")) continue;
    codeLines++;
  }
  return codeLines;
}

const errors = [];
const allFiles = [HOST_BRIDGE, ...MODULAR_FILES];

for (const name of allFiles) {
  const file = join(DIR, name);
  if (!existsSync(file)) {
    errors.push(`${file}: expected Cloudroom command-stack file is missing`);
    continue;
  }
  const text = readFileSync(file, "utf8");
  const codeLines = countCodeLines(text);
  if (codeLines > MAX_CODE_LINES) {
    errors.push(`${file}: ${codeLines} code lines exceeds max ${MAX_CODE_LINES} (split into smaller modules instead of growing a god file)`);
  }
  if (name === HOST_BRIDGE) continue;
  for (const match of text.matchAll(FORBIDDEN_IMPORT)) {
    const line = text.slice(0, match.index).split("\n").length;
    errors.push(`${file}:${line}: forbidden host-internal import (${match[0].trim()}). Route host access through host-bridge.ts.`);
  }
}

const sources = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "apps", "packages", "plugins"], { cwd: GUI, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\n")
  .filter((file) => /\.(?:[cm]?[jt]sx?|py)$/.test(file) && !/(?:^|\/)(?:tests?|fixtures|scripts)\/|\.(?:test|stories)\.|\/test_/.test(file) && existsSync(join(GUI, file)));
for (const file of new Set([...sources, ...Object.keys(REVIEWED_GIT)])) {
  const text = sources.includes(file) ? readFileSync(join(GUI, file), "utf8") : "";
  const after = (match, length) => text.slice(match.index, match.index + length);
  const lines = [
    ...[...text.matchAll(GIT_START)].filter((match) => !GUARDED.test(after(match, 400)) && !HARMLESS.test(after(match, 400))),
    ...[...text.matchAll(GIT_COMPARE)].filter((match) => !SKIPS_SUBMODULES.test(after(match, 500))),
  ].map((match) => text.slice(0, match.index).split("\n").length);
  const reviewed = REVIEWED_GIT[file]?.[0] ?? 0;
  if (lines.length !== reviewed)
    errors.push(`${file}: ${lines.length} unguarded Git or gh starts${lines.length ? ` (line ${lines.join(", ")})` : ""}, ${reviewed} reviewed. A project folder's own Git config can make them run a program: use runGit(), or gitSafetyArgs() with repoConfigSafety()'s env, and --ignore-submodules=dirty for a status or diff. If the folder's config can't matter there, update REVIEWED_GIT in this script with the reason.`);
}

const sent = {};
const addSent = (request, names) => {
  if (names.length) sent[request] = [...new Set(names)];
};
/** What a prompt can name, from every request that has one. */
const inPrompts = [];
/** The IDs, paths, tools, secrets and prompts in a request's JSON schema. */
function namesIn(schema, at = "") {
  return Object.entries(schema ?? {}).flatMap(([key, value]) => {
    if (typeof value !== "object") return [];
    if (key !== "properties") return namesIn(value, at);
    return Object.entries(value).flatMap(([name, inner]) => {
      if (INNER_ID.test(name)) return [];
      if (!PROMPT.test(name)) return [...(NAME.test(name) ? [at + name] : []), ...namesIn(inner, `${at}${name}.`)];
      inPrompts.push(...namesIn(inner));
      return [at + name];
    });
  });
}
/** A field can show on only one side: before its parser runs, or after. */
const namesSent = (schema) => ["input", "output"].flatMap((io) => namesIn(schema.toJSONSchema?.({ io, unrepresentable: "any" })));
const load = (path) => tsImport(`../${path}`, import.meta.url);
const { publicApiRoutes } = await load("packages/server-contract/src/index.ts");
const daemon = await load("packages/host-daemon-contract/src/index.ts");

// The API calls the server lets a remote host make. Its list is read on its own, without the rest of the server.
const ALLOWLIST = "apps/server/src/machine-access-guard.ts";
const routesIn = (table) => Object.values(table).flatMap((one) => (typeof one.path === "string" ? [one] : routesIn(one)));
let mayCall, allowed;
/** 64 zeros stand in for any ID in the URL, so a pattern that takes only a hash takes them too. */
const isOpen = (method, path) => mayCall(method, path.replace(/:\w+/g, "0".repeat(64)));
try {
  const code = readFileSync(join(GUI, ALLOWLIST), "utf8")
    .match(/^(?:export )?const MACHINE_ALLOWED_\w+ = new Set(?:<string>)?\(\[(?:\s*(?:"[^"]*",?|\/\/.*$|\/\*[^]*?\*\/))*\s*\]\);|^export function isServerMachineAllowedRoute\([^]*?^\}$/gm)
    .join("\n");
  mayCall = (await import(`data:text/javascript,${encodeURIComponent(transformSync(code, { loader: "ts" }).code)}`)).isServerMachineAllowedRoute;
  allowed = routesIn(publicApiRoutes).filter(({ method, path }) => isOpen(method, `/api/v1${path}`));
} catch (error) {
  console.error(`${ALLOWLIST}: can't read which calls a remote host may make (${error.message}). isServerMachineAllowedRoute() may use only MACHINE_ALLOWED_… sets of plain strings.`);
  process.exit(1);
}
for (const { method, path, sends } of allowed) {
  // enforceMachineAccessGuard() checks the thread that starts the URL.
  const inUrl = path.replace(/^\/threads\/:id/, "").match(/:\w+/g) ?? [];
  addSent(`${method.toUpperCase()} ${path}`, [...inUrl.filter((name) => !INNER_ID.test(name)), ...Object.values(sends).flatMap(namesSent)]);
}
// What its daemon sends: messages on the socket, and /internal requests (their URLs are only in a type, so that is read as text).
const messagesIn = (schema) => schema.options?.flatMap(messagesIn) ?? [schema];
for (const message of messagesIn(daemon.hostDaemonDaemonWsMessageSchema))
  if (message.shape.type.value !== "host-rpc.response") addSent(message.shape.type.value, namesSent(message));
for (const [name, schema] of Object.entries(daemon))
  if (/^hostDaemon\w+(?:Request|Query)Schema$/.test(name) && (name !== "hostDaemonEnrollKeyRequestSchema" || isOpen("POST", "/internal/hosts/enroll-key")))
    addSent(name, namesSent(schema).filter((one) => !one.startsWith("eventGroups.events."))); // Events are listed by kind, below.
for (const [, path] of readFileSync(join(GUI, "packages/host-daemon-contract/src/daemon-session.ts"), "utf8").matchAll(/^ {2}"(\/\S+)":/gm))
  if (["GET", "POST"].some((method) => isOpen(method, `/internal${path}`))) addSent(`/internal${path}`, path.match(/:\w+/g) ?? []);
// And events. Each kind counts as a name, since internal/events.ts lets a new one in until it drops it. Only the parsed side of
// the schema says what they are. All carry a threadId, which is replaced by the checked one, and the provider's own.
const eventsIn = (schema) => Object.values(schema ?? {}).flatMap((one) => (typeof one !== "object" ? [] : one?.properties?.type?.const ? [one] : eventsIn(one)));
const events = eventsIn(daemon.hostDaemonEventBatchRequestSchema.toJSONSchema({ io: "output", unrepresentable: "any" })).flatMap((event) => {
  const kind = event.properties.type.const;
  return [kind, ...namesIn(event).filter((name) => !/^(?:threadId|providerThreadId)$/.test(name)).map((name) => `${kind}.${name}`)];
});
const byServer = (name) => /^(?:client|system)\//.test(name);
addSent("an event the server writes", events.filter(byServer));
addSent("an event an agent's CLI causes", events.filter((name) => !byServer(name)));
addSent("a prompt", inPrompts);

for (const request of new Set([...Object.keys(sent), ...Object.keys(REVIEWED_REMOTE)])) {
  const [reviewed, check] = REVIEWED_REMOTE[request] ?? ["", ""];
  const [now, known] = [sent[request] ?? [], reviewed.split(" ").filter(Boolean)];
  const wrong = [
    ["doesn't have", now.filter((name) => !known.includes(name))],
    ["still has", known.filter((name) => !now.includes(name))],
    ["doesn't say what checks", check?.trim() ? [] : ["it"]],
  ].flatMap(([what, names]) => (names.length ? `${what} ${names.join(", ")}` : []));
  if (wrong.length)
    errors.push(`${request}: REVIEWED_REMOTE in this script lists what a remote host can send, and ${wrong.join(" and ")}. A remote host may reach only its own threads and projects: check each new name with a helper from ${ALLOWLIST}, or against the daemon session's hostId, and write down what checks it. A new ID that names nothing on another computer goes in INNER_ID instead.`);
}

if (errors.length > 0) {
  for (const err of errors) console.error(err);
  process.exit(1);
}
console.log(`cloudroom boundary: ${allFiles.length} command-stack files verified (${MODULAR_FILES.length} guarded against host-internal imports, 0 leaks, all <= ${MAX_CODE_LINES} code lines)`);
console.log(`git guard: ${sources.length} files checked, ${Object.keys(REVIEWED_GIT).length} with reviewed Git or gh starts`);
console.log(`remote host guard: ${Object.keys(sent).length} requests that name something, all reviewed`);
