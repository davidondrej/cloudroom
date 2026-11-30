import { Command } from "commander";
import {
  threadVisibilitySchema,
  type PromptInput,
  type Thread,
} from "@cloudroom/domain";
import type { EnvironmentArgs } from "@cloudroom/server-contract";
import { action } from "../../action.js";
import { createCliRoomSdk } from "../../client.js";
import { resolveExplicitIdFlag } from "../../context-env.js";
import { resolveLocalHostId } from "../../daemon.js";
import {
  addPromptFileOption,
  collectOption,
  outputJson,
  prependErrorContext,
} from "../helpers.js";
import {
  buildPromptInputs,
  parsePermissionMode,
  PERMISSION_MODE_HELP,
  uploadClientAttachmentInputs,
} from "./helpers.js";
import {
  buildSpawnEnvironment,
  looksLikePath,
  resolveSpawnEnvironmentValue,
} from "./spawn.js";

interface ForkFlags {
  agentContextSeed?: string;
  baseBranch?: string;
  environment?: string;
  file?: string[];
  image?: string[];
  json?: boolean;
  machine?: string;
  newEnvironment?: string;
  permissionMode?: string;
  prompt?: string;
  sourceSeqEnd?: string;
  title?: string;
  visibility?: string;
}

function parseSeqEnd(raw?: string): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error("--source-seq-end must be a non-negative integer.");
  }
  return num;
}

function assembleForkInput(opts: ForkFlags): PromptInput[] | undefined {
  const files = opts.file ?? [];
  const images = opts.image ?? [];
  if (opts.prompt !== undefined) {
    return buildPromptInputs({ message: opts.prompt, files, images });
  }
  if (files.length === 0 && images.length === 0) return undefined;
  return [
    ...files.map((path): PromptInput => ({ type: "localFile", path })),
    ...images.map((path): PromptInput => ({ type: "localImage", path })),
  ];
}

async function lookupSourceHost(
  sdk: ReturnType<typeof createCliRoomSdk>,
  sourceThreadId: string,
): Promise<string> {
  const src = await sdk.threads.get({ threadId: sourceThreadId });
  if (src.executionTarget === "cloud") return resolveLocalHostId();
  if (src.environmentId === null) {
    throw new Error("Source thread has no environment.");
  }
  const env = await sdk.environments.get({ environmentId: src.environmentId });
  return env.hostId;
}

function labelForkEnv(env?: EnvironmentArgs): string {
  if (!env) return "source environment";
  if (env.type === "reuse") return env.environmentId;
  if (env.workspace.type === "managed-worktree") return "new worktree";
  if (env.workspace.type === "personal") return "new personal";
  return env.workspace.path ?? "host project source";
}

export function registerForkCommand(
  parent: Command,
  getUrl: () => string,
): void {
  addPromptFileOption(
    parent
      .command("fork <source-thread-id>")
      .description("Fork a thread at its tip or a source event sequence")
      .option(
        "--prompt <prompt>",
        "Optional first prompt; omit for an idle fork",
      ),
  )
    .option("--title <title>", "Thread title")
    .option(
      "--source-seq-end <seq>",
      "Fork at a saved Claude message or a finished turn",
    )
    .option(
      "--machine <target>",
      "local or cloud; omit to fork where the source runs (Local when environment flags are set)",
    )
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
      "Exact Git ref; omit for Cloudroom's project default (use origin/<branch> for a remote ref)",
    )
    .option("--permission-mode <mode>", PERMISSION_MODE_HELP)
    .option("--visibility <visibility>", "Thread visibility: visible or hidden")
    .option(
      "--agent-context-seed <text>",
      "Persist agent-only context on the fork start",
    )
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
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (rawSourceId: string, opts: ForkFlags) => {
        const sourceThreadId = resolveExplicitIdFlag({
          flagName: "source thread ID",
          value: rawSourceId,
        });
        if (!sourceThreadId) {
          throw new Error("Source thread ID is required.");
        }

        const initialInput = assembleForkInput(opts);
        const sourceSeqEnd = parseSeqEnd(opts.sourceSeqEnd);
        const permissionMode = parsePermissionMode(opts.permissionMode);
        const visibility =
          opts.visibility !== undefined
            ? threadVisibilitySchema.parse(opts.visibility)
            : undefined;
        const envFlag = resolveSpawnEnvironmentValue(opts.environment);

        if (
          opts.machine !== undefined &&
          opts.machine !== "local" &&
          opts.machine !== "cloud"
        ) {
          throw new Error("--machine must be local or cloud.");
        }
        const hasEnvFlags =
          envFlag !== undefined ||
          opts.newEnvironment !== undefined ||
          opts.baseBranch !== undefined;
        if (opts.machine === "cloud" && hasEnvFlags) {
          throw new Error(
            "A Cloud fork runs in a new sandbox with its source's code; environment flags cannot be combined with --machine cloud.",
          );
        }

        let forked: Thread;
        let chosenEnv: EnvironmentArgs | undefined;
        try {
          const sdk = createCliRoomSdk(getUrl());
          const uploadedInput = initialInput
            ? await uploadClientAttachmentInputs({
                input: initialInput,
                resolveProjectId: async () =>
                  (await sdk.threads.get({ threadId: sourceThreadId }))
                    .projectId,
                sdk,
              })
            : undefined;

          const requiresHost =
            Boolean(opts.newEnvironment) ||
            (envFlag !== undefined && looksLikePath(envFlag));
          const hostId = requiresHost
            ? await lookupSourceHost(sdk, sourceThreadId)
            : null;

          if (hasEnvFlags) {
            const candidate = buildSpawnEnvironment({
              defaultPersonalWorkspace: false,
              environmentValue: envFlag,
              newEnvironmentKind: opts.newEnvironment,
              hostId,
              baseBranch: opts.baseBranch,
            });
            if (
              candidate.type === "project-default" ||
              candidate.type === "provider"
            ) {
              throw new Error(
                "Fork environment flags resolved no environment",
              );
            }
            chosenEnv = candidate;
          }

          forked = await sdk.threads.fork({
            sourceThreadId,
            origin: "cli",
            ...(chosenEnv !== undefined ? { environment: chosenEnv } : {}),
            ...(opts.machine === "local" || opts.machine === "cloud"
              ? { executionTarget: opts.machine }
              : {}),
            ...(uploadedInput !== undefined ? { input: uploadedInput } : {}),
            ...(sourceSeqEnd !== undefined ? { sourceSeqEnd } : {}),
            ...(opts.title !== undefined ? { title: opts.title } : {}),
            ...(permissionMode !== undefined ? { permissionMode } : {}),
            ...(visibility !== undefined ? { visibility } : {}),
            ...(opts.agentContextSeed !== undefined
              ? {
                  agentContextSeed: [
                    {
                      type: "text",
                      text: opts.agentContextSeed,
                      mentions: [],
                      visibility: "agent-only" as const,
                    },
                  ],
                }
              : {}),
          });
        } catch (err: unknown) {
          throw prependErrorContext(
            `Failed to fork thread ${sourceThreadId}`,
            err,
          );
        }

        if (outputJson(opts, forked)) return;
        console.log(`Thread forked: ${forked.id}`);
        console.log(`Source: ${sourceThreadId}`);
        console.log(`Status: ${forked.status}`);
        console.log(
          `Environment: ${forked.executionTarget === "cloud" ? "new cloud sandbox" : labelForkEnv(chosenEnv)}`,
        );
        if (forked.visibility === "hidden") {
          console.log("Visibility: hidden");
        }
      }),
    );
}
