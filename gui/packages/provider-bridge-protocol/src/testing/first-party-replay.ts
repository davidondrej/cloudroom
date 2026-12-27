import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { formatConformanceReport } from "../conformance/index.js";
import {
  checkRecordedCellReplay,
  RECORDED_CONFORMANCE_CELLS,
} from "../conformance/recorded.js";
import { createBridgeDeltaEventCollector } from "./bridge-delta-assembly.js";
import {
  type ProviderBridgeLaunch,
  type ReplayProviderProfile,
  replayRecordedCells,
  resolveProviderBridgeLaunch,
} from "./parity.js";
import {
  type BridgeRecording,
  COMMITTED_RECORDINGS_ROOT,
  RECORDINGS_CHECKOUT_ROOT,
} from "./recording.js";

export const FIRST_PARTY_BRIDGE_MODULES: Readonly<
  Record<
    string,
    { modulePath: string; legacyModulePaths?: string[]; pluginId: string }
  >
> = {
  codex: {
    modulePath: "plugins/provider-codex/src/bridge/bridge.ts",
    pluginId: "provider-codex",
  },
  "claude-code": {
    modulePath: "plugins/provider-claude-code/src/bridge/bridge.ts",
    pluginId: "provider-claude-code",
  },
  acp: {
    modulePath: "plugins/provider-acp/src/host.ts",
    legacyModulePaths: ["plugins/provider-acp/src/bridge/bridge.ts"],
    pluginId: "provider-acp",
  },
  pi: {
    modulePath: "plugins/provider-pi/src/host.ts",
    legacyModulePaths: ["plugins/provider-pi/src/bridge/bridge.ts"],
    pluginId: "provider-pi",
  },
};

const WORKER_ENTRY_REL_PATH =
  "packages/provider-bridge-protocol/src/bridge-worker-entry.ts";

export class UnreplayableProviderError extends Error {
  constructor(providerId: string, reason: string) {
    super(`provider "${providerId}" cannot be replayed: ${reason}`);
    this.name = "UnreplayableProviderError";
  }
}

type ProviderFamily = keyof typeof FIRST_PARTY_BRIDGE_MODULES;
type BoundReplayProfile = ReplayProviderProfile & {
  bridgeFamily: ProviderFamily;
};

interface ForkRequestSeed {
  readonly sourceThreadId: string;
  readonly checkpointId: string | undefined;
}

function decodeLineRecord(line: string): Record<string, unknown> | null {
  try {
    const val: unknown = JSON.parse(line);
    return val && typeof val === "object" && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractForkSeeds(recording: BridgeRecording): ForkRequestSeed[] {
  const seeds: ForkRequestSeed[] = [];
  for (const entry of recording.entries) {
    if (entry.dir !== "runtime→bridge") continue;
    const frame = decodeLineRecord(entry.line);
    if (frame?.method !== "thread/fork") continue;
    const params = frame.params;
    if (!params || typeof params !== "object") continue;
    const sourceThreadId = Reflect.get(params, "sourceProviderThreadId");
    if (typeof sourceThreadId !== "string") continue;
    const cp = Reflect.get(params, "sourceProviderCheckpointId");
    seeds.push({
      sourceThreadId,
      checkpointId: typeof cp === "string" ? cp : undefined,
    });
  }
  return seeds;
}

function preparePiState(args: {
  recording: BridgeRecording;
  stateDir: string;
}): void {
  const sessionsDir = join(args.stateDir, "pi-sessions");
  mkdirSync(sessionsDir, { recursive: true });
  for (const seed of extractForkSeeds(args.recording)) {
    const filename = `${seed.sourceThreadId.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`;
    writeFileSync(join(sessionsDir, filename), "");
  }
}

function buildClaudeStubTranscript(
  sessionId: string,
  checkpointId: string,
  cwd: string,
): string {
  const userId = randomUUID();
  const stamp = "2026-01-01T00:00:00.000Z";
  const userLine = JSON.stringify({
    type: "user",
    uuid: userId,
    parentUuid: null,
    sessionId,
    timestamp: stamp,
    cwd,
    message: { role: "user", content: "recorded source session" },
  });
  const assistantLine = JSON.stringify({
    type: "assistant",
    uuid: checkpointId,
    parentUuid: userId,
    sessionId,
    timestamp: stamp,
    cwd,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "ready" }],
    },
  });
  return `${userLine}\n${assistantLine}\n`;
}

function prepareClaudeState(args: {
  recording: BridgeRecording;
  stateDir: string;
  workspaceDir: string;
}): void {
  const slug = args.workspaceDir.replace(/[^a-zA-Z0-9]/g, "-");
  const targetDir = join(args.stateDir, "claude-config", "projects", slug);
  for (const seed of extractForkSeeds(args.recording)) {
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(
      join(targetDir, `${seed.sourceThreadId}.jsonl`),
      buildClaudeStubTranscript(
        seed.sourceThreadId,
        seed.checkpointId ?? randomUUID(),
        args.workspaceDir,
      ),
    );
  }
}

function patchAcpLaunchSpec(line: string, replayCommand: string[]): string {
  const frame = decodeLineRecord(line);
  const params = frame?.params as Record<string, unknown> | undefined;
  const opts = params?.options as Record<string, unknown> | undefined;
  const providerOpts = opts?.providerOptions as
    | Record<string, unknown>
    | undefined;
  const spec = providerOpts?.acpLaunchSpec;
  if (!providerOpts || !spec || typeof spec !== "object") return line;

  const updatedSpec: Record<string, unknown> = {
    ...(spec as Record<string, unknown>),
    command: replayCommand[0],
    args: replayCommand.slice(1),
    env: {},
  };
  delete updatedSpec.modelCli;
  providerOpts.acpLaunchSpec = updatedSpec;
  return JSON.stringify(frame);
}

const EXACT_PROFILES: ReadonlyMap<string, BoundReplayProfile> = new Map<
  string,
  BoundReplayProfile
>([
  [
    "codex",
    {
      dialect: "json-rpc",
      bridgeFamily: "codex",
      env: ({ replayCommand }) => ({
        ROOM_CODEX_BRIDGE_APP_SERVER_COMMAND: replayCommand[0]!,
        ROOM_CODEX_BRIDGE_APP_SERVER_ARGS: JSON.stringify(
          replayCommand.slice(1),
        ),
      }),
    },
  ],
  [
    "claude-code",
    {
      dialect: "claude-cli",
      bridgeFamily: "claude-code",
      env: ({ wrapperPath, stateDir }) => ({
        ROOM_CLAUDE_CODE_EXECUTABLE: wrapperPath,
        CLAUDE_CONFIG_DIR: join(stateDir, "claude-config"),
      }),
      prepareState: prepareClaudeState,
    },
  ],
  [
    "pi",
    {
      dialect: "pi-rpc",
      bridgeFamily: "pi",
      env: ({ replayCommand, stateDir }) => ({
        ROOM_PI_BRIDGE_COMMAND: replayCommand[0]!,
        ROOM_PI_BRIDGE_ARGS: JSON.stringify(replayCommand.slice(1)),
        ROOM_PI_BRIDGE_SESSION_DIR: join(stateDir, "pi-sessions"),
      }),
      prepareState: preparePiState,
    },
  ],
]);

const ACP_PROFILE: BoundReplayProfile = {
  dialect: "json-rpc",
  bridgeFamily: "acp",
  env: () => ({}),
  rewriteRuntimeLine: (line, ctx) =>
    patchAcpLaunchSpec(line, ctx.replayCommand),
};

export function resolveReplayProfile(providerId: string): BoundReplayProfile {
  const exact = EXACT_PROFILES.get(providerId);
  if (exact !== undefined) return exact;
  if (providerId.startsWith("acp-")) return ACP_PROFILE;
  throw new UnreplayableProviderError(providerId, "no replay profile");
}

export function resolveFirstPartyBridgeModulePath(
  checkoutRoot: string,
  entry: { modulePath: string; legacyModulePaths?: string[] },
): string | null {
  const searchList = [entry.modulePath, ...(entry.legacyModulePaths ?? [])];
  return searchList.find((rel) => existsSync(join(checkoutRoot, rel))) ?? null;
}

export function resolveBridgeLaunch(
  checkoutRoot: string,
  providerId: string,
): ProviderBridgeLaunch {
  const absRoot = resolve(checkoutRoot);
  const { bridgeFamily } = resolveReplayProfile(providerId);
  const meta = FIRST_PARTY_BRIDGE_MODULES[bridgeFamily]!;
  const relPath =
    resolveFirstPartyBridgeModulePath(absRoot, meta) ?? meta.modulePath;
  return resolveProviderBridgeLaunch({
    modulePath: join(absRoot, relPath),
    pluginId: meta.pluginId,
    bootstrapPath: join(absRoot, WORKER_ENTRY_REL_PATH),
    cwd: absRoot,
  });
}

export function firstPartyReplayBridge(
  providerId: string,
  checkoutRoot: string,
): { launch: ProviderBridgeLaunch; profile: ReplayProviderProfile } {
  return {
    launch: resolveBridgeLaunch(checkoutRoot, providerId),
    profile: resolveReplayProfile(providerId),
  };
}

export interface FirstPartyRecordedConformanceOptions {
  servesProvider: (providerId: string) => boolean;
  label: string;
}

export interface FirstPartyRecordedConformanceRun {
  cells: string[];
  failures: string[];
  report: string;
}

export async function runFirstPartyRecordedConformance(
  options: FirstPartyRecordedConformanceOptions,
): Promise<FirstPartyRecordedConformanceRun> {
  const replayedCells = await replayRecordedCells({
    servesProvider: options.servesProvider,
    cells: RECORDED_CONFORMANCE_CELLS,
    createAssembler: (providerId) =>
      createBridgeDeltaEventCollector(providerId),
    timeoutMs: 60_000,
    onStderr: (chunk) => process.stderr.write(`[bridge] ${chunk}`),
    recordingsRoot: COMMITTED_RECORDINGS_ROOT,
    bridge: (cell) =>
      firstPartyReplayBridge(cell.provider, RECORDINGS_CHECKOUT_ROOT),
  });

  const checks = replayedCells.flatMap(checkRecordedCellReplay);
  const failedChecks = checks.filter((check) => check.status !== "pass");
  const rendered = formatConformanceReport({
    results: checks,
    passed: failedChecks.length === 0,
  });

  return {
    cells: replayedCells.map((item) => item.cell).sort(),
    failures: failedChecks.map((check) => `${check.id}: ${check.detail}`),
    report: `${options.label} recorded conformance:\n${rendered}`,
  };
}
