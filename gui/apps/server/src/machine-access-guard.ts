import {
  getEnvironment,
  getProjectSourceByHost,
  getThread,
  listEnvironments,
  listHosts,
  type DbConnection,
} from "@cloudroom/db";
import {
  DIRECTOR_PLUGIN_ID,
  environmentStatusValues,
  type PromptInput,
} from "@cloudroom/domain";
import type {
  CreateThreadEnvironmentArgs,
  CreateThreadRequest,
  ForkThreadRequest,
} from "@cloudroom/server-contract";
import type { Context } from "hono";
import { ApiError } from "./errors.js";
import {
  getGateAuthKind,
  getGateMachineId,
  type GateAuthHeaderReader,
} from "./request-context.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "./services/environments/environment-provider-ids.js";
import { readPrimaryHostIdFromDataDir } from "./services/hosts/primary-host.js";
import { listThreadWithDescendants } from "./services/threads/thread-archive.js";
import { isLiveParentThread } from "./services/threads/thread-parent.js";

export interface MachineGuardDeps {
  config: { dataDir?: string };
  db: DbConnection;
}

const MACHINE_ALLOWED_INTERNAL_GET = new Set([
  "/internal/ws",
  "/internal/session/project-attachment-content",
]);

const MACHINE_ALLOWED_INTERNAL_POST = new Set([
  "/internal/hosts/enroll",
  "/internal/session/open",
  "/internal/session/events",
  "/internal/session/tool-call",
  "/internal/session/interactive-request",
  "/internal/session/interactive-request/interrupt",
  "/internal/session/thread-memory-limit",
]);

const MACHINE_ALLOWED_API_GET = new Set([
  "/api/v1/system/config",
  "/api/v1/system/version",
  "/api/v1/system/attention",
  "/api/v1/system/providers",
  "/api/v1/system/execution-options",
  "/api/v1/hosts",
  "/api/v1/projects",
  "/api/v1/environments",
  "/api/v1/plugins",
  "/api/v1/plugins/contributions",
  "/api/v1/threads",
  "/api/v1/threads/by-request-id",
  "/api/v1/threads/count",
  "/api/v1/threads/running",
  "/api/v1/threads/search",
]);

const MACHINE_ALLOWED_THREAD_GET_SUFFIXES = new Set([
  "child-summary",
  "default-execution-options",
  "timeline",
  "timeline/turn-summary-details",
  "context",
  "conversation-outline",
  "output",
  "events",
  "events/wait",
  "queued-messages",
  "interactions",
  "plugin-metadata",
]);

const MACHINE_ALLOWED_THREAD_POST_SUFFIXES = new Set([
  "send",
  "stop",
  "retry",
  "compact",
  "context/clear",
  "plan/cancel",
  "goal",
  "goal/clear",
  "queued-messages",
  "archive-all",
  "unarchive",
  "read",
  "unread",
]);

const MACHINE_ALLOWED_ENVIRONMENT_PROVIDERS = new Set<string>([
  DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout,
  DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree,
  DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace,
]);

const NON_DESTROYED_ENVIRONMENT_STATUSES = environmentStatusValues.filter(
  (status) => status !== "destroyed",
);

export const ASK_USER_QUESTION_PLUGIN_ID = "ask-user-question";
export const ASK_USER_QUESTION_TOOL_NAME = "AskUserQuestion";

export const MACHINE_ALLOWED_PLUGIN_RPCS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  connect: new Set(["status", "listShares", "expose", "unexpose"]),
};

export const MACHINE_ALLOWED_PLUGIN_CLI_SUBCOMMANDS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  connect: new Set([
    "--help",
    "-h",
    "status",
    "phone",
    "expose",
    "unexpose",
    "shares",
  ]),
};

export const MACHINE_ALLOWED_PLUGIN_AGENT_TOOLS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  [ASK_USER_QUESTION_PLUGIN_ID]: new Set([ASK_USER_QUESTION_TOOL_NAME]),
};

export function isMachineAllowedPluginAgentTool(
  pluginId: string,
  toolName: string,
): boolean {
  return (
    Object.hasOwn(MACHINE_ALLOWED_PLUGIN_AGENT_TOOLS, pluginId) &&
    MACHINE_ALLOWED_PLUGIN_AGENT_TOOLS[pluginId]!.has(toolName)
  );
}

export function canonicalMachinePath(rawPathname: string): string | null {
  if (!rawPathname.startsWith("/") || /\\|\0|%2f|%5c|%00/iu.test(rawPathname)) {
    return null;
  }
  const trimmed =
    rawPathname.length > 1 ? rawPathname.replace(/\/+$/u, "") : rawPathname;
  if (trimmed === "" || trimmed === "/") return "/";
  const decodedSegments: string[] = [];
  for (const segment of trimmed.slice(1).split("/")) {
    if (segment === "") return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      decoded === "" ||
      decoded === "." ||
      decoded === ".." ||
      /[/\\\0]/u.test(decoded)
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }
  return `/${decodedSegments.join("/")}`;
}

export function isServerMachineAllowedRoute(
  rawMethod: string,
  path: string,
): boolean {
  const method = rawMethod.toUpperCase();

  if (path.startsWith("/internal/")) {
    if (method === "GET") {
      return (
        MACHINE_ALLOWED_INTERNAL_GET.has(path) ||
        /^\/internal\/skills\/tree\/[^/]+$/u.test(path) ||
        /^\/internal\/plugins\/[^/]+\/host\/[^/]+$/u.test(path) ||
        /^\/internal\/provider-bridges\/[^/]+$/u.test(path)
      );
    }
    return method === "POST" && MACHINE_ALLOWED_INTERNAL_POST.has(path);
  }

  if (!path.startsWith("/api/v1/")) return false;

  if (method === "GET") {
    if (
      MACHINE_ALLOWED_API_GET.has(path) ||
      /^\/api\/v1\/(?:hosts|projects|environments|threads)\/[^/]+$/u.test(
        path,
      ) ||
      /^\/api\/v1\/projects\/[^/]+\/default-execution-options$/u.test(path) ||
      /^\/api\/v1\/threads\/[^/]+\/interactions\/[^/]+$/u.test(path)
    ) {
      return true;
    }
    const threadSub = /^\/api\/v1\/threads\/[^/]+\/(.+)$/u.exec(path)?.[1];
    return (
      threadSub !== undefined &&
      MACHINE_ALLOWED_THREAD_GET_SUFFIXES.has(threadSub)
    );
  }

  if (method === "POST") {
    if (
      path === "/api/v1/threads" ||
      path === "/api/v1/threads/fork" ||
      path === "/api/v1/threads/resolve-mentions" ||
      /^\/api\/v1\/projects\/[^/]+\/attachments$/u.test(path) ||
      // Plugin RPC and CLI routes enforce their own fail-closed allowlists
      // (MACHINE_ALLOWED_PLUGIN_RPCS / MACHINE_ALLOWED_PLUGIN_CLI_SUBCOMMANDS)
      // in routes/plugins.ts so plugin-specific 403 errors stay consistent.
      /^\/api\/v1\/plugins\/[^/]+\/rpc\/[^/]+$/u.test(path) ||
      /^\/api\/v1\/plugins\/[^/]+\/cli$/u.test(path) ||
      /^\/api\/v1\/threads\/[^/]+\/queued-messages\/[^/]+\/send$/u.test(path) ||
      /^\/api\/v1\/threads\/[^/]+\/interactions\/[^/]+\/(?:respond|resolve|cancel)$/u.test(
        path,
      )
    ) {
      return true;
    }
    const threadSub = /^\/api\/v1\/threads\/[^/]+\/(.+)$/u.exec(path)?.[1];
    return (
      threadSub !== undefined &&
      MACHINE_ALLOWED_THREAD_POST_SUFFIXES.has(threadSub)
    );
  }

  if (method === "PATCH") {
    return (
      /^\/api\/v1\/threads\/[^/]+$/u.test(path) ||
      /^\/api\/v1\/threads\/[^/]+\/plugin-metadata$/u.test(path) ||
      /^\/api\/v1\/threads\/[^/]+\/queued-messages\/[^/]+(?:\/order)?$/u.test(
        path,
      )
    );
  }

  if (method === "DELETE") {
    return /^\/api\/v1\/threads\/[^/]+\/queued-messages\/[^/]+$/u.test(path);
  }

  return false;
}

export function requireCallerMachineHostId(
  deps: MachineGuardDeps,
  context: GateAuthHeaderReader,
): string {
  const gateMachineId = getGateMachineId(context);
  if (gateMachineId === null) {
    throw new ApiError(
      403,
      "machine_host_scope_forbidden",
      "Remote host identity is missing for this machine request",
    );
  }
  const configuredPrimaryHostId =
    deps.config.dataDir === undefined
      ? null
      : readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir });
  const matches = listHosts(deps.db).filter(
    (host) =>
      host.destroyedAt === null &&
      // A machine being removed is locked out even if its relay credential
      // could not be revoked yet (#4434).
      host.phase !== "removing" &&
      host.phase !== "destroyed" &&
      host.connectMachineId === gateMachineId &&
      host.id !== configuredPrimaryHostId,
  );
  if (matches.length !== 1) {
    throw new ApiError(
      403,
      "machine_host_scope_forbidden",
      "Remote host identity does not match an enrolled remote host",
    );
  }
  return matches[0]!.id;
}

export function getCallerMachineHostId(
  deps: MachineGuardDeps,
  context: GateAuthHeaderReader,
): string | null {
  if (getGateAuthKind(context) !== "machine") return null;
  return requireCallerMachineHostId(deps, context);
}

export function threadBelongsToHost(
  db: DbConnection,
  thread: {
    executionTarget?: string;
    environmentId: string | null;
    originPluginId?: string | null;
  },
  hostId: string,
): boolean {
  if (
    thread.executionTarget === "cloud" ||
    thread.environmentId === null ||
    thread.originPluginId === DIRECTOR_PLUGIN_ID
  ) {
    return false;
  }
  const environment = getEnvironment(db, thread.environmentId);
  return environment !== null && environment.hostId === hostId;
}

export function assertMachineThreadAllowed(
  deps: MachineGuardDeps,
  context: GateAuthHeaderReader,
  threadId: string,
  options?: { includeDescendants?: boolean },
): void {
  if (getGateAuthKind(context) !== "machine") return;
  const callerHostId = requireCallerMachineHostId(deps, context);
  const thread = getThread(deps.db, threadId);
  if (!thread || !threadBelongsToHost(deps.db, thread, callerHostId)) {
    throw new ApiError(
      403,
      "machine_host_scope_forbidden",
      "Remote hosts can only access threads on their own host",
    );
  }
  if (options?.includeDescendants) {
    for (const member of listThreadWithDescendants({ db: deps.db }, thread)) {
      if (!threadBelongsToHost(deps.db, member, callerHostId)) {
        throw new ApiError(
          403,
          "machine_host_scope_forbidden",
          "Remote hosts can only access threads on their own host",
        );
      }
    }
  }
}

function assertMachineProjectAllowed(
  deps: MachineGuardDeps,
  callerHostId: string,
  projectId: string,
  message: string,
): void {
  if (getProjectSourceByHost(deps.db, projectId, callerHostId) !== null) {
    return;
  }
  const hostEnvironments = listEnvironments(deps.db, {
    hostId: callerHostId,
    limit: 1,
    projectId,
    statuses: NON_DESTROYED_ENVIRONMENT_STATUSES,
  });
  if (hostEnvironments.length > 0) {
    return;
  }
  throw new ApiError(403, "machine_host_scope_forbidden", message);
}

function assertMachineProjectAttachmentAllowed(
  deps: MachineGuardDeps,
  callerHostId: string,
  projectId: string,
): void {
  assertMachineProjectAllowed(
    deps,
    callerHostId,
    projectId,
    "Remote hosts can only upload attachments to projects on their own host",
  );
}

export function assertMachinePromptInputAllowed(
  context: GateAuthHeaderReader,
  input: readonly PromptInput[] | undefined,
): void {
  if (getGateAuthKind(context) !== "machine" || input === undefined) return;
  for (const item of input) {
    if (
      item.type === "text" &&
      item.mentions.some((mention) => mention.resource.kind === "plugin")
    ) {
      throw new ApiError(
        403,
        "machine_host_scope_forbidden",
        "Remote hosts cannot resolve plugin mentions",
      );
    }
  }
}

function assertMachineEnvironmentAllowed(
  deps: MachineGuardDeps,
  callerHostId: string,
  environment: CreateThreadEnvironmentArgs,
  options?: {
    projectId?: string;
    parentThreadId?: string;
    sourceThreadId?: string;
  },
): void {
  if (environment.type === "host") {
    if (environment.hostId !== callerHostId) {
      throw new ApiError(
        403,
        "machine_host_scope_forbidden",
        "Remote hosts can only create threads on their own host",
      );
    }
    return;
  }
  if (environment.type === "reuse") {
    const existing = getEnvironment(deps.db, environment.environmentId);
    if (!existing || existing.hostId !== callerHostId) {
      throw new ApiError(
        403,
        "machine_host_scope_forbidden",
        "Remote hosts can only reuse environments on their own host",
      );
    }
    return;
  }
  if (environment.type === "provider") {
    if (
      !MACHINE_ALLOWED_ENVIRONMENT_PROVIDERS.has(
        environment.environmentProviderId,
      ) ||
      environment.machine?.type !== "existing" ||
      environment.machine.hostId !== callerHostId
    ) {
      throw new ApiError(
        403,
        "machine_host_scope_forbidden",
        "Remote hosts can only create built-in environments on their own host",
      );
    }
    return;
  }
  // A text fork drops the parent and resolves project-default on the primary host.
  if (
    environment.type === "project-default" &&
    options?.sourceThreadId === undefined &&
    options?.parentThreadId !== undefined &&
    options?.projectId !== undefined
  ) {
    const parentThread = getThread(deps.db, options.parentThreadId);
    if (
      parentThread !== null &&
      isLiveParentThread({ parentThread }) &&
      parentThread.projectId === options.projectId &&
      threadBelongsToHost(deps.db, parentThread, callerHostId)
    ) {
      return;
    }
  }
  throw new ApiError(
    403,
    "machine_host_scope_forbidden",
    "Remote hosts must target their own enrolled host when creating threads",
  );
}

export function assertMachineThreadCreateAllowed(
  deps: MachineGuardDeps,
  context: GateAuthHeaderReader,
  payload: CreateThreadRequest,
): void {
  if (getGateAuthKind(context) !== "machine") return;
  const callerHostId = requireCallerMachineHostId(deps, context);
  if (payload.executionTarget === "cloud") {
    throw new ApiError(
      403,
      "machine_host_scope_forbidden",
      "Remote hosts cannot create Cloud threads",
    );
  }
  assertMachineProjectAllowed(
    deps,
    callerHostId,
    payload.projectId,
    "Remote hosts can only create threads in projects on their own host",
  );
  assertMachinePromptInputAllowed(context, payload.input);
  assertMachineEnvironmentAllowed(deps, callerHostId, payload.environment, {
    projectId: payload.projectId,
    ...(payload.parentThreadId !== undefined
      ? { parentThreadId: payload.parentThreadId }
      : {}),
    ...(payload.sourceThreadId !== undefined
      ? { sourceThreadId: payload.sourceThreadId }
      : {}),
  });
  if (payload.parentThreadId !== undefined) {
    assertMachineThreadAllowed(deps, context, payload.parentThreadId);
  }
  if (payload.sourceThreadId !== undefined) {
    assertMachineThreadAllowed(deps, context, payload.sourceThreadId);
  }
  if (payload.continuesThreadId !== undefined) {
    assertMachineThreadAllowed(deps, context, payload.continuesThreadId);
  }
}

export function assertMachineThreadForkAllowed(
  deps: MachineGuardDeps,
  context: GateAuthHeaderReader,
  payload: ForkThreadRequest,
): void {
  if (getGateAuthKind(context) !== "machine") return;
  const callerHostId = requireCallerMachineHostId(deps, context);
  if (payload.executionTarget === "cloud") {
    throw new ApiError(
      403,
      "machine_host_scope_forbidden",
      "Remote hosts cannot create Cloud threads",
    );
  }
  assertMachinePromptInputAllowed(context, payload.input);
  assertMachinePromptInputAllowed(context, payload.agentContextSeed);
  assertMachineThreadAllowed(deps, context, payload.sourceThreadId);
  if (payload.environment !== undefined) {
    assertMachineEnvironmentAllowed(deps, callerHostId, payload.environment);
  }
}

export function assertMachineConnectRpcAllowed(
  deps: MachineGuardDeps,
  context: GateAuthHeaderReader,
  method: string,
  input: unknown,
): void {
  if (method !== "expose" && method !== "unexpose") return;
  const callerHostId = requireCallerMachineHostId(deps, context);
  const hostId =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? (input as { hostId?: unknown }).hostId
      : undefined;
  if (hostId !== callerHostId) {
    throw new ApiError(
      403,
      "machine_host_scope_forbidden",
      "Remote hosts can only expose or unexpose ports on their own enrolled host",
    );
  }
}

function selectorMatchesOnlyHost(
  deps: MachineGuardDeps,
  selector: string,
  callerHostId: string,
): boolean {
  const query = selector.trim();
  if (query.length === 0) return false;
  if (query === callerHostId) return true;
  const activeHosts = listHosts(deps.db).filter(
    (host) => host.destroyedAt === null,
  );
  if (activeHosts.some((host) => host.id === query)) {
    return false;
  }
  const lowered = query.toLocaleLowerCase();
  const nameMatches = activeHosts.filter(
    (host) => host.name.toLocaleLowerCase() === lowered,
  );
  return nameMatches.length === 1 && nameMatches[0]!.id === callerHostId;
}

export function scopeMachineConnectCliArgs(
  deps: MachineGuardDeps,
  context: GateAuthHeaderReader,
  argv: string[],
  threadId: string | undefined,
): string[] {
  const subcommand = argv[0];
  if (
    subcommand !== "expose" &&
    subcommand !== "unexpose" &&
    subcommand !== "shares"
  ) {
    return argv;
  }
  const callerHostId = requireCallerMachineHostId(deps, context);
  const flagsStart = subcommand === "shares" ? 1 : 2;
  if (flagsStart === 2) {
    const portArg = argv[1];
    if (portArg === undefined) {
      return argv;
    }
    if (portArg.startsWith("--")) {
      throw new ApiError(
        403,
        "machine_host_scope_forbidden",
        "Remote hosts can only manage port shares on their own enrolled host",
      );
    }
  }

  const hostSelectors: string[] = [];
  const otherFlags: string[] = [];
  const rawFlags = argv.slice(flagsStart);
  for (let index = 0; index < rawFlags.length; index += 1) {
    const arg = rawFlags[index]!;
    if (arg === "--host") {
      const next = rawFlags[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new ApiError(
          403,
          "machine_host_scope_forbidden",
          "Remote hosts can only manage port shares on their own enrolled host",
        );
      }
      hostSelectors.push(next);
      index += 1;
      continue;
    }
    if (arg.startsWith("--host=")) {
      hostSelectors.push(arg.slice("--host=".length));
      continue;
    }
    otherFlags.push(arg);
  }

  if (hostSelectors.length > 0) {
    if (
      !hostSelectors.every((selector) =>
        selectorMatchesOnlyHost(deps, selector, callerHostId),
      )
    ) {
      throw new ApiError(
        403,
        "machine_host_scope_forbidden",
        "Remote hosts can only manage port shares on their own enrolled host",
      );
    }
  } else {
    if (threadId === undefined || threadId.length === 0) {
      throw new ApiError(
        403,
        "machine_host_scope_forbidden",
        "Remote hosts must target their own enrolled host when managing port shares",
      );
    }
    assertMachineThreadAllowed(deps, context, threadId);
  }

  return [
    ...argv.slice(0, flagsStart),
    ...otherFlags,
    `--host=${callerHostId}`,
  ];
}

export function scopeMachineSystemLookupQuery<
  T extends { environmentId?: string; hostId?: string },
>(deps: MachineGuardDeps, context: GateAuthHeaderReader, query: T): T {
  if (getGateAuthKind(context) !== "machine") return query;
  const callerHostId = requireCallerMachineHostId(deps, context);
  if (query.hostId !== undefined && query.hostId !== callerHostId) {
    throw new ApiError(
      403,
      "machine_host_scope_forbidden",
      "Remote hosts can only inspect providers on their own host",
    );
  }
  if (query.environmentId !== undefined) {
    const environment = getEnvironment(deps.db, query.environmentId);
    if (!environment || environment.hostId !== callerHostId) {
      throw new ApiError(
        403,
        "machine_host_scope_forbidden",
        "Remote hosts can only inspect environments on their own host",
      );
    }
  }
  return { ...query, hostId: callerHostId };
}

export function enforceMachineAccessGuard(
  deps: MachineGuardDeps,
  context: Context,
): void {
  if (getGateAuthKind(context) !== "machine") return;
  const rawPathname = new URL(context.req.url).pathname;
  if (rawPathname.length > 1 && rawPathname.endsWith("/")) {
    throw new ApiError(
      403,
      "machine_host_management_forbidden",
      "Remote hosts are not allowed to access this endpoint",
    );
  }
  const path = canonicalMachinePath(rawPathname);
  const method = context.req.method.toUpperCase();
  if (path === null || !isServerMachineAllowedRoute(method, path)) {
    throw new ApiError(
      403,
      "machine_host_management_forbidden",
      "Remote hosts are not allowed to access this endpoint",
    );
  }
  if (!path.startsWith("/api/v1/")) return;

  // Verify the calling machine still matches an active, non-destroyed remote host
  // on every /api/v1/* request so host removal takes effect locally immediately (#4434).
  const callerHostId = requireCallerMachineHostId(deps, context);

  if (method === "POST") {
    const projectAttachment = /^\/api\/v1\/projects\/([^/]+)\/attachments$/u.exec(
      path,
    );
    if (projectAttachment) {
      assertMachineProjectAttachmentAllowed(
        deps,
        callerHostId,
        projectAttachment[1]!,
      );
      return;
    }
  }

  const isThreadCollectionRoute =
    (method === "GET" && MACHINE_ALLOWED_API_GET.has(path)) ||
    (method === "POST" &&
      (path === "/api/v1/threads" ||
        path === "/api/v1/threads/resolve-mentions" ||
        path === "/api/v1/threads/fork"));

  if (!isThreadCollectionRoute) {
    const threadRoute = /^\/api\/v1\/threads\/([^/]+)(?:\/(.+))?$/u.exec(path);
    if (threadRoute) {
      const threadId = threadRoute[1]!;
      const subPath = threadRoute[2];
      assertMachineThreadAllowed(deps, context, threadId, {
        includeDescendants:
          method !== "GET" &&
          (subPath === "archive-all" || subPath === "unarchive"),
      });
      return;
    }
  }

  if (method === "GET") {
    const environmentRoute = /^\/api\/v1\/environments\/([^/]+)$/u.exec(path);
    if (environmentRoute) {
      const environment = getEnvironment(deps.db, environmentRoute[1]!);
      if (!environment || environment.hostId !== callerHostId) {
        throw new ApiError(
          403,
          "machine_host_scope_forbidden",
          "Remote hosts can only access environments on their own host",
        );
      }
    }
  }
}
