import {
  availableModelSchema,
  BRANCH_LIST_LIMIT_MAX,
  BRANCH_LIST_QUERY_MAX_LENGTH,
  clientTurnRequestIdSchema,
  discoveredWorkspacePropertiesSchema,
  dynamicToolSchema,
  FILE_LIST_EXCLUDE_NAME_MAX_LENGTH,
  FILE_LIST_EXCLUDE_NAMES_MAX,
  FILE_LIST_LIMIT_MAX,
  FILE_LIST_QUERY_MAX_LENGTH,
  flattenPromptInputGroups,
  gitBranchNameSchema,
  gitBranchOptionsSchema,
  gitHostPullRequestSchema,
  gitSourceInspectionSchema,
  instructionModeSchema,
  jsonObjectSchema,
  jsonValueSchema,
  pendingInteractionResolutionSchema,
  permissionModeSchema,
  type PromptInput,
  promptInputSchema,
  providerForkSchema,
  providerNativeRootSetSchema,
  rawDiffFileStatSchema,
  runtimeThreadExecutionOptionsSchema,
  terminalColsSchema,
  terminalDataBase64Schema,
  terminalRowsSchema,
  threadGitDiffResponseSchema,
  workspaceDiffTargetSchema,
  workspaceStatusSchema,
} from "@cloudroom/domain";
import {
  count,
  flag,
  nonEmpty,
  num,
  positive,
  text,
} from "@cloudroom/domain/shapes";
import {
  providerHealthResultSchema,
  providerInstallationStatusSchema,
  type ProviderUsage,
  providerUsageResultSchema,
} from "@cloudroom/provider-bridge-protocol";
import { z } from "zod";
import {
  type DesktopBrowserCommand,
  desktopBrowserCommandSchema,
  desktopBrowserResultSchemas,
} from "./desktop-tabs.js";
import {
  HOST_ARTIFACT_MAX_BYTES,
  pathsExistRequestSchema,
  pathsExistResponseSchema,
  pickFolderResponseSchema,
  providerCliInstallActionKindSchema,
  providerCliInstallEventSchema,
  workspaceResolutionFailureSchema,
} from "./local-api.js";

export {
  BRANCH_LIST_LIMIT_MAX,
  BRANCH_LIST_QUERY_MAX_LENGTH,
  FILE_LIST_EXCLUDE_NAME_MAX_LENGTH,
  FILE_LIST_EXCLUDE_NAMES_MAX,
  FILE_LIST_LIMIT_MAX,
  FILE_LIST_QUERY_MAX_LENGTH,
} from "@cloudroom/domain";
export {
  type ProviderHealth,
  type ProviderHealthResult,
  providerHealthSchema,
  type ProviderUsage,
  type ProviderUsageResult,
  type ProviderUsageWindow,
  providerUsageWindowSchema,
} from "@cloudroom/provider-bridge-protocol";

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const sha256 = text.regex(/^[a-f0-9]{64}$/u);
const skillName = text
  .max(64)
  .regex(/^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u);
const artifact = {
  digest: sha256,
  byteLength: positive.max(HOST_ARTIFACT_MAX_BYTES),
};
/** The longest delay a Node timer takes. */
const timeoutMs = positive.max(2 ** 31 - 1);

export const workspaceContextSchema = z.object({ workspacePath: nonEmpty });
export type WorkspaceContext = z.infer<typeof workspaceContextSchema>;

export const hostDaemonConnectTunnelIdentitySchema = z.strictObject({
  label: nonEmpty
    .max(63)
    .regex(DNS_LABEL)
    .refine((label) => !/--/.test(label)),
  baseDomain: nonEmpty.refine(
    (domain) =>
      URL.canParse(`https://${domain}`) &&
      new URL(`https://${domain}`).host === domain,
  ),
});
export type HostDaemonConnectTunnelIdentity = z.infer<
  typeof hostDaemonConnectTunnelIdentitySchema
>;

const skill = { name: skillName, description: nonEmpty.max(1024) };
const skillPaths = { sourceRootPath: nonEmpty, skillFilePath: nonEmpty };
export const hostDaemonInjectedSkillSourceSchema = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({
      ...skill,
      kind: z.literal("tree"),
      treeHash: sha256,
      entryPath: nonEmpty,
      sourceType: z.enum(["builtin", "data-dir"]),
    }),
    z.strictObject({
      ...skill,
      kind: z.literal("workspace-path"),
      sourceType: z.literal("project"),
      ...skillPaths,
    }),
    z.strictObject({
      ...skill,
      kind: z.literal("host-path"),
      sourceType: z.enum(["shared-user", "shared-project"]),
      ...skillPaths,
    }),
  ],
);
export type HostDaemonInjectedSkillSource = z.infer<
  typeof hostDaemonInjectedSkillSourceSchema
>;

const bridgeLaunch = z.strictObject({
  pluginId: nonEmpty,
  source: z.strictObject({ kind: z.literal("artifact"), ...artifact }),
  capabilities: z.strictObject({
    providerInstallation: flag,
    supportsServiceTier: flag,
    permissionModes: z.array(permissionModeSchema).min(1),
    supportsThreadArchive: flag,
    supportsThreadRename: flag,
    fork: providerForkSchema,
  }),
  providerOptions: jsonObjectSchema,
  envPassthrough: z.array(nonEmpty),
});
export type HostDaemonBridgeLaunch = z.infer<typeof bridgeLaunch>;

export const hostDaemonContributedEnvEntrySchema = z.strictObject({
  name: text.regex(/^[A-Z_][A-Z0-9_]*$/u),
  value: z.union([text, z.strictObject({ serverPath: text.startsWith("/") })]),
  source: z.union([
    z.strictObject({ plugin: nonEmpty }),
    z.strictObject({ core: z.enum(["machine-git", "machine-environment"]) }),
  ]),
  reason: text,
  /** Cloudroom's DeepAPI key for a host without its own; the host drops it when it has one (#3119). */
  deepapiFallback: z.literal(true).optional(),
});
export type HostDaemonContributedEnvEntry = z.infer<
  typeof hostDaemonContributedEnvEntrySchema
>;
const contributedEnv = z.array(hostDaemonContributedEnvEntrySchema);

export type HostDaemonCommandEnvironmentLane = "read" | "write";
interface Rules {
  /** Safe to send again. */
  retry?: true;
  lane?: HostDaemonCommandEnvironmentLane;
  /** Send waiting events before the result. */
  flush?: true | "when-initiated";
}

const command = <
  T extends string,
  C extends z.ZodType,
  R extends z.ZodType,
  const O extends Rules = {},
>(
  name: T,
  schema: (type: z.ZodLiteral<T>) => C,
  result: R,
  rules = {} as O,
) => ({ type: name, command: schema(z.literal(name)), result, rules });

const empty = z.object({});
const strictEmpty = z.strictObject({});
const strictOk = z.strictObject({ ok: z.literal(true) });
const checkpoint = z.strictObject({
  providerCheckpointId: nonEmpty.nullable(),
});
const project = z.strictObject({
  path: nonEmpty,
  gitRemoteUrl: nonEmpty.nullable(),
});

const environment = { environmentId: nonEmpty };
const thread = { ...environment, threadId: nonEmpty };
const workspace = { ...environment, workspaceContext: workspaceContextSchema };
const providerThread = { providerId: nonEmpty, providerThreadId: nonEmpty };

const agent = {
  workspaceContext: workspaceContextSchema,
  projectId: nonEmpty,
  providerId: nonEmpty,
  bridgeLaunch,
};
const agentSetup = {
  instructions: nonEmpty,
  dynamicTools: z.array(dynamicToolSchema),
  contributedEnv: contributedEnv.default([]),
  injectedSkillSources: z.array(hostDaemonInjectedSkillSourceSchema),
  disallowedTools: z.array(text).optional(),
  instructionMode: instructionModeSchema,
};
const launch = {
  ...thread,
  ...agent,
  options: runtimeThreadExecutionOptionsSchema,
  ...agentSetup,
};
const resume = {
  options: runtimeThreadExecutionOptionsSchema,
  bridgeLaunch,
  resumeContext: z.strictObject({
    ...agent,
    ...agentSetup,
    providerThreadId: nonEmpty.nullable(),
  }),
};

const inputGroups = z
  .array(z.array(promptInputSchema).min(1))
  .min(1)
  .optional();
const groupsMatchInput = (turn: {
  input: PromptInput[];
  inputGroups?: PromptInput[][] | undefined;
}) =>
  !turn.inputGroups ||
  JSON.stringify(flattenPromptInputGroups(turn.inputGroups)) ===
    JSON.stringify(turn.input);
const groupsMismatch = {
  path: ["inputGroups"],
  message: "input must match the flattened inputGroups",
};
const openTurn = {
  expectedTurnId: nonEmpty.nullable(),
  interrupt: flag.optional(),
};

const threadStop = command(
  "thread.stop",
  (type) =>
    z.strictObject({
      ...thread,
      type,
      intent: z.enum(["interrupt", "release"]),
      immediate: flag.optional(),
      /** The user's own Stop: the agent may stay alive once its turn has ended. */
      keepSession: flag.optional(),
    }),
  checkpoint,
  { flush: true },
);
export const threadStopCommandSchema = threadStop.command;

const settledCommands = [
  command(
    "thread.rewind.discard",
    (type) => z.strictObject({ ...thread, type, leaseId: nonEmpty }),
    empty,
    { lane: "read", flush: true },
  ),
  command(
    "thread.rewind.prepare",
    (type) =>
      z.strictObject({
        ...launch,
        type,
        leaseId: nonEmpty,
        sourceProviderThreadId: nonEmpty,
        retainThroughProviderCheckpoint: nonEmpty,
      }),
    z.object({ providerThreadId: nonEmpty }),
    { lane: "read", flush: true },
  ),
  command(
    "thread.start",
    (type) =>
      z
        .strictObject({
          ...launch,
          type,
          requestId: clientTurnRequestIdSchema,
          input: z.array(promptInputSchema),
          inputGroups,
          threadStoragePath: nonEmpty.optional(),
          fork: z
            .object({
              sourceProviderThreadId: nonEmpty,
              sourceProviderCheckpointId: nonEmpty.optional(),
            })
            .optional(),
          /** A message edit replaces this native session and keeps its Goal (#857). */
          replacesProviderThreadId: nonEmpty.optional(),
        })
        .refine((start) => start.input.length > 0 || start.fork, {
          path: ["input"],
          message: "input must contain at least one entry",
        })
        .refine(groupsMatchInput, groupsMismatch),
    z.object({ providerThreadId: nonEmpty }),
    { lane: "read", flush: true },
  ),
  command(
    "turn.submit",
    (type) =>
      z
        .strictObject({
          ...thread,
          type,
          requestId: clientTurnRequestIdSchema,
          input: z.array(promptInputSchema).min(1),
          inputGroups,
          ...resume,
          target: z.discriminatedUnion("mode", [
            z.object({ mode: z.literal("start") }),
            z.object({ mode: z.literal("auto"), ...openTurn }),
            z.object({ mode: z.literal("steer"), ...openTurn }),
          ]),
        })
        .refine(groupsMatchInput, groupsMismatch),
    z.object({ appliedAs: z.enum(["new-turn", "steer"]) }),
    { lane: "read", flush: true },
  ),
  threadStop,
  command(
    "thread.teleport",
    (type) =>
      z.strictObject({
        ...thread,
        workspaceContext: workspaceContextSchema,
        type,
        transferId: text.regex(/^[a-zA-Z0-9_-]{1,64}$/),
        /** `size`: each saved conversation's size, asked before anything stops (#2280). */
        action: z.enum(["capture", "read", "import", "size"]),
        sessions: z
          .array(
            z.object({
              threadId: text.regex(/^[a-zA-Z0-9_-]+$/),
              nativeId: text.regex(/^[a-zA-Z0-9_-]+$/),
              harness: z.enum([
                "codex",
                "pi",
                "claude-code",
                "cursor",
                "opencode",
                "antigravity",
                "grok",
              ]),
              /** An archived child that never started, left out when it saved no conversation (#1767). */
              optional: flag.optional(),
            }),
          )
          .optional(),
        file: text.optional(),
        attachments: z.array(text).optional(),
        keepImages: flag.optional(),
        extraText: text.max(256 * 1024 * 1024).optional(),
        index: count.optional(),
        offset: count.optional(),
      }),
    z.strictObject({
      nativeId: text.optional(),
      files: z
        .array(
          z.object({
            path: text,
            size: count,
            sha256: text,
            kind: z.enum([
              "native",
              "lineage",
              "context",
              "project",
              "attachment",
            ]),
            executable: flag,
            symlink: flag.optional(),
            origin: text.optional(),
          }),
        )
        .optional(),
      omitted: z.array(text).optional(),
      data: text.optional(),
      sha256: text.optional(),
      size: count.optional(),
      pending: flag.optional(),
    }),
    { lane: "read", flush: true },
  ),
  command(
    "thread.storage.delete",
    (type) => z.strictObject({ ...thread, type }),
    checkpoint,
    { flush: true },
  ),
  command(
    "thread.goal.clear",
    (type) => z.strictObject({ ...thread, type, ...resume }),
    z.strictObject({ cleared: flag }),
    { lane: "read", flush: true },
  ),
  command(
    "thread.goal.set",
    (type) =>
      z.strictObject({
        ...thread,
        type,
        status: z.enum(["active", "paused"]).optional(),
        objective: text.trim().min(1).optional(),
        ...resume,
      }),
    strictEmpty,
    { lane: "read", flush: true },
  ),
  command(
    "thread.plan.cancel",
    (type) => z.strictObject({ ...thread, type, expectedTurnId: nonEmpty }),
    z.strictObject({ cancelled: flag }),
    { flush: true },
  ),
  command(
    "thread.rename",
    (type) => z.strictObject({ ...thread, type, title: nonEmpty }),
    empty,
  ),
  command(
    "thread.archive",
    (type) =>
      z.strictObject({
        ...thread,
        workspaceContext: workspaceContextSchema,
        type,
        ...providerThread,
        bridgeLaunch,
      }),
    empty,
    { lane: "write" },
  ),
  command(
    "thread.processes.stop",
    (type) => z.strictObject({ ...thread, type }),
    z.strictObject({ stopped: count }),
  ),
  command(
    "thread.unarchive",
    (type) =>
      z.strictObject({ ...thread, type, ...providerThread, bridgeLaunch }),
    empty,
    { lane: "write" },
  ),
  command(
    "interactive.resolve",
    (type) =>
      z.strictObject({
        ...thread,
        type,
        interactionId: nonEmpty,
        ...providerThread,
        providerRequestId: nonEmpty,
        resolution: pendingInteractionResolutionSchema,
      }),
    empty,
    { flush: true },
  ),
  command(
    "environment.attach",
    (type) =>
      z.strictObject({
        ...environment,
        type,
        initiator: z
          .strictObject({ threadId: nonEmpty, provisioningId: nonEmpty })
          .nullable(),
        path: nonEmpty,
        setupScriptTimeoutMs: positive.nullable(),
        /** Lifecycle hooks are read from Git at the merge base of HEAD and this branch (the default branch when null), never from the folder's files. */
        hookBaseBranch: gitBranchNameSchema.nullish(),
        contributedEnv,
      }),
    discoveredWorkspacePropertiesSchema,
    { lane: "write", flush: "when-initiated" },
  ),
  command(
    "project.clone",
    (type) =>
      z.strictObject({
        type,
        operationId: nonEmpty,
        contributedEnv: contributedEnv.default([]),
        remoteUrl: nonEmpty,
        projectSlug: nonEmpty,
        targetPath: nonEmpty.optional(),
      }),
    project,
  ),
  command(
    "environment.attach.cancel",
    (type) => z.strictObject({ ...environment, type }),
    z.object({ aborted: flag }),
    { flush: true },
  ),
  command(
    "workspace.commit",
    (type) => z.strictObject({ ...workspace, type, message: nonEmpty }),
    z.object({ commitSha: nonEmpty, commitSubject: nonEmpty }),
    { lane: "write" },
  ),
  command(
    "workspace.pull_request_action",
    (type) => {
      const action = { ...workspace, type };
      return z.discriminatedUnion("operation", [
        z.strictObject({ ...action, operation: z.literal("ready") }),
        z.strictObject({ ...action, operation: z.literal("draft") }),
        z.strictObject({
          ...action,
          operation: z.literal("merge"),
          method: z.enum(["merge", "squash", "rebase"]),
        }),
      ]);
    },
    strictEmpty,
    { lane: "write" },
  ),
] as const;

const rootPath = nonEmpty.optional();
const cwd = nonEmpty.nullable();
const bridge = { providerId: nonEmpty, bridgeLaunch, cwd: nonEmpty.optional() };
const listing = {
  path: nonEmpty,
  query: text.max(FILE_LIST_QUERY_MAX_LENGTH).optional(),
  limit: positive.max(FILE_LIST_LIMIT_MAX),
};
const listingFilter = {
  includeHidden: flag,
  respectGitIgnore: flag,
  excludeNames: z
    .array(nonEmpty.max(FILE_LIST_EXCLUDE_NAME_MAX_LENGTH))
    .max(FILE_LIST_EXCLUDE_NAMES_MAX),
};
const pathKind = z.enum(["file", "directory"]);
const nativeSkills = {
  providerId: nonEmpty,
  cwd,
  nativeRoots: providerNativeRootSetSchema,
};
const pluginHost = { pluginId: nonEmpty, generation: nonEmpty };

const fileFacts = {
  contentEncoding: z.enum(["base64", "utf8"]),
  mimeType: text.optional(),
  sizeBytes: count,
  modifiedAtMs: num.nonnegative().optional(),
  sha256: text,
};
const fileContent = z.object({ path: text, content: text, ...fileFacts });

const workspaceResult = <F extends z.ZodRawShape>(fields: F) =>
  z.discriminatedUnion("outcome", [
    z.strictObject({ outcome: z.literal("available"), ...fields }),
    z.strictObject({
      outcome: z.literal("unavailable"),
      failure: workspaceResolutionFailureSchema,
    }),
  ]);

/** Reads the old "bb-" names as today's "room-" names. */
const currentName = <T extends string>(name: T) =>
  name.replace(/^bb-/, "room-") as T extends `bb-${infer Rest}`
    ? `room-${Rest}`
    : T;

const isProvider = (scope: string) => scope.startsWith("provider-");

const terminal = { terminalId: nonEmpty };
export const hostDaemonTerminalOutputChunkSchema = z.strictObject({
  seq: count,
  dataBase64: terminalDataBase64Schema,
});

const rpcCommands = [
  /** Terminals live on the computer. The server remembers them and passes their output along. */
  command(
    "terminal.open",
    (type) =>
      z.strictObject({
        type,
        ...terminal,
        cols: terminalColsSchema,
        rows: terminalRowsSchema,
        contributedEnv,
        threadId: nonEmpty.optional(),
        projectId: nonEmpty.optional(),
        threadStoragePath: nonEmpty.optional(),
        target: z.discriminatedUnion("kind", [
          z.strictObject({ kind: z.literal("workspace"), ...workspace }),
          z.strictObject({ kind: z.literal("host_path"), cwd }),
          z.strictObject({
            kind: z.literal("cloud"),
            url: z.url(),
            token: nonEmpty,
            gateToken: nonEmpty.optional(),
            session: nonEmpty.nullable(),
          }),
        ]),
        start: z.discriminatedUnion("mode", [
          z.strictObject({ mode: z.literal("shell") }),
          z.strictObject({ mode: z.literal("command"), command: nonEmpty }),
          z.strictObject({
            mode: z.literal("argv"),
            argv: z.array(text.max(10_000)).min(1).max(256),
          }),
        ]),
      }),
    z.strictObject({ title: nonEmpty, initialCwd: nonEmpty }),
  ),
  /** The newest `tailBytes` of what it printed from `sinceSeq` on. */
  command(
    "terminal.read",
    (type) =>
      z.strictObject({
        type,
        ...terminal,
        sinceSeq: count,
        tailBytes: positive.max(4 * 1024 * 1024),
      }),
    z.strictObject({
      chunks: z.array(hostDaemonTerminalOutputChunkSchema),
      nextSeq: count,
    }),
  ),
  /** Every terminal it still knows. One with an `exitCode` ended by itself. */
  command(
    "terminal.list",
    (type) => z.strictObject({ type }),
    z.strictObject({
      terminals: z.array(
        z.strictObject({
          ...terminal,
          exitCode: num.int().nullable().optional(),
        }),
      ),
    }),
  ),
  command(
    "host.list_files",
    (type) => z.object({ type, ...listing, ...listingFilter }),
    z.object({
      files: z.array(z.object({ path: text, name: text })),
      truncated: flag,
    }),
    { retry: true },
  ),
  command(
    "host.list_paths",
    (type) =>
      z
        .object({
          type,
          ...listing,
          includeFiles: flag,
          includeDirectories: flag,
          ...listingFilter,
        })
        .refine(
          (list) => list.includeFiles || list.includeDirectories,
          "At least one path kind must be included",
        ),
    z.object({
      paths: z.array(
        z.object({
          kind: pathKind,
          path: text,
          name: text,
          score: num,
          positions: z.array(count),
        }),
      ),
      truncated: flag,
    }),
    { retry: true },
  ),
  /** Windows: `claude setup-token` in the daemon's own pseudo-terminal, readable only through this command (Connect Claude). */
  command(
    "claude.setup_token",
    (type) =>
      z.strictObject({
        type,
        action: z.enum(["start", "read", "input", "cancel"]),
        runId: text.regex(/^[A-Za-z0-9_-]{1,64}$/),
        binary: nonEmpty.optional(),
        input: nonEmpty.max(2048).optional(),
      }),
    z.strictObject({
      state: z.enum(["running", "exited", "missing"]),
      url: text.nullable(),
      token: text.nullable(),
      screen: z.array(text).max(20),
    }),
  ),
  command(
    "host.mkdir",
    (type) =>
      z.strictObject({ type, path: nonEmpty, rootPath, recursive: flag }),
    strictOk,
  ),
  command(
    "host.move_path",
    (type) =>
      z.strictObject({
        type,
        sourcePath: nonEmpty,
        destinationPath: nonEmpty,
        rootPath,
      }),
    strictOk,
  ),
  command(
    "host.remove_path",
    (type) =>
      z.strictObject({ type, path: nonEmpty, rootPath, recursive: flag }),
    strictOk,
  ),
  command(
    "host.browse_directory",
    (type) =>
      z.object({
        type,
        path: nonEmpty.optional(),
        /** Folders anywhere under `path` whose names match, best first. Empty only warms the search. */
        search: text.max(200).optional(),
      }),
    z.object({
      directory: text,
      parent: text.nullable(),
      entries: z.array(
        z.object({
          kind: pathKind,
          name: text,
          path: text,
          /** Folders: when they were last used, from the folder and its Git index. */
          activityAt: num.optional(),
          /** Folders: a Git repo, or a worktree or submodule of another repo (`.git` is a file). */
          git: z.enum(["repo", "worktree"]).optional(),
        }),
      ),
      roots: z.array(text),
    }),
    { retry: true },
  ),
  command(
    "host.paths_exist",
    (type) => z.strictObject({ ...pathsExistRequestSchema.shape, type }),
    pathsExistResponseSchema,
    { retry: true },
  ),
  command(
    "project.inspect",
    (type) => z.strictObject({ type, path: nonEmpty }),
    project,
    { retry: true },
  ),
  command(
    "project.clone_default_path",
    (type) => z.strictObject({ type, projectSlug: nonEmpty }),
    z.strictObject({ path: nonEmpty }),
    { retry: true },
  ),
  command(
    "host.pick_folder",
    (type) => z.strictObject({ type }),
    pickFolderResponseSchema,
  ),
  command(
    "host.run_script",
    (type) =>
      z.strictObject({
        type,
        /** One of the server's own Node scripts, never text from a request. It must run no project code: it runs outside every sandbox, and sandboxed agents can write projects. */
        script: nonEmpty,
        timeoutMs,
      }),
    z.strictObject({ stdout: text }),
  ),
  command(
    "environment.hook.run",
    (type) =>
      z.strictObject({
        type,
        contributedEnv: contributedEnv.default([]),
        resumeOnly: flag.default(false),
        operationId: nonEmpty,
        /** Names the hooks saved at this environment's first setup: the only ones that run. */
        environmentId: nonEmpty,
        path: nonEmpty,
        kind: z.enum(["setup", "teardown"]),
        timeoutMs,
      }),
    empty,
  ),
  command(
    "environment.hook.cancel",
    (type) => z.strictObject({ type, operationId: nonEmpty }),
    z.strictObject({ status: z.enum(["unknown", "terminated"]) }),
    { retry: true },
  ),
  command(
    "plugin.host.call",
    (type) =>
      z.strictObject({
        type,
        contributedEnv: contributedEnv.default([]),
        ...pluginHost,
        artifact: z.strictObject(artifact),
        callId: nonEmpty,
        method: nonEmpty,
        input: jsonValueSchema,
        timeoutMs,
      }),
    z.strictObject({ output: jsonValueSchema }),
  ),
  command(
    "plugin.host.cancel",
    (type) => z.strictObject({ type, ...pluginHost, callId: nonEmpty }),
    z.strictObject({ cancelled: flag }),
    { retry: true },
  ),
  command(
    "plugin.host.dispose",
    (type) => z.strictObject({ type, ...pluginHost }),
    z.strictObject({ disposed: flag }),
    { retry: true },
  ),
  command(
    "connect-tunnel.ensure-identity",
    (type) => z.strictObject({ type }),
    hostDaemonConnectTunnelIdentitySchema,
    { retry: true },
  ),
  command(
    "host.list_commands",
    (type) => z.strictObject({ type, ...nativeSkills }),
    z.object({
      commands: z.array(
        z.object({
          name: text,
          source: z.enum(["skill", "command"]),
          origin: z.enum(["project", "user"]),
          description: text.nullable(),
          argumentHint: text.nullable(),
        }),
      ),
    }),
    { retry: true },
  ),
  command(
    "host.list_skills",
    (type) => z.strictObject({ type, ...nativeSkills }),
    z.object({
      skills: z.array(
        z.object({
          id: text.regex(/^skill_[a-f0-9]{64}$/u),
          name: text,
          description: text.nullable(),
          filePath: text,
          rootKind: z
            .enum([
              "room-project",
              "room-data-dir",
              "room-builtin",
              "bb-project",
              "bb-data-dir",
              "bb-builtin",
              "provider-project",
              "provider-user",
              "shared-project",
              "shared-user",
              "plugin",
            ])
            .transform(currentName),
          linked: flag,
          /** Linked skills: the skill folder with symlinks resolved. */
          realDirectoryPath: text.optional(),
        }),
      ),
    }),
    { retry: true },
  ),
  command(
    "host.delete_skill",
    (type) =>
      z
        .strictObject({
          type,
          scope: z
            .enum([
              "room-user",
              "room-project",
              "bb-user",
              "bb-project",
              "provider-user",
              "provider-project",
            ])
            .transform(currentName),
          name: nonEmpty,
          cwd,
          rootPath: nonEmpty.nullable(),
        })
        .refine(
          (skill) => skill.scope !== "room-project" || skill.cwd !== null,
          {
            path: ["cwd"],
            message: "cwd is required to delete a room-project skill",
          },
        )
        .refine((skill) => isProvider(skill.scope) || skill.rootPath === null, {
          path: ["rootPath"],
          message: "rootPath must be null for a room skill",
        })
        .refine(
          (skill) => !isProvider(skill.scope) || skill.rootPath !== null,
          {
            path: ["rootPath"],
            message: "rootPath is required for a provider skill",
          },
        ),
    z.object({ deletedPath: text }),
  ),
  command(
    "host.write_skill",
    (type) =>
      z
        .strictObject({
          type,
          scope: z
            .enum(["room-user", "room-project", "bb-user", "bb-project"])
            .transform(currentName),
          name: nonEmpty,
          cwd,
          content: nonEmpty.max(1_000_000),
          expectedSha256: sha256,
        })
        .refine(
          (skill) => skill.scope !== "room-project" || skill.cwd !== null,
          {
            path: ["cwd"],
            message: "cwd is required to edit a room-project skill",
          },
        ),
    z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("written"), filePath: text, sha256 }),
      z.object({
        outcome: z.literal("conflict"),
        currentSha256: sha256.nullable(),
      }),
    ]),
  ),
  command(
    "host.install_global_skills",
    (type) =>
      z.strictObject({
        type,
        skills: z
          .array(
            z.strictObject({
              name: skillName,
              treeHash: sha256,
              entryPath: nonEmpty,
            }),
          )
          .min(1)
          .max(64),
      }),
    z.strictObject({
      installations: z.array(z.strictObject({ name: text, path: text })),
    }),
  ),
  command(
    "host.global_skills_status",
    (type) =>
      z.strictObject({ type, names: z.array(skillName).min(1).max(64) }),
    z.strictObject({
      entries: z.array(
        z.strictObject({ name: text, path: text, treeHash: sha256.nullable() }),
      ),
    }),
    { retry: true },
  ),
  command(
    "host.inspect_git_source",
    (type) =>
      z.strictObject({
        type,
        path: nonEmpty,
        remoteRefresh: z.enum(["background", "blocking"]),
      }),
    gitSourceInspectionSchema,
    { retry: true },
  ),
  command(
    "host.list_branch_options",
    (type) =>
      z.strictObject({
        type,
        path: nonEmpty,
        query: text.max(BRANCH_LIST_QUERY_MAX_LENGTH).optional(),
        selectedBranch: gitBranchNameSchema.optional(),
        limit: positive.max(BRANCH_LIST_LIMIT_MAX),
        remoteRefresh: z.enum(["background", "none"]),
      }),
    gitBranchOptionsSchema,
    { retry: true },
  ),
  command(
    /** A folder's real path, every link above it resolved. The folder itself must not be a link. A file preview lease
     *  keeps it and reads only inside it (`pinnedRoot` on `host.read_file`). */
    "host.real_folder",
    (type) => z.strictObject({ type, path: nonEmpty }),
    z.strictObject({ path: nonEmpty }),
    { retry: true },
  ),
  command(
    "host.file_metadata",
    (type) => z.strictObject({ type, path: nonEmpty, rootPath }),
    z.object({ path: text, modifiedAtMs: num.nonnegative(), sizeBytes: count }),
    { retry: true },
  ),
  command(
    "host.read_file",
    (type) =>
      z
        .object({
          type,
          path: nonEmpty,
          rootPath,
          /** `rootPath` is a real path fixed when the user opened a file preview: refuse the read when a link now
           *  leads anywhere along it (docs/scopes/security.md). */
          pinnedRoot: z.literal(true).optional(),
          ref: nonEmpty.optional(),
          ifNoneMatch: z
            .discriminatedUnion("kind", [
              z.strictObject({ kind: z.literal("any") }),
              z.strictObject({
                kind: z.literal("sha256"),
                values: z.array(sha256).min(1),
              }),
            ])
            .optional(),
        })
        .refine(
          (file) => file.ref === undefined || file.rootPath !== undefined,
          {
            path: ["rootPath"],
            message: "rootPath is required when ref is set",
          },
        )
        .refine(
          (file) =>
            file.pinnedRoot === undefined || file.rootPath !== undefined,
          {
            path: ["rootPath"],
            message: "rootPath is required when pinnedRoot is set",
          },
        ),
    z.union([
      fileContent,
      z.object({ path: text, ...fileFacts, notModified: z.literal(true) }),
    ]),
    { retry: true },
  ),
  command(
    "host.read_file_relative",
    (type) =>
      z.strictObject({
        type,
        rootPath: nonEmpty,
        path: nonEmpty,
        dotfiles: z.enum(["allow", "deny"]),
      }),
    fileContent,
    { retry: true },
  ),
  command(
    "host.write_file",
    (type) =>
      z.strictObject({
        type,
        path: nonEmpty,
        rootPath,
        content: text,
        contentEncoding: z.enum(["utf8", "base64"]),
        createParents: flag,
        expectedSha256: text.nullish(),
        mode: count.max(0o777).optional(),
      }),
    z.discriminatedUnion("outcome", [
      z.strictObject({
        outcome: z.literal("written"),
        sha256: text,
        sizeBytes: count,
      }),
      z.strictObject({
        outcome: z.literal("conflict"),
        currentSha256: text.nullable(),
      }),
    ]),
  ),
  command(
    "provider.list_models",
    (type) =>
      z.object({
        type,
        ...bridge,
        restart: flag.optional(),
        /** Skips the bridge's own cached list, as after the agent refused a listed model (#1236). Older hosts ignore it. */
        fresh: flag.optional(),
        /** The login this provider's threads run on (`providerLoginEnv`). Older hosts ignore it and use their own. */
        env: z.record(text, text).default({}),
      }),
    z.object({
      models: z.array(availableModelSchema),
      selectedOnlyModels: z.array(availableModelSchema),
      signedOut: flag.optional(),
    }),
    { retry: true },
  ),
  command(
    "provider.health",
    (type) => z.strictObject({ type, ...bridge }),
    providerHealthResultSchema,
    { retry: true },
  ),
  command(
    "provider.installation.status",
    (type) =>
      z.strictObject({
        type,
        ...bridge,
        requirement: z.literal("thread_rewind").optional(),
      }),
    providerInstallationStatusSchema,
    { retry: true },
  ),
  command(
    "provider.installation.run",
    (type) =>
      z.strictObject({
        type,
        providerId: nonEmpty,
        action: providerCliInstallActionKindSchema,
        bridgeLaunch,
        cwd: nonEmpty.optional(),
      }),
    z.strictObject({ events: z.array(providerCliInstallEventSchema) }),
  ),
  command(
    "provider.usage",
    (type) => z.strictObject({ type, ...bridge }),
    providerUsageResultSchema,
    { retry: true },
  ),
  command(
    "workspace.status",
    (type) =>
      z.strictObject({
        ...workspace,
        type,
        mergeBaseBranch: gitBranchNameSchema.optional(),
        maxUntrackedLineStatFiles: positive,
        maxUntrackedLineStatBytes: positive,
      }),
    workspaceResult({ workspaceStatus: workspaceStatusSchema }),
    { retry: true, lane: "read" },
  ),
  command(
    "workspace.diff",
    (type) =>
      z.strictObject({
        ...workspace,
        type,
        target: workspaceDiffTargetSchema,
        maxDiffBytes: positive,
        maxFileListBytes: positive,
        maxUntrackedFiles: positive,
      }),
    workspaceResult({ diff: threadGitDiffResponseSchema }),
    { retry: true, lane: "read" },
  ),
  command(
    "workspace.diffFiles",
    (type) =>
      z.strictObject({
        ...workspace,
        type,
        target: workspaceDiffTargetSchema,
        maxFiles: positive,
      }),
    workspaceResult({
      files: z.array(rawDiffFileStatSchema),
      shortstat: text,
      mergeBaseRef: text.nullable(),
      truncated: flag,
    }),
    { retry: true, lane: "read" },
  ),
  command(
    "workspace.diffPatch",
    (type) =>
      z.strictObject({
        ...workspace,
        type,
        target: workspaceDiffTargetSchema,
        paths: z.array(text),
        maxBytesPerFile: positive,
      }),
    workspaceResult({
      patches: z.array(
        z.strictObject({
          path: text,
          patch: text,
          truncated: flag,
          error: text.optional(),
        }),
      ),
    }),
    { retry: true, lane: "read" },
  ),
  command(
    "workspace.pull_request",
    (type) => z.strictObject({ ...workspace, type }),
    z.discriminatedUnion("outcome", [
      z.strictObject({
        outcome: z.literal("available"),
        pullRequest: gitHostPullRequestSchema,
      }),
      z.strictObject({ outcome: z.literal("absent") }),
      z.strictObject({ outcome: z.literal("unavailable"), message: nonEmpty }),
    ]),
    { retry: true },
  ),
] as const;

type SettledRow = (typeof settledCommands)[number];
type RpcRow = (typeof rpcCommands)[number];

const resultsByType = <R extends SettledRow | RpcRow>(rows: readonly R[]) =>
  Object.fromEntries(rows.map((row) => [row.type, row.result])) as {
    [Row in R as Row["type"]]: Row["result"];
  };
export const hostDaemonCommandResultSchemaByType =
  resultsByType(settledCommands);
export const hostDaemonOnlineRpcResultSchemaByType = {
  ...desktopBrowserResultSchemas,
  ...resultsByType(rpcCommands),
};

export type HostDaemonSettledCommandType =
  keyof typeof hostDaemonCommandResultSchemaByType;
export type HostDaemonOnlineRpcCommandType =
  keyof typeof hostDaemonOnlineRpcResultSchemaByType;
export type HostDaemonRpcCommandType =
  | HostDaemonSettledCommandType
  | HostDaemonOnlineRpcCommandType;

export const HOST_DAEMON_ONLINE_RPC_COMMAND_TYPES = Object.keys(
  hostDaemonOnlineRpcResultSchemaByType,
) as HostDaemonOnlineRpcCommandType[];
const settledTypes = new Set<unknown>(settledCommands.map((row) => row.type));
const rpcTypes = new Set<unknown>(HOST_DAEMON_ONLINE_RPC_COMMAND_TYPES);

const hostDaemonSettledCommandTypeSchema =
  z.custom<HostDaemonSettledCommandType>((type) => settledTypes.has(type));
export const hostDaemonRpcCommandTypeSchema = z.union([
  z.custom<HostDaemonOnlineRpcCommandType>((type) => rpcTypes.has(type)),
  hostDaemonSettledCommandTypeSchema,
]);

type CommandsByType<R extends SettledRow | RpcRow> = {
  [Row in R as Row["type"]]: z.infer<Row["command"]>;
};
type RetryableRow = Extract<RpcRow, { rules: { retry: true } }>;
export type HostDaemonCommand =
  CommandsByType<SettledRow>[HostDaemonSettledCommandType];
export type HostDaemonOnlineRpcCommand =
  | DesktopBrowserCommand
  | CommandsByType<RpcRow>[RpcRow["type"]];
export type HostDaemonRetryableOnlineRpcCommand =
  CommandsByType<RetryableRow>[RetryableRow["type"]];
export type HostDaemonRpcCommand =
  | HostDaemonCommand
  | HostDaemonOnlineRpcCommand;

export const hostDaemonCommandSchema: z.ZodType<HostDaemonCommand> = z.union(
  settledCommands.map((row) => row.command),
);
export const hostDaemonOnlineRpcCommandSchema: z.ZodType<HostDaemonOnlineRpcCommand> =
  z.union([
    ...desktopBrowserCommandSchema.options,
    ...rpcCommands.map((row) => row.command),
  ]);
/** Online calls first: they come far more often. */
export const hostDaemonRpcCommandSchema = z.union([
  hostDaemonOnlineRpcCommandSchema,
  hostDaemonCommandSchema,
]);

export type HostDaemonCommandResult<
  T extends HostDaemonSettledCommandType = HostDaemonSettledCommandType,
> = z.infer<(typeof hostDaemonCommandResultSchemaByType)[T]>;
export type HostDaemonOnlineRpcResultByType = {
  [T in HostDaemonOnlineRpcCommandType]: z.infer<
    (typeof hostDaemonOnlineRpcResultSchemaByType)[T]
  >;
};
export type HostDaemonOnlineRpcResult<
  T extends HostDaemonOnlineRpcCommandType = HostDaemonOnlineRpcCommandType,
> = HostDaemonOnlineRpcResultByType[T];

export type HostDaemonCommandResultForCommand<
  C extends HostDaemonCommand = HostDaemonCommand,
> = HostDaemonCommandResult<C["type"]>;
export type HostDaemonOnlineRpcResultForCommand<
  C extends HostDaemonOnlineRpcCommand = HostDaemonOnlineRpcCommand,
> = HostDaemonOnlineRpcResult<C["type"]>;
export type HostDaemonRpcResultForCommand<
  C extends HostDaemonRpcCommand = HostDaemonRpcCommand,
> = z.infer<(typeof resultSchemas)[C["type"]]>;

type CommandOf<T extends HostDaemonRpcCommandType> = Extract<
  HostDaemonRpcCommand,
  { type: T }
>;
export type TurnSubmitTarget = CommandOf<"turn.submit">["target"];
export type ThreadStopIntent = CommandOf<"thread.stop">["intent"];
export type EnvironmentProvisionCommand = CommandOf<"environment.attach">;
export type HostReadFileIfNoneMatch = NonNullable<
  CommandOf<"host.read_file">["ifNoneMatch"]
>;
export type HostReadFileRelativeDotfilePolicy =
  CommandOf<"host.read_file_relative">["dotfiles"];
export type HostInstallGlobalSkill =
  CommandOf<"host.install_global_skills">["skills"][number];

export type HostPathEntry =
  HostDaemonOnlineRpcResult<"host.list_paths">["paths"][number];
export type HostPathEntryKind = HostPathEntry["kind"];
export type DirectoryEntry =
  HostDaemonOnlineRpcResult<"host.browse_directory">["entries"][number];
export type HostProviderCommand =
  HostDaemonOnlineRpcResult<"host.list_commands">["commands"][number];
export type HostCommandSource = HostProviderCommand["source"];
export type HostCommandOrigin = HostProviderCommand["origin"];
export type DiscoveredSkill =
  HostDaemonOnlineRpcResult<"host.list_skills">["skills"][number];
export type SkillRootKind = DiscoveredSkill["rootKind"];
export type HostGlobalSkillsStatusResult =
  HostDaemonOnlineRpcResult<"host.global_skills_status">;
export type ProviderUsageResponse = Record<string, ProviderUsage>;

const rulesByType = new Map<string, Rules>(
  [...settledCommands, ...rpcCommands].map((row) => [row.type, row.rules]),
);

export function shouldFlushEventsBeforeReportingCommandResult(
  command: HostDaemonCommand,
): boolean {
  const initiated = "initiator" in command && command.initiator !== null;
  const flush = rulesByType.get(command.type)?.flush ?? false;
  return flush === "when-initiated" ? initiated : flush;
}

export function hostDaemonEnvironmentLaneForCommand(
  command: HostDaemonRpcCommand,
): HostDaemonCommandEnvironmentLane | null {
  return rulesByType.get(command.type)?.lane ?? null;
}

export function isHostDaemonCommand(
  command: HostDaemonRpcCommand,
): command is HostDaemonCommand {
  return settledTypes.has(command.type);
}

export const parseHostDaemonCommandResultForCommand = <
  TCommand extends HostDaemonCommand,
>(
  command: TCommand,
  value: unknown,
) =>
  hostDaemonCommandResultSchemaByType[command.type].parse(
    value,
  ) as HostDaemonCommandResultForCommand<TCommand>;

export const parseHostDaemonOnlineRpcResultForCommand = <
  TCommand extends HostDaemonOnlineRpcCommand,
>(
  command: TCommand,
  value: unknown,
) =>
  hostDaemonOnlineRpcResultSchemaByType[command.type].parse(
    value,
  ) as HostDaemonOnlineRpcResultForCommand<TCommand>;

const resultSchemas = {
  ...hostDaemonCommandResultSchemaByType,
  ...hostDaemonOnlineRpcResultSchemaByType,
};
export const parseHostDaemonRpcResultForCommand = <
  TCommand extends HostDaemonRpcCommand,
>(
  command: TCommand,
  value: unknown,
) =>
  resultSchemas[command.type].parse(
    value,
  ) as HostDaemonRpcResultForCommand<TCommand>;
