import { type ChildProcess, execFile, spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  query,
  type CanUseTool,
  type HookCallbackMatcher,
  type McpSdkServerConfigWithInstance,
  type OnElicitation,
  type Options,
  type Query,
  type SdkPluginConfig,
  type SDKMessage,
  type SDKUserMessage,
  type SpawnedProcess,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import {
  experimental_describeProcessLimitHits,
  experimental_isProviderBridgeRecording,
  experimental_killPortableProcess,
  experimental_listLocalMcpServers,
  experimental_readProcessLimitCounters,
  experimental_recordProviderChildIo,
  experimental_spawnPortableProcess,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { ClaudePermissionMode } from "../interactive-contract.js";
import {
  claudeCliGuidance,
  translateMissingClaudeCliError,
} from "./missing-cli-error.js";
import {
  readProjectInstructions,
  readProjectSkills,
  withProjectInstructions,
} from "./session-options.js";

export interface SdkSessionOptions {
  cwd: string;
  systemPrompt: Exclude<Options["systemPrompt"], undefined>;
  model?: string;
  additionalDirectories?: readonly string[];
  effort?: Options["effort"];
  sessionId?: string;
  permissionMode?: ClaudePermissionMode;
  /** The mode Plan mode returns to; Full access needs bypass allowed at launch. */
  approvedPlanPermissionMode?: ClaudePermissionMode;
  /** Load the folder's own Claude settings (.claude/settings*.json, its hooks and MCP servers). Off: the user's only. */
  projectSettings?: boolean;
  /** The only user MCP servers Claude may start; undefined allows all. */
  mcpAllow?: readonly string[];
  sandbox?: Options["sandbox"];
  hooks?: Options["hooks"];
  /** Builds each Claude its own in-process MCP servers: one serves a single Claude, and a replaced Claude can still hold its own while it stops (#2597). */
  mcpServers?: () => Record<string, McpSdkServerConfigWithInstance>;
  allowedTools?: string[];
  disallowedTools?: string[];
  canUseTool?: CanUseTool;
  onElicitation?: OnElicitation;
  env?: NodeJS.ProcessEnv;
  pathToClaudeCodeExecutable?: Options["pathToClaudeCodeExecutable"];
  /** `project`: the repo's own skills, loaded only with `projectSettings` (#4258). */
  plugins?: (SdkPluginConfig & { project?: true })[];
  thinking?: Options["thinking"];
  settings?: Options["settings"];
  extraArgs?: Options["extraArgs"];
  recordThreadId?: () => string;
}

export type ClaudeSdkReasoningEffort =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type ClaudeMutableFlagSettings = {
  autoMemoryEnabled: boolean;
  enableWorkflows: boolean;
  effortLevel?: ClaudeSdkReasoningEffort;
  ultracode: boolean;
  env?: Record<string, string>;
};

type SdkSessionMessageHandler = (message: SDKMessage) => void;
type SdkSessionDoneHandler = (error?: unknown) => void;

interface QueuedSdkInputMessage {
  message: SDKUserMessage;
  rejectConsumed: (error: Error) => void;
  resolveConsumed: () => void;
}

interface SdkPermissionOptions {
  allowDangerouslySkipPermissions?: true;
  permissionMode: ClaudePermissionMode;
}

interface BuildSdkPermissionOptionsArgs {
  permissionMode: ClaudePermissionMode | undefined;
  approvedPlanPermissionMode: ClaudePermissionMode | undefined;
}

interface AppendBoundedTextArgs {
  chunk: string;
  current: string;
}

interface BuildSdkDoneErrorMessageArgs {
  error: unknown;
  /** A short line on what ended Claude, first so a cut notice keeps it. */
  lead: string | null;
  limitHits: string | null;
  stderrTail: string;
}

const SDK_STDERR_TAIL_MAX_CHARS = 4_000;
const MCP_RECONNECT_MIN_COOLDOWN_MS = 60_000;
const MCP_NEEDS_AUTH_COOLDOWNS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
] as const;
const MCP_RECONNECT_MAX_COOLDOWN_MS = 30 * 60_000;
const MCP_RECONNECT_COOLDOWN_ATTEMPT_MULTIPLIER = 10;

type ClaudeMcpConfigFile = {
  mcpServers?: Record<string, unknown>;
  projects?: Record<string, { disabledMcpServers?: unknown }>;
};

/**
 * Server names in Claude's global `mcpServers`. Null when a reload might start
 * a server the user disabled: Claude's reload skips `disabledMcpServers` for
 * servers it didn't start with, so any disabled list blocks it.
 */
async function readGlobalMcpServers(env: NodeJS.ProcessEnv): Promise<string[] | null> {
  const home = env.HOME || homedir();
  const [legacy, config] = await Promise.all([
    // Claude reads a legacy `.config.json` instead when one exists.
    access(join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), ".config.json")).then(() => true, () => false),
    readFile(join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"), "utf8")
      .then((text) => JSON.parse(text) as ClaudeMcpConfigFile)
      .catch(() => null),
  ]);
  if (legacy || !config) return null;
  const disabled = Object.values(config.projects ?? {}).some(
    (project) => Array.isArray(project?.disabledMcpServers) && project.disabledMcpServers.length > 0,
  );
  return disabled ? null : Object.keys(config.mcpServers ?? {});
}

function isCurrentProcessRoot(): boolean {
  return process.getuid?.() === 0;
}

function appendBoundedText(args: AppendBoundedTextArgs): string {
  const next = `${args.current}${args.chunk}`;
  if (next.length <= SDK_STDERR_TAIL_MAX_CHARS) {
    return next;
  }
  return next.slice(next.length - SDK_STDERR_TAIL_MAX_CHARS);
}

function getErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return claudeCliGuidance(message) ?? message;
}

/** The SDK's tags for a Claude killed by a signal, directly or behind a shell (128 + n). */
function diedBySignal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { errorClass, exitCode } = error as Record<string, unknown>;
  return (
    errorClass === "process_killed_by_signal" ||
    (errorClass === "process_exited_nonzero" &&
      typeof exitCode === "number" &&
      exitCode > 128)
  );
}

/** Claude exits 143 on SIGTERM; the SDK tags a bare SIGTERM death by name. */
function diedBySigterm(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { exitCode, signal } = error as Record<string, unknown>;
  return exitCode === 143 || signal === "SIGTERM";
}

// This session's own stops abort first, so its SIGTERM never reads as an exit
// error. Who sent another one is unknown (#3071). It leads the error: a
// parent's notice for several children keeps only the first 300 characters.
const UNSENT_SIGTERM_NOTE =
  "Claude Code was ended by a SIGTERM signal that this thread didn't send (another program or a command on this computer may have sent it). Send a message to continue.";

function buildSdkDoneErrorMessage(args: BuildSdkDoneErrorMessageArgs): string {
  const errorMessage = [args.lead, getErrorMessage(args.error), args.limitHits]
    .filter((part) => part)
    .join("\n\n");
  const stderrTail = args.stderrTail.trim();
  if (stderrTail.length === 0 || errorMessage.includes(stderrTail)) {
    return errorMessage;
  }
  return `${errorMessage}\n\nClaude Code stderr:\n${stderrTail}`;
}

function spawnClaudeProcess(args: {
  onSpawn?: (child: ChildProcess) => void;
  onStderr: (data: string) => void;
  record: boolean;
  spawnOptions: SpawnOptions;
  threadId: string | null;
}): SpawnedProcess {
  const { command, cwd, env, signal } = args.spawnOptions;
  // On Windows, Claude runs through the portable launcher (npm `.cmd` shims
  // work), and stopping it ends its whole process tree, so tool shells and
  // MCP servers don't outlive the thread. Ported from get-bb/bb#4661.
  // Elsewhere, a caller that takes the child stops its whole process group.
  const windows = process.platform === "win32";
  const child = windows
    ? experimental_spawnPortableProcess({
        command,
        args: args.spawnOptions.args,
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })
    : spawn(command, args.spawnOptions.args, {
        cwd,
        detached: args.onSpawn !== undefined,
        env,
        signal,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
  child.stderr?.setEncoding("utf8").on("data", (data: string) => {
    args.onStderr(data);
  });
  if (args.record) {
    experimental_recordProviderChildIo(child, { threadId: args.threadId });
  }
  args.onSpawn?.(child);
  if (!windows) return child as SpawnedProcess;
  signal.addEventListener("abort", () => void stopClaudeTree(child), {
    once: true,
  });
  return new Proxy(child, {
    get: (target, property) =>
      property === "kill"
        ? () => {
            void stopClaudeTree(target);
            return true;
          }
        : Reflect.get(target, property, target),
  }) as SpawnedProcess;
}

type ClaudeTreeStop = ReturnType<typeof experimental_killPortableProcess>;

const claudeTreeStops = new WeakMap<ChildProcess, ClaudeTreeStop>();

function stopClaudeTree(child: ChildProcess): ClaudeTreeStop {
  let stop = claudeTreeStops.get(child);
  if (!stop) {
    stop = experimental_killPortableProcess(child, "SIGTERM").then((result) => {
      if (result.treeTermination !== "confirmed") {
        claudeTreeStops.delete(child);
      }
      return result;
    });
    claudeTreeStops.set(child, stop);
  }
  return stop;
}

interface WindowsProcess {
  pid: number;
  parentPid: number;
  startedAt: number;
}

const LIST_WINDOWS_PROCESSES =
  "Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";

/** Windows: every running process, from one CIM query; null if it fails. */
function listWindowsProcesses(): Promise<WindowsProcess[] | null> {
  return new Promise((resolve) => {
    const shell = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const args = ["-NoProfile", "-NonInteractive", "-Command"];
    const options = { maxBuffer: 8 << 20, timeout: 10_000, windowsHide: true };
    execFile(
      shell,
      [...args, LIST_WINDOWS_PROCESSES],
      options,
      (error, out) => {
        const rows = error
          ? []
          : String(out)
              .split(/\r?\n/u)
              .map((line) => line.trim().split(/\s+/u).map(Number))
              .filter(
                (row) => row.length === 3 && row.every(Number.isSafeInteger),
              );
        resolve(
          rows.length === 0
            ? null
            : rows.map(([pid, parentPid, startedAt]) => ({
                pid: pid!,
                parentPid: parentPid!,
                startedAt: startedAt!,
              })),
        );
      },
    ).stdin?.end();
  });
}

/** What root started, directly or not. No child predates its parent. */
function descendantsOf(
  processes: WindowsProcess[],
  root: WindowsProcess,
): WindowsProcess[] {
  const found: WindowsProcess[] = [];
  for (let queue = [root], parent = queue.pop(); parent; parent = queue.pop()) {
    for (const child of processes) {
      if (
        child.parentPid === parent.pid &&
        child.startedAt >= parent.startedAt &&
        !found.includes(child)
      ) {
        found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
}

/**
 * The SDK spawn hook Claude needs: always on Windows (portable launch and
 * tree kill), for a caller that stops Claude itself, and when recording
 * provider I/O. Empty otherwise, so macOS and Linux keep the SDK's own spawn.
 */
export function claudeSpawnOptions(args: {
  onSpawn?: (child: ChildProcess) => void;
  onStderr: (data: string) => void;
  record: boolean;
  threadId: () => string | null;
}): Pick<Options, "spawnClaudeCodeProcess"> {
  if (!args.record && !args.onSpawn && process.platform !== "win32") return {};
  return {
    spawnClaudeCodeProcess: (spawnOptions: SpawnOptions) =>
      spawnClaudeProcess({
        onSpawn: args.onSpawn,
        onStderr: args.onStderr,
        record: args.record,
        spawnOptions,
        threadId: args.threadId(),
      }),
  };
}

export function buildSdkPermissionOptions(
  args: BuildSdkPermissionOptionsArgs,
): SdkPermissionOptions {
  const permissionMode = args.permissionMode ?? "default";
  // Claude refuses a later switch to bypass unless the session launched with
  // it allowed, so Plan mode in Full access allows it from the start.
  if (
    permissionMode !== "bypassPermissions" &&
    args.approvedPlanPermissionMode !== "bypassPermissions"
  ) {
    return { permissionMode };
  }

  if (isCurrentProcessRoot()) {
    return {
      permissionMode:
        permissionMode === "bypassPermissions" ? "default" : permissionMode,
    };
  }

  return {
    permissionMode,
    allowDangerouslySkipPermissions: true,
  };
}

/** Claude really answered: streamed or sent a model reply, never only its own rejection. */
export function claudeAnswered(message: SDKMessage): boolean {
  if (message.type === "stream_event") return true;
  if (message.type === "assistant") {
    return !message.error && message.message.model !== "<synthetic>";
  }
  return (
    message.type === "result" &&
    !message.is_error &&
    message.usage.output_tokens > 0
  );
}

/**
 * The session a message proves Claude runs in: it answered there, or finished
 * a turn there without an error, as after /clear. A start that fails can carry
 * an ID Claude never saved, also on its init (F#11347), so no other message
 * moves a thread to another session (#568).
 */
export function confirmedSessionId(message: SDKMessage): string | undefined {
  const sessionId = message.session_id?.trim();
  if (!sessionId) return undefined;
  const finished =
    message.type === "result" &&
    message.subtype === "success" &&
    !message.is_error;
  return finished || claudeAnswered(message) ? sessionId : undefined;
}

export class SdkSession {
  private query: Query | undefined;
  private sessionId: string | undefined;
  /** The saved Claude session this process was asked to reopen, if any. */
  resumedSessionId: string | undefined;
  private inputResolve:
    | ((value: IteratorResult<SDKUserMessage>) => void)
    | null = null;
  private readonly inputQueue: QueuedSdkInputMessage[] = [];
  private inputDone = false;
  private readonly abortController = new AbortController();
  private readonly completion: Promise<void>;
  private complete: (() => void) | null = null;
  private stderrTail = "";
  /** Process limit and OOM counters when Claude started, to name one a signal exit hit (#2432). */
  private limitsAtStart: Readonly<Record<string, number>> = {};
  /** Windows only: Claude's launcher, whose tree a stop ends first. */
  private windowsChild: ChildProcess | null = null;
  private windowsSpawnedAt = 0;
  /** Windows: what stops left of Claude's tree; null when Windows can't list it. */
  private windowsLeftovers: WindowsProcess[] | null | undefined;
  /** macOS and Linux only: Claude's process group, which its MCP servers share. */
  private groupId: number | undefined;
  private stopping = false;
  private mcpReconnecting = false;
  private readonly mcpRetryAt = new Map<string, number>();
  private readonly mcpFailureCount = new Map<string, number>();
  private mcpRefreshing = false;
  private mcpRefresh: Promise<unknown> | null = null;
  private mcpReloads = 0;

  constructor(
    private readonly options: SdkSessionOptions,
    private readonly onMessage: SdkSessionMessageHandler,
    private readonly onDone: SdkSessionDoneHandler,
    /** This session's own PreToolUse hook, run before the shared ones. */
    private readonly preToolUse?: HookCallbackMatcher,
  ) {
    this.completion = new Promise((resolve) => {
      this.complete = resolve;
    });
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  /** Windows only: whether Claude's own process still runs. */
  isRunning(): boolean {
    const child = this.windowsChild;
    return (
      child !== null && child.exitCode === null && child.signalCode === null
    );
  }

  /**
   * Windows only: Claude's own process is seen to have exited. Only when the
   * file launched was Claude itself: a wrapper, or a configured
   * ROOM_CLAUDE_CODE_EXECUTABLE that may be one, can exit while Claude lives on
   * (#3108).
   */
  claudeExited(): boolean {
    const child = this.windowsChild;
    if (child === null) return true;
    return (
      !this.isRunning() &&
      ![process.env, this.options.env].some((env) =>
        env?.ROOM_CLAUDE_CODE_EXECUTABLE?.trim() ||
        env?.BB_CLAUDE_CODE_EXECUTABLE?.trim(),
      ) &&
      /(?:^|[\\/])claude\.exe$/iu.test(child.spawnfile ?? "")
    );
  }

  canPushInput(): boolean {
    return !this.inputDone && !this.stopping;
  }

  async setPermissionMode(mode: ClaudePermissionMode): Promise<void> {
    this.options.permissionMode = mode;
    await this.query?.setPermissionMode(mode);
  }

  async getContextUsage(): Promise<unknown> {
    return this.query ? this.query.getContextUsage() : null;
  }

  async setModel(model: string | undefined): Promise<void> {
    await this.query?.setModel(model);
    this.options.model = model;
  }

  /**
   * Adds a server added to Claude's global `mcpServers` mid-thread (#2144).
   * Loaded servers are untouched, and claude.ai connectors never load this way.
   */
  async refreshMcpServers(): Promise<void> {
    const q = this.query;
    if (!q || this.mcpRefreshing) return;
    this.mcpRefreshing = true;
    try {
      // At most 2 reloads per Claude: a first try, and a retry if Claude hadn't seen the edit yet (~0.5 s).
      if (this.mcpReloads >= 2) return;
      const { env = process.env, mcpAllow } = this.options;
      const servers = (await readGlobalMcpServers(env))?.filter(
        (name) => mcpAllow?.includes(name) ?? true,
      );
      if (!servers?.length) return;
      const loaded = new Set((await q.mcpServerStatus()).map((server) => server.name));
      if (servers.every((name) => loaded.has(name))) return;
      if (this.query !== q || this.stopping || this.inputDone) return;
      this.mcpReloads += 1;
      this.mcpRefresh = q.reloadPlugins().finally(() => {
        this.mcpRefresh = null;
      });
      await this.mcpRefresh;
    } finally {
      this.mcpRefreshing = false;
    }
  }

  /** Waits, at most `timeoutMs`, for a running refresh: until it ends, Claude reads no interrupt. */
  async mcpRefreshSettled(timeoutMs: number): Promise<void> {
    if (!this.mcpRefresh) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.mcpRefresh.catch(() => {}),
      new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs))),
    ]);
    clearTimeout(timer);
  }

  /** Retries `failed` and `needs-auth` servers, so a sign-in made after the thread started connects (#661). */
  async reconnectMcpServers(): Promise<void> {
    const q = this.query;
    if (!q || this.mcpReconnecting || this.stopping || this.inputDone) return;
    this.mcpReconnecting = true;
    let reconnects: Promise<void>[] = [];
    try {
      const now = Date.now();
      const servers = await q.mcpServerStatus();
      if (!Array.isArray(servers)) return;
      for (const server of servers) {
        if (server.status === "connected") {
          this.mcpRetryAt.delete(server.name);
          this.mcpFailureCount.delete(server.name);
        }
      }
      reconnects = servers
        .filter(
          (server) =>
            (server.status === "failed" || server.status === "needs-auth") &&
            now >= (this.mcpRetryAt.get(server.name) ?? 0),
        )
        .map((server) =>
          this.reconnectMcpServer(q, server.name, server.status),
        );
    } finally {
      void Promise.all(reconnects).then(() => {
        this.mcpReconnecting = false;
      });
    }
  }

  private async reconnectMcpServer(
    q: Query,
    name: string,
    status: string,
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      await q.reconnectMcpServer(name);
      this.mcpRetryAt.delete(name);
      this.mcpFailureCount.delete(name);
    } catch {
      const failedAt = Date.now();
      const failures = (this.mcpFailureCount.get(name) ?? 0) + 1;
      this.mcpFailureCount.set(name, failures);
      const baseCooldown =
        status === "needs-auth"
          ? MCP_NEEDS_AUTH_COOLDOWNS_MS[
              Math.min(failures - 1, MCP_NEEDS_AUTH_COOLDOWNS_MS.length - 1)
            ]!
          : Math.min(
              MCP_RECONNECT_MAX_COOLDOWN_MS,
              MCP_RECONNECT_MIN_COOLDOWN_MS * 2 ** (failures - 1),
            );
      const cooldown = Math.min(
        MCP_RECONNECT_MAX_COOLDOWN_MS,
        Math.max(
          baseCooldown,
          MCP_RECONNECT_COOLDOWN_ATTEMPT_MULTIPLIER * (failedAt - startedAt),
        ),
      );
      this.mcpRetryAt.set(name, failedAt + cooldown);
    }
  }

  async applyMutableSettings(args: {
    effort: ClaudeSdkReasoningEffort | undefined;
    settings: ClaudeMutableFlagSettings;
  }): Promise<void> {
    await this.query?.applyFlagSettings(args.settings);
    this.options.effort = args.effort;
    const { effortLevel: _effortLevel, env: _env, ...sessionSettings } = args.settings;
    const currentSettings =
      typeof this.options.settings === "object" ? this.options.settings : {};
    this.options.settings = {
      ...currentSettings,
      ...sessionSettings,
    };
  }

  start(resumeSessionId?: string): void {
    this.resumedSessionId = resumeSessionId;
    if (resumeSessionId) {
      this.sessionId = resumeSessionId;
    } else if (this.options.sessionId) {
      this.sessionId = this.options.sessionId;
    }

    this.stderrTail = "";
    this.limitsAtStart = experimental_readProcessLimitCounters();
    const permissionOptions = buildSdkPermissionOptions({
      permissionMode: this.options.permissionMode,
      approvedPlanPermissionMode: this.options.approvedPlanPermissionMode,
    });
    const onStderr = (data: string): void => {
      this.stderrTail = appendBoundedText({
        current: this.stderrTail,
        chunk: data,
      });
    };
    const recordThreadId = this.options.recordThreadId;
    const env = this.options.env ?? process.env;
    const projectSettings = this.options.projectSettings === true;
    const projectContext = projectSettings
      ? ""
      : [
          readProjectInstructions(
            this.options.cwd,
            env,
            this.options.systemPrompt,
          ),
          readProjectSkills(this.options.cwd, env),
        ]
          .filter(Boolean)
          .join("\n\n");
    // A repo's own skills can run `!` shell commands as the user, before any
    // approval, so like its settings they load only in Full access (#4258).
    const plugins = this.options.plugins?.flatMap(({ project, ...plugin }) =>
      project && !projectSettings ? [] : [plugin],
    );
    const { mcpAllow, settings } = this.options;
    const blocked = mcpAllow?.length
      ? experimental_listLocalMcpServers({
          dirs: [this.options.cwd],
          env,
          includeDisabledPlugins: true,
        }).filter(({ name }) => !mcpAllow.includes(name))
      : [];
    const sdkOptions: Options = {
      abortController: this.abortController,
      cwd: this.options.cwd,
      // Without the folder's settings Claude skips its CLAUDE.md and skills too,
      // so it gets them as plain text (without hooks, helper commands, or MCP servers).
      systemPrompt: projectSettings
        ? this.options.systemPrompt
        : withProjectInstructions(this.options.systemPrompt, projectContext),
      ...permissionOptions,
      ...claudeSpawnOptions({
        onSpawn: (child) => {
          if (process.platform !== "win32") {
            this.groupId = child.pid;
            return;
          }
          this.windowsChild = child;
          this.windowsSpawnedAt = Date.now() - 1_000;
        },
        onStderr,
        record: experimental_isProviderBridgeRecording(),
        threadId: () => recordThreadId?.() ?? null,
      }),
      includePartialMessages: true,
      settingSources: projectSettings ? ["user", "project", "local"] : ["user"],
      persistSession: true,
      env,
      stderr: onStderr,
      ...(this.options.mcpServers
        ? { mcpServers: this.options.mcpServers() }
        : {}),
      ...(mcpAllow?.length === 0 ? { strictMcpConfig: true } : {}),
      ...(this.options.allowedTools
        ? { allowedTools: this.options.allowedTools }
        : {}),
      ...(this.options.disallowedTools
        ? { disallowedTools: this.options.disallowedTools }
        : {}),
      ...(this.options.canUseTool
        ? { canUseTool: this.options.canUseTool }
        : {}),
      ...(this.options.onElicitation
        ? { onElicitation: this.options.onElicitation }
        : {}),
      ...(this.options.sandbox ? { sandbox: this.options.sandbox } : {}),
      ...(this.preToolUse
        ? {
            hooks: {
              ...this.options.hooks,
              PreToolUse: [
                this.preToolUse,
                ...(this.options.hooks?.PreToolUse ?? []),
              ],
            },
          }
        : this.options.hooks
          ? { hooks: this.options.hooks }
          : {}),
      ...(resumeSessionId ? { resume: resumeSessionId } : {}),
      ...(!resumeSessionId && this.options.sessionId
        ? { sessionId: this.options.sessionId }
        : {}),
      ...(this.options.model ? { model: this.options.model } : {}),
      ...(this.options.additionalDirectories
        ? { additionalDirectories: [...this.options.additionalDirectories] }
        : {}),
      ...(this.options.effort ? { effort: this.options.effort } : {}),
      ...(this.options.pathToClaudeCodeExecutable
        ? {
            pathToClaudeCodeExecutable: this.options.pathToClaudeCodeExecutable,
          }
        : {}),
      ...(plugins ? { plugins } : {}),
      ...(this.options.thinking ? { thinking: this.options.thinking } : {}),
      ...(settings ? { settings } : {}),
      ...(blocked.length > 0 && typeof settings === "object"
        ? {
            settings: {
              ...settings,
              deniedMcpServers: blocked.map(({ name }) => ({
                serverName: name,
              })),
            },
          }
        : {}),
      ...(this.options.extraArgs ? { extraArgs: this.options.extraArgs } : {}),
    };

    try {
      this.query = query({
        prompt: this.createInputIterable(),
        options: sdkOptions,
      });
    } catch (error) {
      throw translateMissingClaudeCliError(error);
    }

    void this.consumeStream();
  }

  pushInput(
    text: string,
    promptId?: NonNullable<SDKUserMessage["uuid"]>,
  ): Promise<void> {
    const message: SDKUserMessage = {
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      session_id: this.sessionId ?? "",
      ...(promptId !== undefined ? { uuid: promptId } : {}),
    };

    if (this.inputDone || this.stopping) {
      return Promise.reject(new Error("Claude SDK input stream is closed"));
    }

    let resolveConsumed = (): void => {};
    let rejectConsumed = (_error: Error): void => {};
    const consumed = new Promise<void>((resolve, reject) => {
      resolveConsumed = resolve;
      rejectConsumed = reject;
    });

    if (this.inputResolve) {
      const resolve = this.inputResolve;
      this.inputResolve = null;
      resolve({ value: message, done: false });
      resolveConsumed();
      return consumed;
    }

    this.inputQueue.push({
      message,
      rejectConsumed,
      resolveConsumed,
    });
    return consumed;
  }

  /**
   * On Windows, Claude's whole tree ends before its stdin closes: once Claude
   * exits, taskkill can no longer find the tool shells it left behind.
   */
  stop(): Promise<void> {
    if (process.platform !== "win32") {
      this.endSession();
      return this.endProcessGroup();
    }
    return this.stopWindowsTree();
  }

  /** Ends what is left of Claude's process group: SIGTERM, then SIGKILL after 1 s. */
  private async endProcessGroup(): Promise<void> {
    const { groupId } = this;
    this.groupId = undefined;
    if (groupId === undefined) return;
    const send = (signal: NodeJS.Signals | 0): boolean => {
      try {
        return process.kill(-groupId, signal);
      } catch {
        return false;
      }
    };
    send("SIGTERM");
    for (let polls = 0; send(0); polls += 1) {
      if (polls === 10) return void send("SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private async stopWindowsTree(): Promise<void> {
    this.stopping = true;
    this.rejectQueuedInputs("Claude SDK session stopped before input consumed");
    const child = this.windowsChild;
    let ended = true;
    try {
      if (child) ended = await this.endWindowsTree(child);
    } finally {
      this.endSession();
    }
    if (!ended) {
      throw Object.assign(
        new Error(
          "Claude stopped, but Cloudroom could not confirm its tool processes ended. Some may still be running.",
        ),
        { code: "stop_unconfirmed" },
      );
    }
  }

  /**
   * Lists Claude's tree first: once Claude is gone, taskkill can't find it.
   * When taskkill can't confirm the end, the stop is confirmed once Claude
   * and everything listed (same PID and start time) have exited.
   */
  private async endWindowsTree(child: ChildProcess): Promise<boolean> {
    const running = this.isRunning();
    if (!running && this.windowsLeftovers?.length === 0) return true;
    const before = await listWindowsProcesses();
    if ((await stopClaudeTree(child)).treeTermination === "confirmed") {
      this.windowsLeftovers = [];
      return true;
    }
    const after = running ? await listWindowsProcesses() : before;
    const root = {
      pid: child.pid ?? -1,
      parentPid: -1,
      startedAt: this.windowsSpawnedAt,
    };
    // Leftover tools can start children after Claude exits. Keep following
    // their trees, including after a tool itself exits between lists.
    const leftovers = this.windowsLeftovers ?? [];
    const roots =
      running || this.windowsLeftovers === undefined
        ? [root, ...leftovers]
        : leftovers;
    const processes = [...(before ?? []), ...(after ?? [])];
    const found = [
      ...leftovers,
      ...roots.flatMap((parent) => descendantsOf(processes, parent)),
    ];
    // Once Claude has exited, a failed list loses nothing already tracked:
    // keep it, and the next retry lists those PIDs again.
    this.windowsLeftovers =
      before === null || after === null
        ? roots.includes(root)
          ? null
          : this.windowsLeftovers
        : this.windowsLeftovers === null
          ? null
          : after.filter((now) =>
              found.some(
                (left) =>
                  now.pid === left.pid && now.startedAt === left.startedAt,
              ),
            );
    return !this.isRunning() && this.windowsLeftovers?.length === 0;
  }

  private endSession(): void {
    this.inputDone = true;
    this.rejectQueuedInputs("Claude SDK session stopped before input consumed");
    this.resolveInputDone();
    this.abortController.abort();
    this.query?.close();
    this.query = undefined;
  }

  /**
   * Ends the running turn and keeps Claude alive. With `cancelQueued` (default,
   * for Stop), also cancels Claude's queued prompts and returns false if any
   * survive or the CLI is too old to confirm. Without `cancelQueued` (for
   * human steers), aborts only the active turn and keeps earlier queued items.
   */
  async interrupt(options?: { cancelQueued?: boolean }): Promise<boolean> {
    const cancelQueued = options?.cancelQueued ?? true;
    if (cancelQueued) {
      this.rejectQueuedInputs("Claude turn stopped before input consumed");
    }
    const queryWithOptions = this.query as
      | (Query & {
          interrupt(opts?: {
            cancelQueued?: boolean;
          }): Promise<{ still_queued: string[] } | undefined>;
        })
      | undefined;
    if (!queryWithOptions) return false;
    const receipt = await queryWithOptions.interrupt(
      cancelQueued ? { cancelQueued: true } : undefined,
    );
    return cancelQueued
      ? receipt !== undefined && receipt.still_queued.length === 0
      : true;
  }

  /** Ends one command, agent, or workflow Claude runs. Fine if it already ended. */
  async stopTask(taskId: string): Promise<void> {
    await this.query?.stopTask(taskId);
  }

  async closeGracefully(timeoutMs: number): Promise<void> {
    if (process.platform === "win32") {
      await this.stop();
      return;
    }
    this.inputDone = true;
    this.rejectQueuedInputs("Claude SDK session closed before input consumed");
    this.resolveInputDone();

    if (!this.query) {
      return this.endProcessGroup();
    }

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.completion,
        new Promise<void>((_, reject) => {
          timeout = setTimeout(() => {
            reject(
              new Error(
                `Claude SDK session did not close within ${timeoutMs}ms`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
    } catch {
      this.endSession();
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
      await this.endProcessGroup();
    }
  }

  private createInputIterable(): AsyncIterable<SDKUserMessage> {
    const self = this;
    return {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<SDKUserMessage>> {
            if (self.inputQueue.length > 0) {
              const queued = self.inputQueue.shift();
              if (!queued) {
                return { value: undefined, done: true };
              }
              queued.resolveConsumed();
              return { value: queued.message, done: false };
            }
            if (self.inputDone) {
              return { value: undefined, done: true };
            }
            return new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
              self.inputResolve = resolve;
            });
          },
          async return(): Promise<IteratorResult<SDKUserMessage>> {
            if (self.inputDone) return { value: undefined, done: true };
            self.inputDone = true;
            self.rejectQueuedInputs(
              "Claude SDK input iterator closed before input consumed",
            );
            self.resolveInputDone();
            // A failed write can leave stdout open. Let the consumed prompt open its turn
            // before closing the query so the normal end handler can fail that turn.
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (!self.stopping) self.query?.close();
            return { value: undefined, done: true };
          },
        };
      },
    };
  }

  private resolveInputDone(): void {
    if (!this.inputResolve) return;
    const resolve = this.inputResolve;
    this.inputResolve = null;
    resolve({ value: undefined, done: true });
  }

  private rejectQueuedInputs(message: string): void {
    const error = new Error(message);
    while (this.inputQueue.length > 0) {
      const queued = this.inputQueue.shift();
      if (!queued) {
        return;
      }
      queued.rejectConsumed(error);
    }
  }

  private async consumeStream(): Promise<void> {
    const q = this.query;
    if (!q) return;

    try {
      for await (const message of q) {
        this.captureSessionId(message);
        this.onMessage(message);
      }
      this.onDone();
    } catch (error) {
      this.onDone(
        new Error(
          buildSdkDoneErrorMessage({
            error,
            lead:
              diedBySigterm(error) &&
              !this.stopping &&
              !this.abortController.signal.aborted
                ? UNSENT_SIGTERM_NOTE
                : null,
            limitHits: diedBySignal(error)
              ? experimental_describeProcessLimitHits(
                  this.limitsAtStart,
                  experimental_readProcessLimitCounters(),
                )
              : null,
            stderrTail: this.stderrTail,
          }),
        ),
      );
    } finally {
      this.inputDone = true;
      this.rejectQueuedInputs("Claude SDK stream ended before input consumed");
      this.resolveInputDone();
      this.query = undefined;
      if (this.complete) {
        this.complete();
        this.complete = null;
      }
    }
  }

  private captureSessionId(message: SDKMessage): void {
    this.sessionId = confirmedSessionId(message) ?? this.sessionId;
  }
}
