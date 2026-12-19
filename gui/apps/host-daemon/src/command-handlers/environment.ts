import {
  WORKSPACE_PROVISIONING_STEP_KEYS,
  threadScope,
  type ProvisioningTranscriptEntry,
} from "@cloudroom/domain";
import type { HostDaemonCommandResult } from "@cloudroom/host-daemon-contract";
import type { HostWorkspace } from "@cloudroom/host-workspace";
import {
  ExpectedCommandDispatchError,
  busyWorkspaceMessage,
  type CommandDispatchOptions,
  type CommandOf,
} from "../command-dispatch-support.js";

const TRANSCRIPT_FLUSH_DELAY_MS = 1_000;

class ProvisioningTranscriptStream {
  private readonly buffer: ProvisioningTranscriptEntry[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private emittedAny = false;

  constructor(
    private readonly environmentId: string,
    private readonly initiator: CommandOf<"environment.attach">["initiator"],
    private readonly eventSink: CommandDispatchOptions["eventSink"],
  ) {}

  get hasEmitted(): boolean {
    return this.emittedAny;
  }

  readonly append = (entry: ProvisioningTranscriptEntry): void => {
    this.emittedAny = true;
    if (this.initiator === null) return;
    this.buffer.push(entry);
    if (this.timer === null) {
      this.timer = setTimeout(
        () => this.drainBuffer(),
        TRANSCRIPT_FLUSH_DELAY_MS,
      );
    }
  };

  async appendWorkspaceSummary(
    workspace: HostWorkspace,
    branchName: string | null,
  ): Promise<void> {
    this.append({
      type: "step",
      key: WORKSPACE_PROVISIONING_STEP_KEYS.workspacePath,
      text: `Using workspace: ${workspace.path}`,
      status: "completed",
      startedAt: Date.now(),
    });
    if (!workspace.isGitRepo || !branchName) return;

    const headSha = await workspace.getHeadSha().catch(() => null);
    const shortSuffix = headSha ? ` (${headSha.slice(0, 7)})` : "";
    this.append({
      type: "step",
      key: WORKSPACE_PROVISIONING_STEP_KEYS.workspaceBranch,
      text: `Using branch: ${branchName}${shortSuffix}`,
      status: "completed",
      startedAt: Date.now(),
      metadata: headSha ? { branchName, sha: headSha } : { branchName },
    });
  }

  async finish(): Promise<void> {
    this.drainBuffer();
    if (this.initiator !== null) {
      await this.eventSink.flush();
    }
  }

  private drainBuffer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.initiator === null || this.buffer.length === 0) return;
    const entries = this.buffer.splice(0);
    this.eventSink.emit({
      threadId: this.initiator.threadId,
      event: {
        type: "system/thread-provisioning",
        threadId: this.initiator.threadId,
        scope: threadScope(),
        provisioningId: this.initiator.provisioningId,
        status: "active",
        environmentId: this.environmentId,
        entries,
      },
    });
  }
}

export async function provisionEnvironment(
  command: CommandOf<"environment.attach">,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<"environment.attach">> {
  // When an environment ID is retried at a different folder, drop the old idle
  // folder's runtime so setup runs in the new one (#2216). A busy runtime stays (#912).
  const prior = await options.runtimeManager.getOrAwait(command.environmentId);
  if (prior !== undefined && prior.path !== command.path) {
    const released = await options.runtimeManager.forgetIdleEnvironment(
      command.environmentId,
    );
    if (!released) {
      throw new ExpectedCommandDispatchError(
        "workspace_type_mismatch",
        busyWorkspaceMessage(prior.path),
      );
    }
  }

  const alreadyLoaded =
    options.runtimeManager.get(command.environmentId) !== undefined;
  const transcript = new ProvisioningTranscriptStream(
    command.environmentId,
    command.initiator,
    options.eventSink,
  );

  try {
    const entry = await options.runtimeManager.ensureEnvironment({
      environmentId: command.environmentId,
      provision: { path: command.path, onProgress: transcript.append },
      setupScriptTimeoutMs: command.setupScriptTimeoutMs,
      setupContributedEnv: command.contributedEnv,
      hookBaseBranch: command.hookBaseBranch ?? null,
      hookDataDir: options.dataDir,
      ...(options.attachCancelSignal
        ? { cancelSignal: options.attachCancelSignal }
        : {}),
    });

    const branchName = await entry.workspace.getCurrentBranch();
    const defaultBranch = entry.workspace.isGitRepo
      ? ((await entry.workspace.getDefaultBranch()) ?? branchName)
      : null;

    if (!alreadyLoaded || !transcript.hasEmitted) {
      await transcript.appendWorkspaceSummary(entry.workspace, branchName);
    }

    return {
      path: entry.workspace.path,
      isGitRepo: entry.workspace.isGitRepo,
      isWorktree: entry.workspace.isWorktree,
      branchName,
      defaultBranch,
    };
  } finally {
    await transcript.finish();
  }
}

export function cancelEnvironmentProvision(
  command: CommandOf<"environment.attach.cancel">,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<"environment.attach.cancel">> {
  return options.runtimeManager.cancelEnvironmentProvision({
    environmentId: command.environmentId,
  });
}
