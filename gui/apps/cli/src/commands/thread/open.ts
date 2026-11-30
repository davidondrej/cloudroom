import path from "node:path";
import { Command } from "commander";
import {
  threadOpenSplitSchema,
  type PanelFileSource,
  type ThreadOpenFile,
} from "@cloudroom/server-contract";
import { action } from "../../action.js";
import { createCliRoomSdk } from "../../client.js";
import {
  resolveContextThreadId,
  resolveExplicitIdFlag,
} from "../../context-env.js";
import {
  outputJson,
  printThreadContextLabel,
  type ResolvedId,
} from "../helpers.js";

type SdkClient = ReturnType<typeof createCliRoomSdk>;

interface OpenResolution {
  inputPath: string | null;
  resolved: ResolvedId;
  threadId: string;
}

function parseOptionalLine(raw?: string): number | null {
  if (raw === undefined) return null;
  const num = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error("Invalid --line value. Pass a positive integer.");
  }
  return num;
}

function resolvePositionalArgs(
  first: string | undefined,
  second: string | undefined,
  hasSplitFlag: boolean,
): OpenResolution {
  const envThread = resolveContextThreadId();
  if (envThread) {
    if (first === undefined) {
      return {
        threadId: envThread,
        inputPath: null,
        resolved: { id: envThread, source: "env" },
      };
    }
    if (second !== undefined) {
      const explicit = resolveExplicitIdFlag({
        flagName: "<threadId> argument",
        value: first,
      });
      if (!explicit) throw new Error("Missing thread ID. Pass <threadId>.");
      if (explicit !== envThread && !hasSplitFlag) {
        throw new Error(
          "ROOM_THREAD_ID is set, so room-cli thread open targets the current thread. Omit the thread ID.",
        );
      }
      const id = hasSplitFlag ? explicit : envThread;
      return {
        threadId: id,
        inputPath: second,
        resolved: { id, source: hasSplitFlag ? "arg" : "env" },
      };
    }
    if (hasSplitFlag) {
      const explicit = resolveExplicitIdFlag({
        flagName: "<threadId> argument",
        value: first,
      });
      if (!explicit) throw new Error("Missing thread ID. Pass <threadId>.");
      return {
        threadId: explicit,
        inputPath: null,
        resolved: { id: explicit, source: "arg" },
      };
    }
    return {
      threadId: envThread,
      inputPath: first,
      resolved: { id: envThread, source: "env" },
    };
  }

  if (first === undefined) {
    throw new Error(
      "Missing thread ID. Pass <threadId> [path], or run inside a Cloudroom thread.",
    );
  }
  const explicit = resolveExplicitIdFlag({
    flagName: "<threadId> argument",
    value: first,
  });
  if (!explicit) throw new Error("Missing thread ID. Pass <threadId>.");
  return {
    threadId: explicit,
    inputPath: second ?? null,
    resolved: { id: explicit, source: "arg" },
  };
}

function isWithinDir(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function toPosixRelative(root: string, candidate: string): string {
  return path
    .relative(path.resolve(root), path.resolve(candidate))
    .split(path.sep)
    .join("/");
}

function sanitizePanelPath(rawPath: string): string {
  const normalized = path.normalize(rawPath).split(path.sep).join("/");
  if (normalized.includes("\\") || path.posix.isAbsolute(normalized)) {
    throw new Error(
      "Open path must be a relative file path without absolute path syntax.",
    );
  }
  const parts = normalized.split("/");
  if (
    parts.length === 0 ||
    parts.some((p) => p === "" || p === "." || p === "..")
  ) {
    throw new Error(
      "Open path must be a relative file path without . or .. segments.",
    );
  }
  return parts.join("/");
}

async function resolveFilePayload(
  sdk: SdkClient,
  threadId: string,
  rawInput: string,
): Promise<{ path: string; source: PanelFileSource }> {
  const trimmed = rawInput.trim();
  if (!trimmed) throw new Error("Missing path. Pass <path>.");
  if (!path.isAbsolute(trimmed)) {
    return { source: "workspace", path: sanitizePanelPath(trimmed) };
  }

  const absTarget = path.resolve(trimmed);
  const storageEnv =
    resolveContextThreadId() === threadId
      ? process.env.ROOM_THREAD_STORAGE?.trim()
      : undefined;
  const storageRoot = storageEnv ? path.resolve(storageEnv) : undefined;

  if (storageRoot && isWithinDir(storageRoot, absTarget)) {
    return {
      source: "thread-storage",
      path: sanitizePanelPath(toPosixRelative(storageRoot, absTarget)),
    };
  }

  const thread = await sdk.threads.get({ threadId });
  if (thread.environmentId === null) {
    throw new Error(`Thread ${threadId} does not have an attached workspace.`);
  }
  const env = await sdk.environments.get({
    environmentId: thread.environmentId,
  });
  if (env.path === null) {
    throw new Error(`Thread ${threadId} does not have a local workspace path.`);
  }
  const workspaceRoot = path.resolve(env.path);
  if (isWithinDir(workspaceRoot, absTarget)) {
    return {
      source: "workspace",
      path: sanitizePanelPath(toPosixRelative(workspaceRoot, absTarget)),
    };
  }

  const scopeDesc = storageRoot
    ? "the target thread workspace or ROOM_THREAD_STORAGE"
    : "the target thread workspace";
  throw new Error(`Absolute path must be inside ${scopeDesc}.`);
}

export function registerOpenCommand(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("open")
    .description("Open a Cloudroom thread, optionally with a file in its panel")
    .usage("[id] [path] [options]")
    .argument("[id]", "Thread ID. Omit inside a Cloudroom thread.")
    .argument("[path]", "Thread-relative or absolute file path to open")
    .option("--line <number>", "Line number to focus")
    .option(
      "--split <placement>",
      "Open in right, down, left, top, or replace placement; edge placements add panes through pane 8, then replace the focused pane",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          first: string | undefined,
          second: string | undefined,
          opts: { json?: boolean; line?: string; split?: string },
        ) => {
          const target = resolvePositionalArgs(
            first,
            second,
            opts.split !== undefined,
          );
          const lineNumber = parseOptionalLine(opts.line);
          const requestedSplit =
            opts.split !== undefined
              ? threadOpenSplitSchema.parse(opts.split)
              : undefined;
          const effectiveSplit = requestedSplit ?? "replace";

          if (target.inputPath === null && lineNumber !== null) {
            throw new Error("--line requires a file path.");
          }

          const sdk = createCliRoomSdk(getUrl());
          const file: ThreadOpenFile | null =
            target.inputPath !== null
              ? {
                  ...(await resolveFilePayload(
                    sdk,
                    target.threadId,
                    target.inputPath,
                  )),
                  lineNumber,
                }
              : null;

          const res = await sdk.threads.open({
            threadId: target.threadId,
            ...(requestedSplit !== undefined ? { split: requestedSplit } : {}),
            file,
          });

          const output = {
            threadId: target.threadId,
            split: effectiveSplit,
            file,
            delivered: res.delivered,
            inputPath: target.inputPath,
          };
          if (outputJson(opts, output)) return;

          printThreadContextLabel(target.resolved);
          console.log(`Thread: ${target.threadId}`);
          console.log(`Split: ${effectiveSplit}`);
          if (file) {
            console.log(`Source: ${file.source}`);
            console.log(`Path: ${file.path}`);
            if (file.lineNumber !== null) {
              console.log(`Line: ${file.lineNumber}`);
            }
          }
          console.log(`Delivered: ${res.delivered}`);
        },
      ),
    );
}
