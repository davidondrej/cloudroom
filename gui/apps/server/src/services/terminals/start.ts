import type { TerminalRow } from "@cloudroom/db";
import type { HostDaemonOnlineRpcCommand } from "@cloudroom/host-daemon-contract";
import type { TerminalCreateTarget } from "@cloudroom/server-contract";
import type { WorkSessionDeps } from "../../types.js";
import { cloudroom } from "../cloudroom/commands.js";
import { restoreParkedWorktree } from "../environments/environment-engine.js";
import { requireWorkspaceCommandTarget } from "../environments/workspace-command-target.js";
import { resolveHostEnvironment } from "../hosts/host-environment.js";
import {
  assertUsableHostId,
  requireConnectedPrimaryHostId,
} from "../hosts/primary-host.js";
import {
  requireConnectedHostSession,
  requirePublicThread,
  requireReadyEnvironment,
} from "../lib/entity-lookup.js";
import {
  threadEnvironmentUnavailableDetails,
  throwThreadEnvironmentUnavailable,
} from "../lib/lifecycle-api-errors.js";
import { requireLiveThreadStoragePath } from "../threads/thread-storage.js";

type OpenCommand = Extract<
  HostDaemonOnlineRpcCommand,
  { type: "terminal.open" }
>;

interface TerminalStart {
  /** What its computer needs to open it. */
  command: Omit<OpenCommand, "cols" | "rows" | "start" | "terminalId" | "type">;
  /** Where it belongs here. */
  row: Pick<
    TerminalRow,
    "environmentId" | "hostId" | "initialCwd" | "threadId"
  >;
}

const NOWHERE = { environmentId: null, initialCwd: "~", threadId: null };

/** Where a new terminal starts: in a thread's worktree or sandbox, in an environment, or in a folder. */
export async function resolveStart(
  deps: WorkSessionDeps,
  place: TerminalCreateTarget,
): Promise<TerminalStart> {
  if (place.kind === "environment")
    return inEnvironment(deps, place.environmentId);
  if (place.kind === "host_path") {
    const { cwd, hostId } = place;
    assertUsableHostId(deps, { hostId });
    return {
      command: await onComputer(deps, hostId, null, { kind: "host_path", cwd }),
      row: { ...NOWHERE, hostId, initialCwd: cwd ?? "~" },
    };
  }

  const thread = requirePublicThread(deps.db, place.threadId);
  const threadId = thread.id;
  if (thread.executionTarget === "cloud") {
    const hostId = requireConnectedPrimaryHostId(deps);
    const sandbox = await cloudroom(deps).terminalConnection(threadId);
    return {
      command: { contributedEnv: [], target: { kind: "cloud", ...sandbox } },
      row: { ...NOWHERE, hostId, threadId },
    };
  }
  if (!thread.environmentId) {
    throwThreadEnvironmentUnavailable(
      threadEnvironmentUnavailableDetails("never_attached", null),
    );
  }
  await restoreParkedWorktree(deps, threadId, thread.environmentId);
  const { command, row } = await inEnvironment(deps, thread.environmentId);
  const { hostId } = row;
  const threadStoragePath = await requireLiveThreadStoragePath(deps, {
    hostId,
    threadId,
  });
  return {
    command: {
      ...command,
      projectId: thread.projectId,
      threadId,
      threadStoragePath,
    },
    row: { ...row, threadId },
  };
}

async function inEnvironment(
  deps: WorkSessionDeps,
  environmentId: string,
): Promise<TerminalStart> {
  const environment = requireReadyEnvironment(deps.db, environmentId);
  const { hostId, workspaceContext } =
    requireWorkspaceCommandTarget(environment);
  return {
    command: await onComputer(deps, hostId, environment.projectId, {
      kind: "workspace",
      environmentId,
      workspaceContext,
    }),
    row: {
      ...NOWHERE,
      environmentId,
      hostId,
      initialCwd: workspaceContext.workspacePath,
    },
  };
}

async function onComputer(
  deps: WorkSessionDeps,
  hostId: string,
  projectId: string | null,
  target: OpenCommand["target"],
): Promise<TerminalStart["command"]> {
  // Names the machine, so the user knows which one is offline (#1277).
  requireConnectedHostSession(deps, hostId, {
    rerun: true,
    step: "terminal.open",
  });
  return {
    contributedEnv: await resolveHostEnvironment(deps, { hostId, projectId }),
    target,
  };
}
