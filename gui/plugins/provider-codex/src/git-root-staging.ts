import type { JsonValue } from "./generated/codex-app-server/schema/serde_json/JsonValue.js";
import {
  buildCodexConfig,
  gitWritableRootsForWorkspace,
  shouldCaptureWorkspaceWriteGitRoots,
  toCodexThreadPermissionSettings,
  type CodexSessionOptions,
  type CodexThreadPermissionSettings,
} from "./session-params.js";

export interface PreparedWorkspaceConfig {
  readonly config: { [key in string]?: JsonValue } | undefined;
  readonly gitWritableRoots: string[];
  readonly permissionSettings: CodexThreadPermissionSettings;
}

/** Pure helper used by the bridge so git writable roots stay plain session fields. */
export function prepareSessionWorkspaceConfig(args: {
  additionalWorkspaceWriteRoots: readonly string[];
  cwd?: string;
  options: CodexSessionOptions;
  threadId: string;
}): PreparedWorkspaceConfig {
  const capture = shouldCaptureWorkspaceWriteGitRoots(args.options);
  const gitWritableRoots = capture
    ? gitWritableRootsForWorkspace(args.cwd)
    : [];
  return {
    config: buildCodexConfig({
      additionalWorkspaceWriteRoots: args.additionalWorkspaceWriteRoots,
      cwd: args.cwd,
      gitWritableRoots,
      options: args.options,
      threadId: args.threadId,
    }),
    gitWritableRoots,
    permissionSettings: toCodexThreadPermissionSettings(args.options),
  };
}

/**
 * Compatibility staging store kept only for translator.test.ts's direct
 * staging API. The bridge owns git writable roots as plain session fields.
 */
export class WorkspaceGitRootStaging {
  private readonly pendingByThread = new Map<string, string[]>();
  private readonly activeByThread = new Map<string, string[]>();
  private readonly threadByProviderId = new Map<string, string>();
  private readonly additionalWorkspaceWriteRoots: readonly string[];

  constructor(additionalWorkspaceWriteRoots: readonly string[]) {
    this.additionalWorkspaceWriteRoots = additionalWorkspaceWriteRoots;
  }

  prepare(command: {
    threadId: string;
    cwd?: string;
    options: CodexSessionOptions;
  }): {
    config: { [key in string]?: JsonValue } | undefined;
    permissionSettings: CodexThreadPermissionSettings;
  } {
    const prepared = prepareSessionWorkspaceConfig({
      additionalWorkspaceWriteRoots: this.additionalWorkspaceWriteRoots,
      cwd: command.cwd,
      options: command.options,
      threadId: command.threadId,
    });
    if (shouldCaptureWorkspaceWriteGitRoots(command.options)) {
      this.pendingByThread.set(command.threadId, [
        ...prepared.gitWritableRoots,
      ]);
    } else {
      this.clearByThreadId(command.threadId);
    }
    return {
      config: prepared.config,
      permissionSettings: prepared.permissionSettings,
    };
  }

  activate(args: { providerThreadId: string; threadId: string }): void {
    const staged = this.pendingByThread.get(args.threadId);
    if (!staged) return;
    this.pendingByThread.delete(args.threadId);
    this.activeByThread.set(args.threadId, [...staged]);
    this.threadByProviderId.set(args.providerThreadId, args.threadId);
  }

  clearByThreadId(threadId: string): void {
    this.pendingByThread.delete(threadId);
    this.activeByThread.delete(threadId);
    for (const [providerId, roomId] of this.threadByProviderId) {
      if (roomId === threadId) this.threadByProviderId.delete(providerId);
    }
  }

  clearByProviderThreadId(providerThreadId: string): void {
    const roomId = this.threadByProviderId.get(providerThreadId);
    this.threadByProviderId.delete(providerThreadId);
    if (roomId) this.clearByThreadId(roomId);
  }

  get(threadId: string): string[] {
    return this.activeByThread.get(threadId) ?? [];
  }
}
