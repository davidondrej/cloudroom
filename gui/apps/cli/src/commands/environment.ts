import { Command } from "commander";
import {
  environmentStatusSchema,
  environmentStatusValues,
  type EnvironmentStatus,
} from "@cloudroom/domain";
import type {
  EnvironmentDiffArgs,
  EnvironmentDiffFileArgs,
  EnvironmentDiffPatchArgs,
  EnvironmentUpdateArgs,
} from "@cloudroom/sdk";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { collectOption, outputJson, prependErrorContext } from "./helpers.js";
import { resolveMachineHostId, resolveMachineTargetOption } from "./machine.js";

interface DiffTargetFlags {
  json?: boolean;
  mergeBaseBranch?: string;
  sha?: string;
  target: string;
}

interface DiffFileFlags {
  json?: boolean;
  mergeBaseRef?: string;
  path: string;
  sha?: string;
  side: string;
  target: string;
}

interface UpdateFlags {
  clearMergeBaseBranch?: boolean;
  clearName?: boolean;
  json?: boolean;
  mergeBaseBranch?: string;
  name?: string;
}

const VALID_MERGE_METHODS = new Set(["merge", "squash", "rebase"]);

function parseStatusFlag(raw: string): EnvironmentStatus {
  const res = environmentStatusSchema.safeParse(raw);
  if (!res.success) {
    throw new Error(
      `--status must be one of ${environmentStatusValues.join(", ")}.`,
    );
  }
  return res.data;
}

function assertDigitsLimit(raw?: string): void {
  if (raw !== undefined && !/^\d+$/u.test(raw)) {
    throw new Error("--limit must contain only digits.");
  }
}

function parseOptionalNonNegativeInt(
  raw: string | undefined,
  flag: "--limit" | "--offset",
): number | undefined {
  if (raw === undefined) return undefined;
  const num = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(num)) {
    throw new Error(`${flag} must be a non-negative integer.`);
  }
  return num;
}

function attachDiffTargetFlags(cmd: Command): Command {
  return cmd
    .requiredOption(
      "--target <target>",
      "Diff target: uncommitted, branch_committed, all, or commit",
    )
    .option("--merge-base-branch <branch>", "Branch-based target base")
    .option("--sha <sha>", "Commit target SHA");
}

function parseDiffTarget(
  environmentId: string,
  opts: DiffTargetFlags,
): EnvironmentDiffArgs {
  if (opts.target === "uncommitted") {
    if (opts.mergeBaseBranch !== undefined || opts.sha !== undefined) {
      throw new Error(
        "--target uncommitted cannot be combined with --merge-base-branch or --sha.",
      );
    }
    return { environmentId, target: "uncommitted" };
  }
  if (opts.target === "branch_committed" || opts.target === "all") {
    if (!opts.mergeBaseBranch) {
      throw new Error(
        `--merge-base-branch is required when --target ${opts.target} is used.`,
      );
    }
    if (opts.sha !== undefined) {
      throw new Error(
        `--target ${opts.target} cannot be combined with --sha.`,
      );
    }
    return {
      environmentId,
      target: opts.target,
      mergeBaseBranch: opts.mergeBaseBranch,
    };
  }
  if (opts.target === "commit") {
    if (!opts.sha) {
      throw new Error("--sha is required when --target commit is used.");
    }
    if (opts.mergeBaseBranch !== undefined) {
      throw new Error(
        "--target commit cannot be combined with --merge-base-branch.",
      );
    }
    return { environmentId, target: "commit", sha: opts.sha };
  }
  throw new Error(
    "--target must be uncommitted, branch_committed, all, or commit.",
  );
}

function parseDiffFileArgs(
  environmentId: string,
  opts: DiffFileFlags,
): EnvironmentDiffFileArgs {
  if (opts.side !== "old" && opts.side !== "new") {
    throw new Error("--side must be old or new.");
  }
  const side: "old" | "new" = opts.side;
  const base = { environmentId, path: opts.path, side };
  if (opts.target === "uncommitted") {
    if (opts.mergeBaseRef !== undefined || opts.sha !== undefined) {
      throw new Error(
        "--target uncommitted cannot be combined with --merge-base-ref or --sha.",
      );
    }
    return { ...base, target: "uncommitted" };
  }
  if (opts.target === "branch_committed" || opts.target === "all") {
    if (!opts.mergeBaseRef) {
      throw new Error(
        `--merge-base-ref is required when --target ${opts.target} is used.`,
      );
    }
    if (opts.sha !== undefined) {
      throw new Error(
        `--target ${opts.target} cannot be combined with --sha.`,
      );
    }
    return { ...base, target: opts.target, mergeBaseRef: opts.mergeBaseRef };
  }
  if (opts.target === "commit") {
    if (!opts.sha) {
      throw new Error("--sha is required when --target commit is used.");
    }
    if (opts.mergeBaseRef !== undefined) {
      throw new Error(
        "--target commit cannot be combined with --merge-base-ref.",
      );
    }
    return { ...base, target: "commit", sha: opts.sha };
  }
  throw new Error(
    "--target must be uncommitted, branch_committed, all, or commit.",
  );
}

function parseDiffPatchArgs(
  environmentId: string,
  opts: DiffTargetFlags & { path: string[] },
): EnvironmentDiffPatchArgs {
  if (opts.path.length === 0) {
    throw new Error("Provide at least one --path.");
  }
  const diff = parseDiffTarget(environmentId, opts);
  const target =
    diff.target === "uncommitted"
      ? ({ type: "uncommitted" } as const)
      : diff.target === "commit"
        ? ({ type: "commit", sha: diff.sha } as const)
        : ({
            type: diff.target,
            mergeBaseBranch: diff.mergeBaseBranch,
          } as const);
  return { environmentId, paths: opts.path, target };
}

function parseUpdateArgs(
  environmentId: string,
  opts: UpdateFlags,
): EnvironmentUpdateArgs {
  if (opts.mergeBaseBranch !== undefined && opts.clearMergeBaseBranch) {
    throw new Error(
      "Cannot combine --merge-base-branch with --clear-merge-base-branch.",
    );
  }
  if (opts.name !== undefined && opts.clearName) {
    throw new Error("Cannot combine --name with --clear-name.");
  }
  if (opts.name !== undefined && opts.name.trim().length === 0) {
    throw new Error("Environment name cannot be empty.");
  }

  const patch: Record<string, unknown> = { environmentId };
  if (opts.clearMergeBaseBranch) patch.mergeBaseBranch = null;
  else if (opts.mergeBaseBranch !== undefined)
    patch.mergeBaseBranch = opts.mergeBaseBranch;
  if (opts.clearName) patch.name = null;
  else if (opts.name !== undefined) patch.name = opts.name;

  if (Object.keys(patch).length === 1) {
    throw new Error(
      "No changes requested. Provide --merge-base-branch, --clear-merge-base-branch, --name, or --clear-name.",
    );
  }
  return patch as EnvironmentUpdateArgs;
}

export function registerEnvironmentCommands(
  program: Command,
  getUrl: () => string,
): void {
  const env = program
    .command("environment")
    .description("Inspect and operate on first-class environments");

  env
    .command("providers")
    .description("List registered environment providers")
    .option(
      "--project <id>",
      "List structurally eligible providers for this project",
    )
    .option("--machine <id-or-name>", "Scope eligibility to this machine")
    .option("--host <id-or-name>", "Alias for --machine")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (opts: {
          host?: string;
          json?: boolean;
          machine?: string;
          project?: string;
        }) => {
          const machineTarget = resolveMachineTargetOption(opts);
          if (machineTarget !== undefined && opts.project === undefined) {
            throw new Error("--machine or --host requires --project <id>.");
          }
          const url = getUrl();
          const hostId =
            machineTarget !== undefined
              ? await resolveMachineHostId({
                  serverUrl: url,
                  target: machineTarget,
                })
              : undefined;
          const providers = await createCliRoomSdk(
            url,
          ).environments.listProviders({
            ...(opts.project !== undefined ? { projectId: opts.project } : {}),
            ...(hostId !== undefined ? { hostId } : {}),
          });
          if (outputJson(opts, providers)) return;
          if (providers.length === 0) {
            console.log("No environment providers available");
            return;
          }
          for (const p of providers) {
            const reqs = Object.entries(p.requires)
              .filter(([, needed]) => needed)
              .map(([key]) => key)
              .join(", ");
            const inputNote =
              p.inputs === null ? "" : "  takes --environment-inputs";
            let availNote = "";
            if (hostId !== undefined) {
              if (p.availability === null) availNote = "  availability: unknown";
              else if (p.availability.status === "available")
                availNote = "  availability: available";
              else
                availNote = `  availability: ${p.availability.status} (${p.availability.message})`;
            }
            console.log(
              `${p.id}  ${p.displayName}  ${reqs || "-"}${inputNote}${availNote}`,
            );
          }
        },
      ),
    );

  env
    .command("list", { isDefault: true })
    .description("List environments, including destroyed ones when requested")
    .option("--project <id>", "Only environments in this project")
    .option(
      "--provider <id>",
      "Only environments produced by this environment provider",
    )
    .option("--host <id-or-name>", "Only environments on this machine")
    .option(
      "--instance-key <key>",
      "Only the environment its provider named with this instance key",
    )
    .option(
      "--status <status>",
      "Only environments in this status: provisioning, ready, error, destroyed",
    )
    .option("--limit <n>", "At most this many rows, oldest first")
    .option("--offset <n>", "Skip this many rows")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (opts: {
          host?: string;
          instanceKey?: string;
          json?: boolean;
          limit?: string;
          offset?: string;
          project?: string;
          provider?: string;
          status?: string;
        }) => {
          const limit = parseOptionalNonNegativeInt(opts.limit, "--limit");
          const offset = parseOptionalNonNegativeInt(opts.offset, "--offset");
          const status =
            opts.status !== undefined
              ? parseStatusFlag(opts.status)
              : undefined;
          const url = getUrl();
          const hostId =
            opts.host !== undefined
              ? await resolveMachineHostId({
                  serverUrl: url,
                  target: opts.host,
                })
              : undefined;
          const rows = await createCliRoomSdk(url).environments.list({
            ...(opts.project ? { projectId: opts.project } : {}),
            ...(opts.provider ? { environmentProviderId: opts.provider } : {}),
            ...(opts.instanceKey ? { instanceKey: opts.instanceKey } : {}),
            ...(hostId !== undefined ? { hostId } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
          });
          if (outputJson(opts, rows)) return;
          for (const item of rows) {
            console.log(
              `${item.id}  ${item.status}  ${item.environmentProviderId ?? "-"}  ${item.path ?? "-"}`,
            );
          }
        },
      ),
    );

  env
    .command("delete <id>")
    .description(
      "Request provider cleanup; refused while threads are live or stopping",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean }) => {
        const sdk = createCliRoomSdk(getUrl());
        const res = await sdk.environments.delete({ environmentId: id });
        if (outputJson(opts, res)) return;
        const current = await sdk.environments.get({ environmentId: id });
        console.log(`Cleanup requested for environment ${id}.`);
        console.log(`Lifecycle: ${current.lifecycle.phase}`);
      }),
    );

  env
    .command("show <id>")
    .description("Show environment details")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean }) => {
        const item = await createCliRoomSdk(getUrl()).environments.get({
          environmentId: id,
        });
        if (outputJson(opts, item)) return;
        console.log(`Environment: ${item.id}`);
        console.log(`  Project: ${item.projectId}`);
        console.log(`  Status: ${item.status}`);
        console.log(`  Lifecycle: ${item.lifecycle.phase}`);
        if (item.lifecycle.restoreError !== undefined) {
          console.log(`  Restore error: ${item.lifecycle.restoreError}`);
        }
        if (item.lifecycle.keepReason !== undefined) {
          console.log(`  Kept: ${item.lifecycle.keepReason}`);
        }
        if (item.lifecycle.retireAt !== null) {
          console.log(
            `  Retire at: ${new Date(item.lifecycle.retireAt).toISOString()}`,
          );
        }
        if (item.lifecycle.teardown !== null) {
          console.log(
            `  Teardown: ${item.lifecycle.teardown.status} (attempt ${item.lifecycle.teardown.attempt})`,
          );
          if (item.lifecycle.teardown.message !== undefined) {
            console.log(
              `  Teardown message: ${item.lifecycle.teardown.message}`,
            );
          }
        }
        if (item.path) console.log(`  Path: ${item.path}`);
        if (item.name) console.log(`  Name: ${item.name}`);
        console.log(
          `  Provider: ${item.environmentProviderId ?? "none (attached directory)"}`,
        );
        if (item.branchName) console.log(`  Branch: ${item.branchName}`);
        if (item.defaultBranch)
          console.log(`  Default branch: ${item.defaultBranch}`);
        if (item.mergeBaseBranch)
          console.log(`  Merge base: ${item.mergeBaseBranch}`);
        console.log(`  Git repo: ${item.isGitRepo}`);
        console.log(`  Created: ${new Date(item.createdAt).toLocaleString()}`);
        console.log(`  Updated: ${new Date(item.updatedAt).toLocaleString()}`);
      }),
    );

  env
    .command("status <id>")
    .description("Show an environment's workspace status")
    .option("--merge-base-branch <branch>", "Include merge-base status")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string,
          opts: { json?: boolean; mergeBaseBranch?: string },
        ) => {
          const sdk = createCliRoomSdk(getUrl());
          const readStatus = () =>
            sdk.environments.status({
              environmentId: id,
              ...(opts.mergeBaseBranch !== undefined
                ? { mergeBaseBranch: opts.mergeBaseBranch }
                : {}),
            });
          let res = await readStatus();
          // Unarchive rebuilds a parked worktree in the background: wait up to a minute for its folder (#2815).
          const until = Date.now() + 60_000;
          while (res.outcome === "unavailable" && Date.now() < until) {
            const { phase } = (await sdk.environments.get({ environmentId: id }))
              .lifecycle;
            if (phase === "restoring") {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
            // The rebuild may have ended since the last read: read once more for its result.
            res = await readStatus();
            if (phase !== "restoring") break;
          }
          if (outputJson(opts, res)) return;
          if (res.outcome === "not_applicable") {
            console.log(`Status unavailable: ${res.message}`);
            return;
          }
          if (res.outcome === "unavailable") {
            console.log(`Status unavailable: ${res.failure.message}`);
            return;
          }
          const ws = res.workspace;
          console.log(`State: ${ws.workingTree.state}`);
          console.log(`Branch: ${ws.branch.currentBranch ?? "(detached)"}`);
          console.log(`Default branch: ${ws.branch.defaultBranch}`);
          console.log(`Changed files: ${ws.workingTree.files.length}`);
          if (ws.workingTree.lineStatsComplete) {
            console.log(`Insertions: +${ws.workingTree.insertions}`);
            console.log(`Deletions: -${ws.workingTree.deletions}`);
          } else {
            console.log("Line stats: unavailable for untracked files");
          }
          if (ws.mergeBase) {
            console.log(`Merge base: ${ws.mergeBase.mergeBaseBranch}`);
            console.log(`Ahead: ${ws.mergeBase.aheadCount}`);
            console.log(`Behind: ${ws.mergeBase.behindCount}`);
          }
        },
      ),
    );

  env
    .command("branches <id>")
    .description("List branches available in an environment")
    .option("--query <query>", "Branch-name filter")
    .option("--limit <count>", "Maximum local and remote branches")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string,
          opts: { json?: boolean; limit?: string; query?: string },
        ) => {
          assertDigitsLimit(opts.limit);
          const res = await createCliRoomSdk(
            getUrl(),
          ).environments.diffBranches({
            environmentId: id,
            ...(opts.query !== undefined ? { query: opts.query } : {}),
            ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
          });
          if (outputJson(opts, res)) return;
          const printGroup = (
            title: string,
            names: string[],
            truncated: boolean,
          ) => {
            console.log(title);
            if (names.length === 0) console.log("  (none)");
            else for (const name of names) console.log(`  ${name}`);
            if (truncated) console.log("  (truncated)");
          };
          printGroup("Local branches:", res.branches, res.branchesTruncated);
          printGroup(
            "Remote branches:",
            res.remoteBranches,
            res.remoteBranchesTruncated,
          );
        },
      ),
    );

  env
    .command("paths <id>")
    .description("Search an environment's files and directories")
    .option("--query <query>", "Fuzzy path query")
    .option("--limit <count>", "Maximum paths")
    .option("--files", "Include files")
    .option("--directories", "Include directories")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string,
          opts: {
            directories?: boolean;
            files?: boolean;
            json?: boolean;
            limit?: string;
            query?: string;
          },
        ) => {
          assertDigitsLimit(opts.limit);
          const filesOn = opts.files === true || opts.directories !== true;
          const dirsOn = opts.directories === true || opts.files !== true;
          const res = await createCliRoomSdk(getUrl()).environments.paths({
            environmentId: id,
            includeFiles: filesOn ? "true" : "false",
            includeDirectories: dirsOn ? "true" : "false",
            ...(opts.query !== undefined ? { query: opts.query } : {}),
            ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
          });
          if (outputJson(opts, res)) return;
          for (const entry of res.paths) {
            console.log(`${entry.kind}\t${entry.path}`);
          }
          if (res.truncated) console.log("(results truncated)");
        },
      ),
    );

  attachDiffTargetFlags(
    env.command("diff <id>").description("Show an environment's git diff"),
  )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: DiffTargetFlags) => {
        const res = await createCliRoomSdk(getUrl()).environments.diff(
          parseDiffTarget(id, opts),
        );
        if (outputJson(opts, res)) return;
        if (res.outcome === "not_applicable") {
          console.log(`Diff unavailable: ${res.message}`);
          return;
        }
        if (res.outcome === "unavailable") {
          console.log(`Diff unavailable: ${res.failure.message}`);
          return;
        }
        if (res.diff.files.trim()) console.log(res.diff.files.trimEnd());
        if (res.diff.shortstat.trim()) console.log(res.diff.shortstat.trim());
        if (res.diff.diff) console.log(res.diff.diff);
        if (res.diff.truncated) console.log("(diff truncated)");
      }),
    );

  attachDiffTargetFlags(
    env
      .command("diff-files <id>")
      .description("List changed files in an environment"),
  )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: DiffTargetFlags) => {
        const res = await createCliRoomSdk(getUrl()).environments.diffFiles(
          parseDiffTarget(id, opts),
        );
        if (outputJson(opts, res)) return;
        if (res.outcome === "not_applicable") {
          console.log(`Diff files unavailable: ${res.message}`);
          return;
        }
        if (res.outcome === "unavailable") {
          console.log(`Diff files unavailable: ${res.failure.message}`);
          return;
        }
        for (const f of res.files) {
          const displayPath = f.previousPath
            ? `${f.previousPath} -> ${f.path}`
            : f.path;
          const stats = f.binary ? "binary" : `+${f.additions} -${f.deletions}`;
          console.log(
            `${f.changeKind}\t${stats}\t${f.origin}\t${f.loadMode}\t${displayPath}`,
          );
        }
        if (res.shortstat.trim()) console.log(res.shortstat.trim());
        if (res.truncated) console.log("(additional changed files omitted)");
      }),
    );

  env
    .command("diff-file <id>")
    .description("Read one side of a changed environment file")
    .requiredOption(
      "--target <target>",
      "Diff target: uncommitted, branch_committed, all, or commit",
    )
    .requiredOption("--path <path>", "Repository-relative file path")
    .requiredOption("--side <side>", "File side: old or new")
    .option("--merge-base-ref <sha>", "Resolved merge-base SHA")
    .option("--sha <sha>", "Commit target SHA")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: DiffFileFlags) => {
        const res = await createCliRoomSdk(getUrl()).environments.diffFile(
          parseDiffFileArgs(id, opts),
        );
        if (outputJson(opts, res)) return;
        if (res.contentEncoding === "base64") {
          console.log(`Binary file: ${res.path}`);
          console.log(`Encoding: ${res.contentEncoding}`);
          console.log(`Size: ${res.sizeBytes} bytes`);
          if (res.mimeType) console.log(`MIME type: ${res.mimeType}`);
        }
        console.log(res.content);
      }),
    );

  env
    .command("diff-patch <id>")
    .description("Fetch patches for selected changed files")
    .requiredOption(
      "--target <target>",
      "Diff target: uncommitted, branch_committed, all, or commit",
    )
    .option(
      "--path <path>",
      "Changed file path (repeatable)",
      collectOption,
      [],
    )
    .option("--merge-base-branch <branch>", "Branch-based target base")
    .option("--sha <sha>", "Commit target SHA")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: DiffTargetFlags & { path: string[] }) => {
        const res = await createCliRoomSdk(getUrl()).environments.diffPatch(
          parseDiffPatchArgs(id, opts),
        );
        if (outputJson(opts, res)) return;
        if (res.outcome === "not_applicable") {
          console.log(`Diff patches unavailable: ${res.message}`);
          return;
        }
        if (res.outcome === "unavailable") {
          console.log(`Diff patches unavailable: ${res.failure.message}`);
          return;
        }
        for (const p of res.patches) {
          console.log(`File: ${p.path}`);
          console.log(p.patch);
          if (p.truncated) console.log("(patch truncated)");
        }
      }),
    );

  env
    .command("update <id>")
    .description("Update environment metadata")
    .option(
      "--merge-base-branch <branch>",
      "Set the merge-base branch override",
    )
    .option("--clear-merge-base-branch", "Clear the merge-base branch override")
    .option("--name <name>", "Set the environment display name")
    .option("--clear-name", "Clear the environment display name")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: UpdateFlags) => {
        const payload = parseUpdateArgs(id, opts);
        const updated = await createCliRoomSdk(getUrl()).environments.update(
          payload,
        );
        if (outputJson(opts, updated)) return;
        console.log(`Environment ${updated.id} updated`);
        if (opts.clearMergeBaseBranch || opts.mergeBaseBranch !== undefined) {
          console.log(
            updated.mergeBaseBranch
              ? `Merge base branch: ${updated.mergeBaseBranch}`
              : "Merge base branch cleared",
          );
        }
        if (opts.clearName || opts.name !== undefined) {
          console.log(updated.name ? `Name: ${updated.name}` : "Name cleared");
        }
      }),
    );

  env
    .command("commit <id>")
    .description("Commit changes in an environment")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean }) => {
        const res = await createCliRoomSdk(getUrl())
          .environments.commit({ environmentId: id })
          .catch((err: unknown) => {
            throw prependErrorContext(
              `Failed to commit in environment ${id}`,
              err,
            );
          });
        if (outputJson(opts, res)) return;
        console.log(`${res.message} [committed]`);
      }),
    );

  env
    .command("archive-threads <id>")
    .description("Archive every active thread in an environment")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean }) => {
        const res = await createCliRoomSdk(
          getUrl(),
        ).environments.archiveThreads({ environmentId: id });
        if (outputJson(opts, res)) return;
        console.log(
          `Archived ${res.archivedThreadIds.length} thread(s) in environment ${id}`,
        );
      }),
    );

  registerPullRequestSubcommands(env, getUrl);
}

function registerPullRequestSubcommands(
  env: Command,
  getUrl: () => string,
): void {
  const pr = env
    .command("pull-request")
    .description("Inspect and manage an environment's pull request");

  pr.command("show <id>")
    .description("Show an environment's pull request")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean }) => {
        const res = await createCliRoomSdk(getUrl()).environments.pullRequest({
          environmentId: id,
        });
        if (outputJson(opts, res)) return;
        if (res.outcome === "unavailable") {
          console.log(`Pull request lookup unavailable: ${res.message}`);
          return;
        }
        if (res.outcome === "absent") {
          console.log("No pull request found");
          return;
        }
        const info = res.pullRequest;
        console.log(`Pull request: #${info.number} ${info.state} - ${info.title}`);
        console.log(`URL: ${info.url}`);
        console.log(`Branch: ${info.headRefName} -> ${info.baseRefName}`);
        console.log(`Attention: ${info.attention}`);
        console.log(
          `Checks: ${info.checks.state} (${info.checks.passedCount} passed, ${info.checks.failedCount} failed, ${info.checks.pendingCount} pending, ${info.checks.totalCount} total)`,
        );
        console.log(
          `Review: ${info.review.state} (${info.review.reviewRequestCount} requested)`,
        );
        console.log(`Merge: ${info.mergeability.state}`);
      }),
    );

  pr.command("ready <id>")
    .description("Mark a pull request ready for review")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean }) => {
        const res = await createCliRoomSdk(
          getUrl(),
        ).environments.markPullRequestReady({ environmentId: id });
        if (outputJson(opts, res)) return;
        console.log(res.message);
      }),
    );

  pr.command("draft <id>")
    .description("Convert a pull request to draft")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean }) => {
        const res = await createCliRoomSdk(
          getUrl(),
        ).environments.markPullRequestDraft({ environmentId: id });
        if (outputJson(opts, res)) return;
        console.log(res.message);
      }),
    );

  pr.command("merge <id>")
    .description("Merge a pull request")
    .option(
      "--method <method>",
      "Merge method: merge, squash, or rebase",
      "merge",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string,
          opts: { json?: boolean; method?: string },
        ) => {
          const method = opts.method ?? "merge";
          if (!VALID_MERGE_METHODS.has(method)) {
            throw new Error("--method must be merge, squash, or rebase.");
          }
          const res = await createCliRoomSdk(
            getUrl(),
          ).environments.mergePullRequest({
            environmentId: id,
            method: method as "merge" | "squash" | "rebase",
          });
          if (outputJson(opts, res)) return;
          console.log(res.message);
        },
      ),
    );
}
