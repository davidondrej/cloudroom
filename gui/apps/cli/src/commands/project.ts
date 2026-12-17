import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { Command } from "commander";
import type {
  CreateProjectSourceRequest,
  ProjectResponse,
  UpdateProjectSourceRequest,
} from "@cloudroom/server-contract";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { resolveLocalHostId } from "../daemon.js";
import { columnWidths, printBorderlessTable } from "../table.js";
import { confirmDestructiveAction, outputJson } from "./helpers.js";
import {
  resolveMachineEnvironmentRouting,
  resolveMachineHostId,
  resolveMachineTargetOption,
} from "./machine.js";

type ProjectSource = ProjectResponse["sources"][number];

interface WorkspaceRoutingFlags {
  environment?: string;
  host?: string;
  machine?: string;
}

interface DiscoveryFlags extends WorkspaceRoutingFlags {
  json?: boolean;
  limit?: string;
  provider?: string;
  query?: string;
}

interface SourceAddFlags {
  clone?: boolean;
  default?: boolean;
  host?: string;
  json?: boolean;
  machine?: string;
  path?: string;
  remoteUrl?: string;
  targetPath?: string;
}

function attachWorkspaceRoutingFlags(cmd: Command): Command {
  return cmd
    .option("--machine <id-or-name>", "Project source machine")
    .option("--host <id-or-name>", "Alias for --machine")
    .option(
      "--environment <id>",
      "Environment workspace (mutually exclusive with machine)",
    );
}

async function resolveTargetHost(
  flags: { host?: string; machine?: string },
  serverUrl: string,
): Promise<string> {
  const target = resolveMachineTargetOption(flags);
  if (!target) return resolveLocalHostId();
  return resolveMachineHostId({
    requireConnected: true,
    serverUrl,
    target,
  });
}

function makeSourceAddBody(
  flags: SourceAddFlags,
  hostId: string,
): CreateProjectSourceRequest {
  if (flags.clone && flags.path) {
    throw new Error("Cannot combine --clone with --path.");
  }
  if (!flags.clone && (flags.remoteUrl || flags.targetPath)) {
    throw new Error("--remote-url and --target-path require --clone.");
  }
  if (flags.clone) {
    return {
      hostId,
      type: "clone",
      ...(flags.remoteUrl ? { remoteUrl: flags.remoteUrl } : {}),
      ...(flags.targetPath ? { targetPath: flags.targetPath } : {}),
    };
  }
  if (!flags.path) {
    throw new Error("Provide --path or --clone.");
  }
  return { hostId, path: flags.path, type: "local_path" };
}

function makeSourceUpdateBody(
  existing: ProjectSource,
  flags: { default?: boolean; path?: string },
): UpdateProjectSourceRequest {
  if (!flags.path && !flags.default) {
    throw new Error("Provide --path and/or --default.");
  }
  return {
    type: existing.type,
    ...(flags.default ? { isDefault: true } : {}),
    ...(flags.path ? { path: flags.path } : {}),
  };
}

async function resolveAttachmentMime(
  localPath: string,
  filename: string,
  explicit?: string,
): Promise<string> {
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (!trimmed) throw new Error("--mime-type must not be empty.");
    return trimmed;
  }
  const { lookupMimeType } = await import("@cloudroom/config/mime-types");
  const guessed = lookupMimeType(filename) || lookupMimeType(localPath);
  return typeof guessed === "string" ? guessed : "application/octet-stream";
}

function formatSourceLine(src: ProjectSource): string {
  return `${src.id}  ${src.type}  ${src.path}${src.isDefault ? " [default]" : ""}`;
}

function renderProjectDetails(proj: ProjectResponse): void {
  const lines = [
    "",
    `  ID:       ${proj.id}`,
    `  Name:     ${proj.name}`,
    `  Created:  ${new Date(proj.createdAt).toLocaleString()}`,
    `  Updated:  ${new Date(proj.updatedAt).toLocaleString()}`,
  ];
  if (proj.sources.length > 0) {
    lines.push("  Sources:");
    for (const src of proj.sources) {
      lines.push(
        `    ${src.type}  ${src.path}${src.isDefault ? " [default]" : ""}`,
      );
    }
  }
  lines.push("");
  for (const line of lines) console.log(line);
}

function renderProjectList(projects: ProjectResponse[]): void {
  const rows = projects.map((proj) => {
    const primary = proj.sources.find((s) => s.isDefault) ?? proj.sources[0];
    return [proj.id, proj.name, primary?.path ?? "-"];
  });
  printBorderlessTable(
    {
      head: ["ID", "Name", "Path"],
      colWidths: columnWidths(rows, [4, 4, 4]),
      trimTrailingWhitespace: true,
    },
    rows,
  );
}

export function registerProjectCommands(
  program: Command,
  getUrl: () => string,
): void {
  const project = program
    .command("project")
    .description("Inspect and manage projects");

  registerAttachmentSubcommands(project, getUrl);
  registerSourceSubcommands(project, getUrl);

  project
    .command("list")
    .description("List projects")
    .option("--include-personal", "Include the personal project")
    .option("--hidden", "List only projects hidden from the sidebar")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (opts: {
          hidden?: boolean;
          includePersonal?: boolean;
          json?: boolean;
        }) => {
          const items = await createCliRoomSdk(getUrl()).projects.list({
            includePersonal: opts.includePersonal,
            ...(opts.hidden ? { hidden: true } : {}),
          });
          if (outputJson(opts, items)) return;
          if (items.length === 0) {
            console.log("No projects found");
            return;
          }
          renderProjectList(items);
        },
      ),
    );

  project
    .command("history <id>")
    .description("List a project's prompt history")
    .option("--limit <count>", "Maximum history entries")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (id: string, opts: { json?: boolean; limit?: string }) => {
          if (opts.limit !== undefined && !/^\d+$/u.test(opts.limit)) {
            throw new Error("--limit must be a positive integer.");
          }
          const history = await createCliRoomSdk(
            getUrl(),
          ).projects.promptHistory({
            projectId: id,
            ...(opts.limit ? { limit: opts.limit } : {}),
          });
          if (outputJson(opts, history)) return;
          console.log(JSON.stringify(history, null, 2));
        },
      ),
    );

  project
    .command("reorder <id>")
    .description("Move a project between adjacent projects")
    .option("--after <id>", "Previous project, or omit for the start")
    .option("--before <id>", "Next project, or omit for the end")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string,
          opts: { after?: string; before?: string; json?: boolean },
        ) => {
          const res = await createCliRoomSdk(getUrl()).projects.reorder({
            projectId: id,
            previousProjectId: opts.after ?? null,
            nextProjectId: opts.before ?? null,
          });
          if (outputJson(opts, res)) return;
          console.log(`Project ${id} reordered`);
        },
      ),
    );

  project
    .command("branches <id>")
    .description("List branches available for a project source")
    .option("--machine <id-or-name>", "Source machine ID or unambiguous name")
    .option("--host <id-or-name>", "Alias for --machine")
    .option("--query <query>", "Branch-name filter")
    .option("--limit <count>", "Maximum branches")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: DiscoveryFlags) => {
        const url = getUrl();
        const target = resolveMachineTargetOption(opts);
        if (!target) throw new Error("Provide --machine or --host.");
        const res = await createCliRoomSdk(url).projects.branches({
          projectId: id,
          hostId: await resolveMachineHostId({ serverUrl: url, target }),
          ...(opts.query ? { query: opts.query } : {}),
          ...(opts.limit ? { limit: opts.limit } : {}),
        });
        if (outputJson(opts, res)) return;
        console.log(JSON.stringify(res, null, 2));
      }),
    );

  attachWorkspaceRoutingFlags(project.command("paths <id>"))
    .description("Search project workspace files and directories")
    .option("--query <query>", "Fuzzy path query")
    .option("--limit <count>", "Maximum paths")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: DiscoveryFlags) => {
        const url = getUrl();
        const routing = await resolveMachineEnvironmentRouting(opts, url);
        const res = await createCliRoomSdk(url).projects.paths({
          projectId: id,
          ...routing,
          includeFiles: "true",
          includeDirectories: "true",
          ...(opts.query ? { query: opts.query } : {}),
          ...(opts.limit ? { limit: opts.limit } : {}),
        });
        if (outputJson(opts, res)) return;
        console.log(JSON.stringify(res, null, 2));
      }),
    );

  attachWorkspaceRoutingFlags(project.command("commands <id>"))
    .description("List provider commands and skills available to a project")
    .requiredOption("--provider <id>", "Provider ID")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: DiscoveryFlags) => {
        const url = getUrl();
        const routing = await resolveMachineEnvironmentRouting(opts, url);
        const res = await createCliRoomSdk(url).projects.commands({
          projectId: id,
          provider: opts.provider ?? "",
          ...routing,
        });
        if (outputJson(opts, res)) return;
        console.log(JSON.stringify(res, null, 2));
      }),
    );

  attachWorkspaceRoutingFlags(project.command("files <id>"))
    .description("List files in a project workspace")
    .option("--query <query>", "Fuzzy file query")
    .option("--limit <count>", "Maximum files")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: DiscoveryFlags) => {
        const url = getUrl();
        const routing = await resolveMachineEnvironmentRouting(opts, url);
        const res = await createCliRoomSdk(url).projects.files({
          projectId: id,
          ...routing,
          ...(opts.query ? { query: opts.query } : {}),
          ...(opts.limit ? { limit: opts.limit } : {}),
        });
        if (outputJson(opts, res)) return;
        console.log(JSON.stringify(res, null, 2));
      }),
    );

  attachWorkspaceRoutingFlags(project.command("content <id> <path>"))
    .description("Read project workspace file content")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, filePath: string, opts: DiscoveryFlags) => {
        const url = getUrl();
        const routing = await resolveMachineEnvironmentRouting(opts, url);
        const res = await createCliRoomSdk(url).projects.fileContent({
          projectId: id,
          path: filePath,
          ...routing,
        });
        if (outputJson(opts, res)) return;
        console.log(res.content);
      }),
    );

  project
    .command("create")
    .description("Create a project")
    .requiredOption("--name <name>", "Project name")
    .option("--root <path>", "Project source path")
    .option(
      "--machine <id-or-name>",
      "Execution machine ID or unambiguous name",
    )
    .option("--host <id-or-name>", "Alias for --machine")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (opts: {
          host?: string;
          json?: boolean;
          machine?: string;
          name: string;
          root?: string;
        }) => {
          const url = getUrl();
          const hostId = await resolveTargetHost(opts, url);
          if (!opts.root) throw new Error("Provide --path.");
          const created = await createCliRoomSdk(url).projects.create({
            name: opts.name,
            source: { hostId, path: opts.root, type: "local_path" },
          });
          if (outputJson(opts, created)) return;
          console.log(`Project created: ${created.id}`);
          renderProjectDetails(created);
        },
      ),
    );

  project
    .command("show <id>")
    .description("Show project details")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean }) => {
        const found = await createCliRoomSdk(getUrl()).projects.get({
          projectId: id,
        });
        if (outputJson(opts, found)) return;
        renderProjectDetails(found);
      }),
    );

  project
    .command("update <id>")
    .description("Update a project")
    .option("--name <name>", "Set the project name")
    .option("--git-remote-url <url>", "Set the Git remote of a project that has none")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { gitRemoteUrl?: string; json?: boolean; name?: string }) => {
        if (!opts.name && !opts.gitRemoteUrl) {
          throw new Error("No changes requested. Provide --name and/or --git-remote-url.");
        }
        const updated = await createCliRoomSdk(getUrl()).projects.update({
          projectId: id,
          ...(opts.name ? { name: opts.name } : {}),
          ...(opts.gitRemoteUrl ? { gitRemoteUrl: opts.gitRemoteUrl } : {}),
        });
        if (outputJson(opts, updated)) return;
        console.log(`Project ${updated.id} updated`);
        renderProjectDetails(updated);
      }),
    );

  const visibilityOps = [
    {
      name: "hide",
      hidden: true,
      desc: "Hide a project from the sidebar. Its threads and loops keep running. Nothing is archived or deleted.",
      verb: "hidden",
    },
    {
      name: "unhide",
      hidden: false,
      desc: "Show a hidden project in the sidebar again",
      verb: "shown",
    },
  ] as const;

  for (const op of visibilityOps) {
    project
      .command(`${op.name} <id>`)
      .description(op.desc)
      .option("--json", "Print machine-readable JSON output")
      .action(
        action(async (id: string, opts: { json?: boolean }) => {
          const updated = await createCliRoomSdk(getUrl()).projects.update({
            projectId: id,
            hidden: op.hidden,
          });
          if (outputJson(opts, updated)) return;
          console.log(`Project ${updated.id} ${op.verb}`);
        }),
      );
  }

  project
    .command("delete <id>")
    .description(
      "Delete a project and all its threads, including archived ones. Use hide to keep them.",
    )
    .option("--yes", "Skip confirmation prompt")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean; yes?: boolean }) => {
        if (
          !opts.yes &&
          !(await confirmDestructiveAction(
            `Delete project ${id} and all its threads?`,
          ))
        ) {
          console.log("Aborted.");
          return;
        }
        await createCliRoomSdk(getUrl()).projects.delete({ projectId: id });
        if (outputJson(opts, { ok: true, id })) return;
        console.log(`Project ${id} deleted`);
      }),
    );
}

function registerAttachmentSubcommands(
  project: Command,
  getUrl: () => string,
): void {
  const attachment = project
    .command("attachment")
    .description("Upload and download server-managed project attachments");

  attachment
    .command("upload <id>")
    .description("Upload a file read from this CLI machine")
    .requiredOption(
      "--client-file <path>",
      "File path on this CLI machine (not the thread execution host)",
    )
    .option("--filename <name>", "Filename stored in attachment metadata")
    .option(
      "--mime-type <type>",
      "MIME type (inferred from filename by default)",
    )
    .option("--json", "Print the uploaded attachment DTO")
    .action(
      action(
        async (
          id: string,
          opts: {
            clientFile: string;
            filename?: string;
            json?: boolean;
            mimeType?: string;
          },
        ) => {
          const filename = opts.filename ?? basename(opts.clientFile);
          if (!filename.trim()) {
            throw new Error("Attachment filename must not be empty.");
          }
          const [bytes, mimeType] = await Promise.all([
            readFile(opts.clientFile),
            resolveAttachmentMime(opts.clientFile, filename, opts.mimeType),
          ]);
          const uploaded = await createCliRoomSdk(
            getUrl(),
          ).projects.attachments.upload({
            clientFile: bytes,
            filename,
            mimeType,
            projectId: id,
          });
          if (outputJson(opts, uploaded)) return;
          console.log(`Attachment uploaded: ${uploaded.path}`);
        },
      ),
    );

  attachment
    .command("download <id> <attachmentPath>")
    .description("Download an attachment to this CLI machine")
    .requiredOption(
      "--client-file <path>",
      "Destination path on this CLI machine",
    )
    .option("--json", "Print machine-readable download metadata")
    .action(
      action(
        async (
          id: string,
          attachmentPath: string,
          opts: { clientFile: string; json?: boolean },
        ) => {
          const file = await createCliRoomSdk(
            getUrl(),
          ).projects.attachments.read({
            path: attachmentPath,
            projectId: id,
          });
          await writeFile(opts.clientFile, file.bytes);
          const summary = {
            attachmentPath,
            clientFile: opts.clientFile,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
          };
          if (outputJson(opts, summary)) return;
          console.log(`Attachment downloaded: ${opts.clientFile}`);
        },
      ),
    );
}

function registerSourceSubcommands(
  project: Command,
  getUrl: () => string,
): void {
  const source = project
    .command("source")
    .description("Manage project sources");

  source
    .command("add <projectId>")
    .description("Add a source to a project")
    .option("--path <path>", "Local path source")
    .option("--clone", "Clone the project's Git remote on the machine")
    .option("--remote-url <url>", "Git remote URL override for --clone")
    .option("--target-path <path>", "Destination path override for --clone")
    .option(
      "--machine <id-or-name>",
      "Execution machine ID or unambiguous name",
    )
    .option("--host <id-or-name>", "Alias for --machine")
    .option("--default", "Mark the new source as default")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (projectId: string, opts: SourceAddFlags) => {
        const url = getUrl();
        const sdk = createCliRoomSdk(url);
        // Validate flags before querying hosts.
        makeSourceAddBody(opts, "validation-only");
        const hostId = await resolveTargetHost(opts, url);
        const created = await sdk.projects.sources.add({
          projectId,
          ...makeSourceAddBody(opts, hostId),
        });
        const finalSource = opts.default
          ? await sdk.projects.sources.update({
              projectId,
              sourceId: created.id,
              isDefault: true,
              type: "local_path",
            })
          : created;
        if (outputJson(opts, finalSource)) return;
        console.log(`Project source added: ${finalSource.id}`);
        console.log(formatSourceLine(finalSource));
      }),
    );

  source
    .command("update <projectId> <sourceId>")
    .description("Update a project source")
    .option("--path <path>", "New local path for a local path source")
    .option("--default", "Mark this source as default")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          projectId: string,
          sourceId: string,
          opts: { default?: boolean; json?: boolean; path?: string },
        ) => {
          const sdk = createCliRoomSdk(getUrl());
          const foundProject = await sdk.projects.get({ projectId });
          const existing = foundProject.sources.find((s) => s.id === sourceId);
          if (!existing) {
            throw new Error(
              `Project source ${sourceId} not found on project ${foundProject.id}.`,
            );
          }
          const updated = await sdk.projects.sources.update({
            projectId,
            sourceId,
            ...makeSourceUpdateBody(existing, opts),
          });
          if (outputJson(opts, updated)) return;
          console.log(`Project source updated: ${updated.id}`);
          console.log(formatSourceLine(updated));
        },
      ),
    );

  source
    .command("delete <projectId> <sourceId>")
    .description("Delete a project source")
    .option("--yes", "Skip confirmation prompt")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          projectId: string,
          sourceId: string,
          opts: { json?: boolean; yes?: boolean },
        ) => {
          if (
            !opts.yes &&
            !(await confirmDestructiveAction(
              `Delete project source ${sourceId} from project ${projectId}?`,
            ))
          ) {
            console.log("Aborted.");
            return;
          }
          await createCliRoomSdk(getUrl()).projects.sources.delete({
            projectId,
            sourceId,
          });
          if (outputJson(opts, { ok: true, projectId, sourceId })) return;
          console.log(`Project source ${sourceId} deleted`);
        },
      ),
    );
}
