import { randomUUID } from "node:crypto";
import { Command } from "commander";
import { requestThreadId } from "@cloudroom/config/spawn-request";
import {
  jsonValueSchema,
  EXPERIMENT,
  looksLikePath,
  PERSONAL_PROJECT_ID,
  threadVisibilitySchema,
  type EnvironmentMachineSelection,
  type GitBranchSelection,
  type JsonValue,
  type McpScope,
  type Thread,
} from "@cloudroom/domain";
import {
  RoomHttpError,
  RoomRequestTimeoutError,
  DEFAULT_ROOM_REQUEST_TIMEOUT_MS,
} from "@cloudroom/sdk/node";
import type {
  CreateThreadEnvironmentArgs,
  ThreadResponse,
} from "@cloudroom/server-contract";
import { action, CliExitError } from "../../action.js";
import { CLI_READ_TIMEOUT_MS, createCliRoomSdk } from "../../client.js";
import {
  resolveContextThreadId,
  resolveExplicitIdFlag,
} from "../../context-env.js";
import { resolveLocalHostId } from "../../daemon.js";
import {
  addPromptFileOption,
  collectOption,
  getErrorMessage,
  outputJson,
  parseReasoningLevel,
  prependErrorContext,
} from "../helpers.js";
import {
  resolveMachineHostId,
  resolveMachineTargetOption,
} from "../machine.js";
import {
  buildPromptInputs,
  fetchLocalExecution,
  parsePermissionMode,
  parseServiceTier,
  PERMISSION_MODE_HELP,
  PLAN_HELP,
  requirePromptContent,
  uploadClientAttachmentInputs,
} from "./helpers.js";
import { parseSendAt, SEND_AT_HELP } from "./send-time.js";

export { looksLikePath };

const MAX_SPAWN_RETRIES = 3;
const READBACK_TIMEOUT_MS = 10_000;
const PENDING_POLL_BUDGET_MS = 60_000;
const PENDING_POLL_STEP_MS = 3_000;
const SPAWN_HOST_RETRY_MS = 5_000;

// Where a Cloud child runs decides its tools: the user's own Core server has no virtual desktop (#3106).
const CLOUD_DESTINATION = {
  sandbox: "Runs in its own Cloud sandbox.",
  vm: "Runs on the user's own Core server, which all their Cloud threads share. It has no virtual desktop. Sudo works only if that server allows it.",
} as const;

interface SpawnFlags {
  allowMac?: boolean;
  experiment?: boolean;
  baseBranch?: string;
  environment?: string;
  environmentInputs?: string;
  environmentProvider?: string;
  file?: string[];
  host?: string;
  image?: string[];
  json?: boolean;
  machine?: string;
  machineInputs?: string;
  mcp?: string;
  model?: string;
  newEnvironment?: string;
  newMachine?: string;
  originKind?: string;
  parentSelf?: boolean;
  parentThread?: string;
  permissionMode?: string;
  pin?: boolean;
  plan?: boolean;
  project?: string;
  prompt: string;
  provider?: string;
  reasoningLevel?: string;
  requestId?: string;
  secrets?: string;
  section?: string;
  sendAt?: string;
  serviceTier?: string;
  sourceSeqEnd?: string;
  sourceThread?: string;
  title?: string;
  visibility?: string;
}

/** `--mcp none`, `--mcp all`, or `--mcp name1,name2`. */
function parseMcpScope(flag: string): McpScope {
  const mode = flag.trim().toLowerCase();
  if (mode === "none" || mode === "all") return { mode };
  const names = flag.split(",").map((name) => name.trim()).filter(Boolean);
  if (names.length > 0) return { mode: "selected", allow: [...new Set(names)] };
  throw new Error("--mcp requires 'none', 'all', or comma-separated server names.");
}

export function requireHostId(hostId: string | null): string {
  if (!hostId) {
    throw new Error("Cannot reach local host daemon. Is it running?");
  }
  return hostId;
}

export function resolveSpawnEnvironmentValue(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (looksLikePath(trimmed)) return trimmed;
  return resolveExplicitIdFlag({
    flagName: "--environment flag",
    value: trimmed,
  });
}

export function buildSpawnEnvironment(args: {
  baseBranch?: string;
  defaultPersonalWorkspace: boolean;
  environmentValue?: string;
  hostId: string | null;
  newEnvironmentKind?: string;
}): CreateThreadEnvironmentArgs {
  const envVal = args.environmentValue?.trim();
  const newKind = args.newEnvironmentKind?.trim();
  const branchName = args.baseBranch?.trim();

  if (envVal && newKind) {
    throw new Error("Cannot combine --environment with --new-environment.");
  }
  if (branchName && newKind !== "worktree") {
    throw new Error("--base-branch requires --new-environment worktree.");
  }

  if (newKind === "personal") {
    return {
      type: "host",
      hostId: requireHostId(args.hostId),
      workspace: { type: "personal" },
    };
  }
  if (newKind === "worktree") {
    const baseBranch: GitBranchSelection = branchName
      ? { kind: "named", name: branchName }
      : { kind: "default" };
    return {
      type: "host",
      hostId: requireHostId(args.hostId),
      workspace: { type: "managed-worktree", baseBranch },
    };
  }
  if (newKind) {
    throw new Error(
      `Unknown environment kind '${newKind}'. Supported: personal, worktree.`,
    );
  }

  if (!envVal) {
    if (args.hostId !== null) {
      return {
        type: "host",
        hostId: args.hostId,
        workspace: args.defaultPersonalWorkspace
          ? { type: "personal" }
          : { type: "unmanaged", path: null },
      };
    }
    return { type: "project-default" };
  }
  if (looksLikePath(envVal)) {
    return {
      type: "host",
      hostId: requireHostId(args.hostId),
      workspace: { type: "unmanaged", path: envVal },
    };
  }
  return { type: "reuse", environmentId: envVal };
}

function parseJsonOption(
  raw: string | undefined,
  flag: "--environment-inputs" | "--machine-inputs",
): JsonValue | null {
  if (raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${flag} must be valid JSON.`);
  }
  return jsonValueSchema.parse(parsed);
}

function resolveInputsAgainstSchema(args: {
  acceptsEmpty?: boolean;
  flag: "--environment-inputs" | "--machine-inputs";
  kindLabel: "environment" | "machine";
  listCmd: string;
  providerId: string;
  schema: unknown;
  value: JsonValue | null;
}): JsonValue | null {
  if (args.schema !== null && args.value === null) {
    if (args.acceptsEmpty) return {};
    throw new Error(
      `The '${args.providerId}' ${args.kindLabel} provider needs ${args.flag} <json>; \`${args.listCmd}\` shows its schema.`,
    );
  }
  if (args.schema === null && args.value !== null) {
    throw new Error(
      `The '${args.providerId}' ${args.kindLabel} provider takes no ${args.flag}.`,
    );
  }
  return args.value;
}

async function resolveProviderEnvironment(args: {
  baseBranch?: string;
  environmentInputs?: string;
  environmentProvider: string;
  environmentValue?: string;
  machine: EnvironmentMachineSelection | null;
  machineHostId: string | null;
  machineInputs: JsonValue | null;
  machineInputsProvided: boolean;
  newEnvironmentKind?: string;
  projectId: string;
  resolveDefaultHostId: () => Promise<string | null>;
  serverUrl: string;
}): Promise<CreateThreadEnvironmentArgs> {
  if (args.environmentValue || args.newEnvironmentKind) {
    throw new Error(
      "Cannot combine --environment-provider with --environment or --new-environment.",
    );
  }
  if (args.baseBranch?.trim()) {
    throw new Error(
      "--base-branch requires --new-environment worktree; an --environment-provider takes its branch through --environment-inputs.",
    );
  }

  const wanted = args.environmentProvider.trim();
  const providers = await createCliRoomSdk(
    args.serverUrl,
    CLI_READ_TIMEOUT_MS,
  ).environments.listProviders({ projectId: args.projectId });
  const chosen = providers.find((p) => p.id === wanted);
  if (!chosen) {
    const names = providers.map((p) => p.id).join(", ");
    throw new Error(
      `Unknown environment provider '${wanted}'.${names ? ` Available: ${names}.` : ""}`,
    );
  }

  const inputs = resolveInputsAgainstSchema({
    providerId: chosen.id,
    kindLabel: "environment",
    flag: "--environment-inputs",
    listCmd: "room-cli environment providers --json",
    schema: chosen.inputs,
    acceptsEmpty: chosen.acceptsEmptyInputs,
    value: parseJsonOption(args.environmentInputs, "--environment-inputs"),
  });

  if (chosen.machineProviderId) {
    if (args.machine !== null || args.machineHostId !== null) {
      throw new Error(
        "This environment provider chooses its own new machine; omit machine selectors.",
      );
    }
    let mInputs = args.machineInputs;
    if (chosen.machineInputs !== undefined) {
      mInputs = resolveInputsAgainstSchema({
        providerId: chosen.machineProviderId,
        kindLabel: "machine",
        flag: "--machine-inputs",
        listCmd: "room-cli environment providers --json",
        schema: chosen.machineInputs,
        acceptsEmpty: chosen.machineAcceptsEmptyInputs,
        value: mInputs,
      });
    }
    return {
      type: "provider",
      environmentProviderId: chosen.id,
      ...(chosen.machineInputs !== undefined && chosen.machineInputs !== null
        ? {
            machine: {
              type: "new" as const,
              machineProviderId: chosen.machineProviderId,
              inputs: mInputs,
            },
          }
        : {}),
      inputs,
    };
  }

  if (args.machineInputsProvided && args.machine === null) {
    throw new Error(
      "--machine-inputs requires --new-machine <provider-id> or a composed --environment-provider.",
    );
  }

  const machine: EnvironmentMachineSelection = args.machine ?? {
    type: "existing",
    hostId: requireHostId(
      args.machineHostId ?? (await args.resolveDefaultHostId()),
    ),
  };
  return {
    type: "provider",
    environmentProviderId: chosen.id,
    machine,
    inputs,
  };
}

/** Without --provider the server picks it: a text fork keeps its source's (a native fork's can differ; assumed the
 *  same here), else the project's remembered one, else the app's default agent. */
async function spawnProvider(
  sdk: ReturnType<typeof createCliRoomSdk>,
  args: { providerId: string | undefined; projectId: string; forkSourceThreadId: string | undefined },
): Promise<string | null | undefined> {
  return (
    args.providerId ||
    (args.forkSourceThreadId
      ? (await sdk.threads.get({ threadId: args.forkSourceThreadId })).providerId
      : ((await sdk.projects.defaultExecutionOptions({ projectId: args.projectId }))?.providerId ??
        (await sdk.system.config()).generalSettings.defaultProviderId))
  );
}

// Only Claude Code runs `<model>[1m]`; any other provider rejects it as an unknown model (#3479).
async function resolveCallerPreferredModel(
  sdk: ReturnType<typeof createCliRoomSdk>,
  args: {
    requestedModel: string;
    providerId: string | undefined;
    projectId: string;
    forkSourceThreadId: string | undefined;
  },
): Promise<string> {
  const { requestedModel } = args;
  const selfId = resolveContextThreadId();
  if (!selfId || (args.providerId && args.providerId !== "claude-code")) {
    return requestedModel;
  }
  try {
    const opts = await sdk.threads.defaultExecutionOptions({ threadId: selfId });
    if (opts?.model !== `${requestedModel}[1m]`) return requestedModel;
    const providerId = await spawnProvider(sdk, args);
    // With no default agent the server takes the first available provider, which the CLI can't see: keep the 1M model.
    return !providerId || providerId === "claude-code"
      ? opts.model
      : requestedModel;
  } catch (err) {
    if (err instanceof RoomRequestTimeoutError) throw err;
    return requestedModel;
  }
}

function resolveParentId(opts: {
  parentSelf?: boolean;
  parentThread?: string;
}): string | undefined {
  const explicit = resolveExplicitIdFlag({
    flagName: "--parent-thread",
    value: opts.parentThread,
  });
  if (explicit && opts.parentSelf) {
    throw new Error("Cannot combine --parent-thread with --parent-self.");
  }
  if (!opts.parentSelf) return explicit;
  const selfId = resolveContextThreadId();
  if (!selfId) {
    throw new Error("--parent-self requires ROOM_THREAD_ID to be set.");
  }
  return selfId;
}

// Server rejected before dispatch because the host daemon was reconnecting, so a rerun can't duplicate (#2733).
function hostNotConnectedYet(err: unknown): boolean {
  return (
    err instanceof RoomHttpError &&
    err.code === "host_unavailable" &&
    (err.body as { retryable?: unknown } | null)?.retryable === true
  );
}

// Treat 504 and codeless 502 proxy errors as unknown spawn outcomes so readback/retry avoids duplicates (#2448).
function isGatewayLostAnswer(err: unknown): boolean {
  return (
    err instanceof RoomHttpError &&
    (err.status === 504 || (err.status === 502 && err.code === null))
  );
}

// Read back a thread created under a generated request ID before retrying (#2446).
async function pollPendingReadback(
  sdk: ReturnType<typeof createCliRoomSdk>,
  projectId: string,
  threadId: string,
  notifyPending: () => void,
): Promise<ThreadResponse | "gone" | "pending" | null> {
  let deadline: number | null = null;
  while (true) {
    let found: Awaited<ReturnType<typeof sdk.threads.get>> | "missing" | null;
    try {
      found = await sdk.threads.get({
        threadId,
        signal: AbortSignal.timeout(READBACK_TIMEOUT_MS),
      });
    } catch (err) {
      found =
        err instanceof RoomHttpError && err.code === "thread_not_found"
          ? "missing"
          : null;
    }

    if (
      found === "missing" ||
      (found !== null && (found.projectId !== projectId || found.deletedAt !== null))
    ) {
      return deadline === null ? null : "gone";
    }
    if (found !== null && (found.status !== "pending" || found.queuedMessageCount > 0)) {
      return found;
    }
    if (deadline === null) {
      if (found === null) return null;
      notifyPending();
      deadline = Date.now() + PENDING_POLL_BUDGET_MS;
    }
    if (Date.now() + PENDING_POLL_STEP_MS > deadline) return "pending";
    await new Promise((r) => setTimeout(r, PENDING_POLL_STEP_MS));
  }
}

// A hidden child of a visible Local parent finishes without a notice (child-thread-notifications.ts), so say so (#3464).
// A Cloud parent hears every child turn (cloudroom/children.ts noticeCloudParent).
// Without --visibility a child copies its parent's, so only an explicitly hidden child needs the parent read.
async function parentNoticeReceipt(
  sdk: ReturnType<typeof createCliRoomSdk>,
  thread: Pick<Thread, "id" | "visibility">,
  parentThreadId: string,
  requestedHidden: boolean,
): Promise<string> {
  const parentVisible =
    requestedHidden &&
    thread.visibility === "hidden" &&
    (await sdk.threads
      .get({
        threadId: parentThreadId,
        signal: AbortSignal.timeout(READBACK_TIMEOUT_MS),
      })
      .then(
        (parent) =>
          parent.visibility === "visible" && parent.executionTarget !== "cloud",
        () => null,
      ));
  if (parentVisible === false) {
    return "You will be notified when this thread is done.";
  }
  return `${parentVisible ? "No notice will come" : "You may not be notified"} when this thread is done: a hidden child of a visible Local thread finishes silently. Read its result with: room-cli thread output ${thread.id}`;
}

/** How far a spawn got, so a failure can say whether it left a thread (#3556). "refused": Cloudroom answered with a
 *  refusal, which it gives before making the thread or after removing it (thread-create.ts), and no earlier attempt
 *  was lost. "sent": the create went out and its answer was lost or unexpected, or its request ID already has a
 *  thread, so a thread may exist. */
interface SpawnState {
  code?: string;
  requestId: string;
  stage: "unsent" | "sent" | "refused" | "created";
  threadId?: string;
}

function spawnFailureJson(spawn: SpawnState, error: string) {
  const unconfirmed = spawn.stage === "sent";
  return {
    ok: false,
    unconfirmed,
    ...(unconfirmed ? {} : { threadCreated: spawn.stage === "created" }),
    ...(spawn.threadId ? { threadId: spawn.threadId } : {}),
    requestId: spawn.requestId,
    ...(spawn.code ? { code: spawn.code } : {}),
    error,
  };
}

/** `action` that also prints a failure as JSON on stdout with --json. */
function spawnAction(
  handler: (opts: SpawnFlags, spawn: SpawnState) => Promise<void>,
) {
  return action(async (opts: SpawnFlags) => {
    const spawn: SpawnState = {
      requestId: opts.requestId ?? randomUUID(),
      stage: "unsent",
    };
    try {
      await handler(opts, spawn);
    } catch (err: unknown) {
      outputJson(opts, spawnFailureJson(spawn, getErrorMessage(err)));
      throw err;
    }
  });
}

function renderSpawnedThread(t: Thread): void {
  console.log("");
  console.log(`  ID:       ${t.id}`);
  console.log(
    `  Project:  ${t.projectId === PERSONAL_PROJECT_ID ? "-" : t.projectId}`,
  );
  console.log(`  Status:   ${t.status}`);
  if (t.visibility === "hidden") console.log("  Visibility: hidden");
  if (t.archivedAt !== null) {
    console.log(`  Archived: ${new Date(t.archivedAt).toLocaleString()}`);
  }
  console.log(`  Created:  ${new Date(t.createdAt).toLocaleString()}`);
  console.log(`  Updated:  ${new Date(t.updatedAt).toLocaleString()}`);
  console.log("");
}

export function registerSpawnCommand(
  parent: Command,
  getUrl: () => string,
): void {
  addPromptFileOption(
    parent
      .command("spawn")
      .description(
        "Spawn a new thread; omitted execution flags use remembered project defaults, then the target provider catalog default",
      )
      .requiredOption("--prompt <prompt>", "Initial prompt for the thread"),
  )
    .option(
      "--request-id <id>",
      "Stable request ID; after an unanswered spawn, re-run with it to get that thread instead of a duplicate",
    )
    .option("--json", "Print machine-readable JSON output")
    .requiredOption("--project <id>", "Project ID")
    .option(
      "--environment <id-or-path>",
      "Existing environment ID or unmanaged workspace path",
    )
    .option(
      "--new-environment <kind>",
      "Create a fresh environment of the given kind (personal or worktree)",
    )
    .option(
      "--base-branch <branch>",
      "Exact Git ref; omit for Cloudroom's project default (use origin/<branch> for a remote ref). With --machine cloud: a pushed GitHub branch name",
    )
    .option(
      "--machine <id-or-name>",
      "local, cloud (Rust core), or an existing native machine ID/name",
    )
    .option("--host <id-or-name>", "Alias for --machine")
    .option(
      "--new-machine <provider-id>",
      "Create the thread on a new machine from this machine provider",
    )
    .option(
      "--machine-inputs <json>",
      "Persisted non-secret inputs for --new-machine or a composed --environment-provider; store credentials in plugin settings",
    )
    .option(
      "--secrets <names>",
      "With --machine cloud: the only API keys it gets, like KEY,.env or none. It can't use this computer either, unless you add --allow-mac",
    )
    .option("--allow-mac", "With --secrets: it can still use this computer")
    .option(
      "--experiment",
      "A Cloud thread that reads the project's code but can't ship it: no GitHub login, .env files, API keys or computer. Hand it a key with --secrets KEY. Read what it changed with thread show ID --git-diff",
    )
    .option(
      "--mcp <servers>",
      "MCP servers for this thread: none, all, or comma-separated names (overrides project MCP settings)",
    )
    .option("--parent-thread <id>", "Parent thread ID for worker thread links")
    .option("--parent-self", "Parent the new thread to ROOM_THREAD_ID")
    .option(
      "--provider <id>",
      "Provider ID for the thread, such as claude-code or codex. Required with --machine cloud; otherwise omit to use the project's remembered provider choice",
    )
    .option(
      "--model <model>",
      "Model ID for the thread. Required with --machine cloud or --experiment. Otherwise omit to use the project's remembered default for the resolved provider",
    )
    .option(
      "--reasoning-level <level>",
      "Reasoning level: low, medium, high, xhigh, max, ultra, persistent (model-dependent)",
    )
    .option("--title <title>", "Thread title")
    .option("--pin", "Pin the new thread in the sidebar")
    .option("--service-tier <tier>", "Service tier: fast or default")
    .option("--permission-mode <mode>", PERMISSION_MODE_HELP)
    .option("--plan", PLAN_HELP)
    .option(
      "--file <path>",
      "Upload an absolute path or file: URL from this CLI machine or pass an uploaded attachment path (repeatable)",
      collectOption,
      [],
    )
    .option(
      "--image <path>",
      "Upload an absolute path or file: URL from this CLI machine or pass an uploaded attachment path (repeatable)",
      collectOption,
      [],
    )
    .option("--section <id>", "Create the thread in a section")
    .option(
      "--visibility <visibility>",
      "Thread visibility: visible or hidden (a child inherits its parent)",
    )
    .option(
      "--environment-provider <id>",
      "Run on an environment provider by id (list them with `room-cli environment providers`)",
    )
    .option(
      "--environment-inputs <json>",
      "JSON value for an --environment-provider that declares inputs (`room-cli environment providers --json` shows the schema)",
    )
    .option("--send-at <when>", SEND_AT_HELP)
    .option("--origin-kind <kind>", "Thread origin: fork")
    .option("--source-thread <id>", "Source thread for a fork")
    .option(
      "--source-seq-end <seq>",
      "Fork at a saved Claude message or a finished turn",
    )
    .action(
      spawnAction(async (opts: SpawnFlags, spawn: SpawnState) => {
        if (opts.originKind === undefined) {
          requirePromptContent({
            message: opts.prompt,
            files: opts.file,
            images: opts.image,
          });
        }

        const projectId = resolveExplicitIdFlag({
          flagName: "--project flag",
          value: opts.project,
        });
        if (!projectId) {
          throw new Error("Missing required option --project <id>.");
        }

        const envValue = resolveSpawnEnvironmentValue(opts.environment);
        if (
          opts.environmentInputs !== undefined &&
          !opts.environmentProvider &&
          !opts.newMachine
        ) {
          throw new Error(
            "--environment-inputs requires --environment-provider <id>.",
          );
        }

        const machineTarget =
          resolveMachineTargetOption(opts) ??
          (opts.experiment ? "cloud" : undefined);
        const isCloud = machineTarget === "cloud";
        if (opts.experiment && (!isCloud || opts.allowMac)) {
          throw new Error(
            "An experiment always runs in Cloud, without this computer: leave out --machine and --allow-mac.",
          );
        }
        if (
          isCloud &&
          (envValue ||
            opts.newEnvironment ||
            opts.environmentProvider ||
            opts.newMachine ||
            opts.machineInputs ||
            opts.environmentInputs)
        ) {
          throw new Error(
            "Cloud uses its prepared repository; native environment and machine options cannot be combined with --machine cloud.",
          );
        }
        if (isCloud && !opts.provider?.trim()) {
          throw new Error(
            "Select a provider with --provider for Cloud, such as claude-code or codex.",
          );
        }
        if (!isCloud && (opts.secrets !== undefined || opts.allowMac)) {
          throw new Error(
            "--secrets and --allow-mac need --machine cloud: a Local thread can read everything on its computer.",
          );
        }
        if (isCloud && !opts.model) {
          throw new Error("Select a model with --model for Cloud.");
        }
        if (machineTarget && opts.newMachine) {
          throw new Error(
            "Cannot combine --new-machine with --machine or --host.",
          );
        }
        if (
          opts.machineInputs !== undefined &&
          !opts.newMachine &&
          !opts.environmentProvider
        ) {
          throw new Error(
            "--machine-inputs requires --new-machine <provider-id> or a composed --environment-provider.",
          );
        }
        if (machineTarget && envValue && !looksLikePath(envValue)) {
          throw new Error(
            "Cannot combine --machine or --host with an existing environment ID; that environment already selects its machine.",
          );
        }

        const url = getUrl();
        const machineProv = opts.newMachine
          ? (
              await createCliRoomSdk(
                url,
                CLI_READ_TIMEOUT_MS,
              ).hosts.experimental_listProviders()
            ).find((p) => p.id === opts.newMachine?.trim())
          : undefined;
        if (opts.newMachine && !machineProv) {
          throw new Error(
            `Unknown machine provider '${opts.newMachine.trim()}'.`,
          );
        }

        let machineInputs = parseJsonOption(
          opts.machineInputs,
          "--machine-inputs",
        );
        if (machineProv) {
          machineInputs = resolveInputsAgainstSchema({
            providerId: machineProv.id,
            kindLabel: "machine",
            flag: "--machine-inputs",
            listCmd: "room-cli machine providers --json",
            schema: machineProv.inputs,
            acceptsEmpty: machineProv.acceptsEmptyInputs,
            value: machineInputs,
          });
        }
        if (machineProv && opts.environmentProvider === undefined) {
          throw new Error(
            `The '${machineProv.id}' machine provider requires an environment provider; combine --new-machine with --environment-provider <id>.`,
          );
        }

        const newMachineSelection: EnvironmentMachineSelection | null =
          machineProv
            ? {
                type: "new",
                machineProviderId: machineProv.id,
                inputs: machineInputs,
              }
            : null;

        const needsLocalHost =
          !opts.environmentProvider &&
          !opts.newMachine &&
          (Boolean(opts.newEnvironment) ||
            (envValue !== undefined && looksLikePath(envValue)));

        let hostId: string | null = null;
        if (!isCloud) {
          if (machineTarget === "local") {
            hostId = await resolveLocalHostId();
          } else if (machineTarget) {
            hostId = await resolveMachineHostId({
              serverUrl: url,
              target: machineTarget,
            });
          } else if (needsLocalHost) {
            hostId = await resolveLocalHostId();
          }
        }

        const environment: CreateThreadEnvironmentArgs = isCloud
          ? { type: "project-default" }
          : opts.environmentProvider
            ? await resolveProviderEnvironment({
                serverUrl: url,
                environmentProvider: opts.environmentProvider,
                environmentInputs: opts.environmentInputs,
                environmentValue: envValue,
                newEnvironmentKind: opts.newEnvironment,
                baseBranch: opts.baseBranch,
                machineHostId: hostId,
                machine: newMachineSelection,
                machineInputs,
                machineInputsProvided: opts.machineInputs !== undefined,
                projectId,
                resolveDefaultHostId: resolveLocalHostId,
              })
            : buildSpawnEnvironment({
                defaultPersonalWorkspace: projectId === PERSONAL_PROJECT_ID,
                environmentValue: envValue,
                newEnvironmentKind: opts.newEnvironment,
                hostId,
                baseBranch: opts.baseBranch,
              });

        const reasoningLevel = parseReasoningLevel(opts.reasoningLevel);
        const serviceTier = parseServiceTier(opts.serviceTier);
        const permissionMode = parsePermissionMode(opts.permissionMode);
        const visibility =
          opts.visibility !== undefined
            ? threadVisibilitySchema.parse(opts.visibility)
            : undefined;
        const parentThreadId = resolveParentId(opts);

        if (opts.originKind !== undefined && opts.originKind !== "fork") {
          throw new Error("--origin-kind must be fork.");
        }
        const sourceSeqEnd =
          opts.sourceSeqEnd !== undefined
            ? Number(opts.sourceSeqEnd)
            : undefined;
        if (
          sourceSeqEnd !== undefined &&
          (!Number.isInteger(sourceSeqEnd) || sourceSeqEnd < 0)
        ) {
          throw new Error("--source-seq-end must be a non-negative integer.");
        }
        const sendAt =
          opts.sendAt !== undefined ? parseSendAt(opts.sendAt) : undefined;
        const providerId = opts.provider?.trim();
        const selfThreadId = resolveContextThreadId();
        const startedOnBehalfOf =
          !isCloud &&
          opts.originKind === undefined &&
          parentThreadId !== undefined &&
          parentThreadId === selfThreadId
            ? { initiator: "agent" as const, senderThreadId: parentThreadId }
            : null;

        const { requestId } = spawn;
        const sdk = createCliRoomSdk(url, DEFAULT_ROOM_REQUEST_TIMEOUT_MS);

        let thread: ThreadResponse;
        try {
          const forkSourceThreadId = opts.originKind === "fork" ? opts.sourceThread : undefined;
          const asked =
            opts.model &&
            (await resolveCallerPreferredModel(sdk, {
              requestedModel: opts.model,
              providerId,
              projectId,
              forkSourceThreadId,
            }));
          // A family name ("astra") on Codex or Antigravity resolves on the server against the thread's selected
          // account (ADR 20261214-222358); Claude Code and Cursor take their own names. A Cloud thread keeps an exact
          // model, so --cloud needs one.
          const bare = asked && /^[a-z]+$/.test(asked) ? asked : null;
          const provider =
            bare && isCloud
              ? await spawnProvider(sdk, {
                  providerId: providerId === "antigravity" ? "acp-antigravity" : providerId,
                  projectId,
                  forkSourceThreadId,
                }).catch(() => undefined)
              : undefined;
          if (
            isCloud &&
            (provider === "codex" || provider === "acp-antigravity")
          )
            throw new Error(
              `Use a full model ID with --cloud, like gpt-6.3-astra (room-cli provider models ${provider}).`,
            );
          const model = asked;
          const input = await uploadClientAttachmentInputs({
            input: buildPromptInputs({
              message: opts.prompt,
              plan: opts.plan,
              files: opts.file,
              images: opts.image,
            }),
            resolveProjectId: async () => projectId,
            sdk,
          });

          const spawnPayload: Parameters<typeof sdk.threads.spawn>[0] = {
            requestId,
            ...(opts.mcp === undefined ? {} : { mcpConfig: parseMcpScope(opts.mcp) }),
            ...(isCloud
              ? {
                  executionTarget: "cloud" as const,
                  ...(opts.baseBranch?.trim()
                    ? { baseBranch: opts.baseBranch.trim() }
                    : {}),
                  cloudSecrets: opts.experiment
                    ? `${EXPERIMENT},${opts.secrets === "none" ? "" : (opts.secrets ?? "")}`
                    : opts.secrets,
                  cloudAllowMac: opts.allowMac || undefined,
                }
              : {}),
            origin: "cli",
            projectId,
            ...(providerId ? { providerId } : {}),
            ...(model ? { model } : {}),
            input,
            ...(reasoningLevel ? { reasoningLevel } : {}),
            ...(opts.title ? { title: opts.title } : {}),
            ...(serviceTier ? { serviceTier } : {}),
            ...(permissionMode ? { permissionMode } : {}),
            ...(visibility ? { visibility } : {}),
            environment,
            startedOnBehalfOf,
            ...(selfThreadId && /^thr_[a-z0-9]{1,40}$/.test(selfThreadId)
              ? { launcherThreadId: selfThreadId }
              : {}),
            originKind: opts.originKind ?? null,
            ...(parentThreadId ? { parentThreadId } : {}),
            ...(opts.section ? { sectionId: opts.section } : {}),
            ...(opts.sourceThread ? { sourceThreadId: opts.sourceThread } : {}),
            ...(sourceSeqEnd !== undefined ? { sourceSeqEnd } : {}),
            ...(sendAt !== undefined ? { sendAt } : {}),
          };

          let sawUnconfirmed = false;
          spawn.stage = "sent";
          for (let attempt = 1; ; attempt += 1) {
            try {
              thread = await sdk.threads.spawn(spawnPayload);
              break;
            } catch (err) {
              const timedOut = err instanceof RoomRequestTimeoutError;
              const outcomeUnknown =
                timedOut || err instanceof TypeError || isGatewayLostAnswer(err);
              const reason = timedOut
                ? `no answer within ${DEFAULT_ROOM_REQUEST_TIMEOUT_MS / 1000} seconds; it may be busy`
                : getErrorMessage(err);
              spawn.code =
                err instanceof RoomHttpError
                  ? (err.code ?? undefined)
                  : undefined;

              const expectedId = requestThreadId(projectId, requestId);
              // Read-only: it can't make a thread on this provider when the caller wants another (#3556).
              const lookup = `room-cli thread show --request-id ${requestId} --project ${projectId}`;
              const readback =
                outcomeUnknown && !isCloud
                  ? await pollPendingReadback(sdk, projectId, expectedId, () =>
                      console.error(
                        `Cloudroom at ${url} has not confirmed the spawn (${reason}); its thread ${expectedId} is still pending, so it is read until it starts, not spawned again. If this command stops, check it with: room-cli thread show ${expectedId}`,
                      ),
                    )
                  : null;

              if (readback === "gone") {
                // An earlier lost attempt may still make its thread: only removal after the first answer proves none.
                if (!sawUnconfirmed) spawn.stage = "refused";
                throw new Error(
                  `Cloudroom at ${url} did not answer the spawn in time (${reason}), then removed thread ${expectedId} before it started: a check refused it or its start stopped. It was not spawned again; re-run with --request-id ${requestId} to try again and see why, which can't make a duplicate.`,
                );
              }
              if (readback === "pending") {
                spawn.threadId = expectedId;
                throw new CliExitError(
                  `Cloudroom at ${url} did not answer the spawn in time (${reason}), and thread ${expectedId} is still pending ${PENDING_POLL_BUDGET_MS / 1000} seconds later, so it was not spawned again. Check its start with: room-cli thread show ${expectedId}. If it never starts, re-run with --request-id ${requestId}: that gets this thread, never a duplicate.`,
                  1,
                );
              }
              // A reused --request-id may name an older thread, which only the server's 409 can judge: ask it again (#2446).
              if (readback && opts.requestId !== undefined) {
                spawn.threadId = readback.id;
              } else if (readback) {
                console.error(
                  `Cloudroom at ${url} did not answer the spawn in time (${reason}), but thread ${readback.id} exists (${readback.status}), so it was not spawned again. Check its start with: room-cli thread show ${readback.id}`,
                );
                thread = readback;
                break;
              }
              // The machine was not connected and nothing was sent: rerun the whole create once it may be back (#2733).
              if (
                hostNotConnectedYet(err) &&
                opts.originKind === undefined &&
                attempt < MAX_SPAWN_RETRIES
              ) {
                console.error(
                  `${reason} Retrying the spawn in ${SPAWN_HOST_RETRY_MS / 1000} seconds.`,
                );
                await new Promise((resolve) =>
                  setTimeout(resolve, SPAWN_HOST_RETRY_MS),
                );
                continue;
              }
              if (outcomeUnknown && !sawUnconfirmed) {
                console.error(
                  `Cloudroom at ${url} has not confirmed the spawn (${reason}); retrying. If this command stops, re-run it with --request-id ${requestId} to get the thread instead of a duplicate.`,
                );
              }
              sawUnconfirmed ||= outcomeUnknown;
              // The request ID is already used, by a thread the 409 doesn't name: a re-run gets the same 409.
              if (
                err instanceof RoomHttpError &&
                err.code === "request_conflict"
              ) {
                throw new Error(
                  `${reason}. A re-run with request ID ${requestId} gets this error again; see what it made with: ${lookup}. Give a new spawn its own request ID.`,
                );
              }
              if (!sawUnconfirmed) {
                if (!(err instanceof RoomHttpError)) throw err;
                // A coded refusal comes before the thread or after its removal; a crash (500) or a proxy's page may not.
                if (
                  err.status < 500 ||
                  (err.code !== null && err.status !== 500)
                ) {
                  // A re-run of a Cloud spawn with its own request ID reaches the thread it made, and a failed
                  // start of that thread is refused without removing it: only a Local spawn, which can't go to
                  // Cloud through a parent or source thread, proves none.
                  const mayReachCloud =
                    isCloud ||
                    parentThreadId !== undefined ||
                    opts.sourceThread !== undefined;
                  if (opts.requestId === undefined || !mayReachCloud)
                    spawn.stage = "refused";
                  throw err;
                }
                throw new Error(
                  `${reason}. The thread may already exist: re-run with --request-id ${requestId} to get it instead of a duplicate, or check without spawning: ${lookup}`,
                );
              }
              if (outcomeUnknown && attempt < MAX_SPAWN_RETRIES) continue;
              throw new Error(
                `Cloudroom at ${url} did not confirm the spawn (${reason}). The thread may already exist: re-run with --request-id ${requestId} to get it instead of a duplicate, or check without spawning: ${lookup}`,
              );
            }
          }
          spawn.stage = "created";
          spawn.threadId = thread.id;
          spawn.code = undefined;

          const automationRunId = process.env.ROOM_AUTOMATION_RUN_ID?.trim();
          if (automationRunId) {
            await sdk.plugins
              .callRpc({
                pluginId: "automations",
                method: "automations_link_thread",
                input: { runId: automationRunId, threadId: thread.id },
                outputSchema: jsonValueSchema,
              })
              .catch(() => undefined);
          }
        } catch (err: unknown) {
          // Preserve CliExitError wording verbatim (e.g. pending-readback timeout, #2446).
          if (err instanceof CliExitError) throw err;
          throw prependErrorContext("Failed to create thread", err);
        }

        let pinError: string | undefined;
        if (opts.pin) {
          try {
            thread = await sdk.threads.pin({ threadId: thread.id });
          } catch (err: unknown) {
            pinError = `thread ${thread.id} was created, but pinning failed: ${getErrorMessage(err)}`;
            console.error(`Warning: ${pinError}`);
            process.exitCode = 1;
          }
        }

        // One read, only when asked: --json shows what the thread runs with, and a parent's mode or
        // the machine's limit can lower --permission-mode, which must not pass silently (#3764).
        // A pending thread's first message (scheduled, or its machine offline) still holds the
        // requested settings, so the server's answer would be a guess; Cloud threads have none.
        const execution =
          thread.executionTarget !== "cloud" &&
          thread.status !== "pending" &&
          (opts.json || permissionMode)
            ? await fetchLocalExecution(
                sdk,
                thread.id,
                AbortSignal.timeout(READBACK_TIMEOUT_MS),
              ).catch(() => null)
            : undefined;
        const resolved = execution?.permissionMode;
        if (permissionMode && resolved && resolved !== permissionMode) {
          console.error(
            `Warning: thread ${thread.id} runs in ${resolved} mode, not ${permissionMode}: its parent thread's mode or its machine's permission limit is lower.`,
          );
        }
        const created =
          execution === undefined ? thread : { ...thread, execution };
        const json = pinError
          ? { ...spawnFailureJson(spawn, pinError), thread: created }
          : created;
        if (outputJson(opts, json)) return;
        console.log(`Thread spawned: ${thread.id}`);
        if (thread.cloudDestination)
          console.log(CLOUD_DESTINATION[thread.cloudDestination]);
        if (sendAt !== undefined) {
          console.log(
            `First message scheduled for ${new Date(sendAt).toLocaleString()}; the thread stays pending until then.`,
          );
        }
        if (
          thread.parentThreadId &&
          thread.parentThreadId === resolveContextThreadId()
        ) {
          console.log(
            await parentNoticeReceipt(
              sdk,
              thread,
              thread.parentThreadId,
              visibility === "hidden",
            ),
          );
        }
        renderSpawnedThread(thread);
      }),
    );
}
