import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { RoomPluginApi, PluginCliContext, PluginCliResult } from "@cloudroom/plugin-sdk";
import { postComment, type createTasksHandlers } from "./api.js";
import type { AttachmentService } from "./attachments.js";
import {
  attachmentUrl,
  DEFAULT_PAGE_LIMIT,
  errText,
  MAX_PAGE_LIMIT,
  PRESET_PERMISSIONS,
  PRESET_REASONING,
  PRESET_SERVICE_TIERS,
  TASK_PRIORITIES,
  TASK_SORTS,
  TASK_STATUSES,
  TASKS_VERSION,
  tasksRpcContract,
  ULID_RE,
  type Folder,
  type Preset,
  type PresetEnvironmentKind,
  type PresetPermissionMode,
  type PresetReasoningLevel,
  type PresetServiceTier,
  type Project,
  type Task,
  type TaskMutationResult,
  type TaskPriority,
  type TaskSort,
  type TaskStatus,
} from "./contract.js";
import type { createDelegationHandlers } from "./delegate.js";
import { stripBlobPath, type TasksDb } from "./store.js";

type ApiHandlers = ReturnType<typeof createTasksHandlers>;
type DelegateHandlers = ReturnType<typeof createDelegationHandlers>;

class CliInputError extends Error {}

interface ParsedCli {
  pos: string[];
  values: Map<string, string[]>;
  flags: Set<string>;
}

type OptSpec = { args?: string; values?: readonly string[]; flags?: readonly string[] };

// Options each subcommand reads. Drives parsing, unknown-option errors, and `<command> --help`.
const PRESET_VALUES = ["name", "provider", "model", "reasoning", "permission", "service-tier", "environment", "base-branch", "machine", "instructions"];
const CLI_OPTS: Record<string, OptSpec> = {
  status: {},
  "project create": { values: ["name", "prefix", "color", "folder", "link-room-project", "link-bb-project"] },
  "project list": {},
  "project show": { args: "<prefix-or-id>" },
  "project update": {
    args: "<prefix-or-id>",
    values: ["name", "color", "rename-prefix", "folder", "link-room-project", "link-bb-project"],
    flags: ["no-folder", "unlink-room-project", "unlink-bb-project"],
  },
  "folder create": { values: ["name", "parent"] },
  "folder list": {},
  "folder update": { args: "<id-or-name>", values: ["name", "parent"], flags: ["no-parent"] },
  "folder delete": { args: "<id-or-name>" },
  create: {
    values: ["title", "project", "description", "description-file", "status", "priority", "label", "due", "parent", "attach", "machine"],
  },
  list: { values: ["project", "status", "priority", "label", "search", "sort", "limit", "cursor"], flags: ["active"] },
  show: { args: "<key-or-id>" },
  update: {
    args: "<key-or-id>",
    values: ["title", "description", "description-file", "status", "priority", "due", "parent", "add-label", "remove-label", "machine"],
    flags: ["no-due", "no-parent"],
  },
  comment: { args: "<key-or-id>", values: ["body", "body-file", "author", "machine"], flags: ["notify"] },
  "label create": { values: ["project", "name", "color"] },
  "label list": { values: ["project"] },
  "label delete": { args: "<name-or-id>", values: ["project"] },
  "attachment add": { args: "<key-or-comment-id>", values: ["file", "name", "machine"] },
  "attachment get": { args: "<attachment-id>", values: ["out", "machine"] },
  "attachment list": { args: "<key>" },
  "attachment remove": { args: "<attachment-id>", flags: ["remove-references"] },
  "preset list": {},
  "preset show": { args: "<name-or-id>" },
  "preset create": { values: PRESET_VALUES },
  "preset update": { args: "<name-or-id>", values: PRESET_VALUES },
  "preset delete": { args: "<name-or-id>" },
  dispatch: { args: "<key>", values: ["preset", "instructions"] },
  attach: { args: "<key>", values: ["thread"] },
  detach: { args: "<key>", values: ["thread"] },
  threads: { args: "<key>" },
  "seed-demo": { flags: ["yes"] },
};
const COMMON_FLAGS = ["json", "help"];
const HIDDEN_OPTS = new Set(["link-bb-project", "unlink-bb-project"]);
const VALUE_OPTS = new Set(Object.values(CLI_OPTS).flatMap((s) => s.values ?? []));

const specKey = (cmd: string, pos: readonly string[]): string => (cmd in CLI_OPTS ? cmd : `${cmd} ${pos[0] ?? ""}`);

function commandHelp(cmd: string, pos: readonly string[]): string | undefined {
  const key = specKey(cmd, pos);
  const spec = CLI_OPTS[key];
  if (!spec) {
    const subs = Object.keys(CLI_OPTS).filter((k) => k.startsWith(`${cmd} `));
    if (!subs.length) return undefined;
    return [`Usage: room-cli tasks ${cmd} <command> [options]`, "", "Commands:", ...subs.map((k) => `  ${k}`), "", `Run room-cli tasks ${cmd} <command> --help for options.`].join("\n");
  }
  const visible = (names: readonly string[] = []) => names.filter((n) => !HIDDEN_OPTS.has(n));
  const lines = [...visible(spec.values).map((n) => `  --${n} <value>`), ...visible([...(spec.flags ?? []), ...COMMON_FLAGS]).map((n) => `  --${n}`)];
  return [`Usage: room-cli tasks ${key}${spec.args ? ` ${spec.args}` : ""} [options]`, "", "Options:", ...lines].join("\n");
}

function checkOptions(cmd: string, parsed: ParsedCli): void {
  const key = specKey(cmd, parsed.pos);
  const spec = CLI_OPTS[key];
  if (!spec) return; // Unknown command or subcommand: the dispatcher reports it.
  const flags = new Set([...(spec.flags ?? []), ...COMMON_FLAGS]);
  const values = new Set(spec.values ?? []);
  const hint = `Run room-cli tasks ${key} --help for options.`;
  for (const name of parsed.values.keys()) {
    if (flags.has(name)) throw new CliInputError(`--${name} does not take a value. ${hint}`);
    if (!values.has(name)) throw new CliInputError(`Unknown option --${name} for tasks ${key}. ${hint}`);
  }
  for (const name of parsed.flags) {
    if (!flags.has(name)) throw new CliInputError(`Unknown option --${name} for tasks ${key}. ${hint}`);
  }
}

function parseCli(argv: readonly string[]): ParsedCli {
  const pos: string[] = [];
  const values = new Map<string, string[]>();
  const flags = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith("--") || tok === "--") {
      if (tok === "-h") {
        flags.add("help");
      } else {
        pos.push(tok);
      }
      continue;
    }
    const eq = tok.indexOf("=");
    const key = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
    if (eq >= 0) {
      const arr = values.get(key) ?? [];
      arr.push(tok.slice(eq + 1));
      values.set(key, arr);
      continue;
    }
    if (VALUE_OPTS.has(key)) {
      const next = argv[++i];
      if (next === undefined) throw new CliInputError(`--${key} requires a value`);
      const arr = values.get(key) ?? [];
      arr.push(next);
      values.set(key, arr);
    } else {
      flags.add(key);
    }
  }
  return { pos, values, flags };
}

const getOpt = (p: ParsedCli, name: string): string | undefined => p.values.get(name)?.at(-1);
const getAllOpts = (p: ParsedCli, name: string): string[] => p.values.get(name) ?? [];
const reqOpt = (p: ParsedCli, name: string): string => {
  const v = getOpt(p, name);
  if (!v?.trim()) throw new CliInputError(`Missing required option --${name}`);
  return v.trim();
};

const fmtJson = (data: unknown): PluginCliResult => ({ exitCode: 0, stdout: `${JSON.stringify(data, null, 2)}\n` });
const fmtText = (text: string): PluginCliResult => ({ exitCode: 0, stdout: text.endsWith("\n") ? text : `${text}\n` });

function fmtTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cols: readonly string[]) => cols.map((c, i) => (c ?? "").padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(headers), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function unwrapTask(res: TaskMutationResult): Task {
  if (!res.ok) throw new CliInputError(res.error.message);
  return res.task;
}

function pickPrefix(name: string, taken: Set<string>): string {
  let base = name.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!base || !/^[A-Z]/.test(base)) base = `P${base}`;
  base = base.slice(0, 10);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const suffix = String(i);
    const cand = `${base.slice(0, Math.max(1, 10 - suffix.length))}${suffix}`;
    if (!taken.has(cand)) return cand;
  }
  throw new CliInputError(`Could not derive a unique prefix from "${name}"`);
}

type FileScope = { hostId?: string; rootPath?: string };

function requirePresetMode(allowed: readonly PresetPermissionMode[], mode: PresetPermissionMode): void {
  if (!allowed.includes(mode)) throw new CliInputError(`This thread cannot use a ${mode} preset.`);
}

async function resolveMachineId(domain: ApiHandlers, ref: string): Promise<string> {
  const { machines } = await domain.listMachines({});
  const needle = ref.trim().toLowerCase();
  const hit = machines.find((m) => m.id.toLowerCase() === needle || m.name.toLowerCase() === needle);
  if (!hit) throw new CliInputError(`Machine not found: ${ref}`);
  return hit.id;
}

async function resolveFileScope(
  api: RoomPluginApi,
  domain: ApiHandlers,
  parsed: ParsedCli,
  ctx: PluginCliContext,
): Promise<FileScope> {
  const machineArg = getOpt(parsed, "machine");
  const machineId = machineArg ? await resolveMachineId(domain, machineArg) : undefined;
  if (!ctx.threadId) return machineId ? { hostId: machineId } : {};

  const mode = (await api.sdk.threads.defaultExecutionOptions({ threadId: ctx.threadId }).catch(() => null))?.permissionMode;
  if (mode === "full" && machineId) return { hostId: machineId };
  const thread = await api.sdk.threads.get({ threadId: ctx.threadId });
  const env = thread.environmentId ? await api.sdk.environments.get({ environmentId: thread.environmentId }) : undefined;
  if (mode === "full") return env ? { hostId: env.hostId } : {};

  if (!env?.path || (machineId && machineId !== env.hostId)) {
    throw new CliInputError(
      `Thread ${ctx.threadId} runs in ${mode ?? "restricted"} mode and may only access files inside its own workspace on its own machine`,
    );
  }
  const envPath = env.path;
  const primary = (await api.sdk.system.config().catch(() => null))?.primaryHostId;
  const rootPath = primary === env.hostId ? await realpath(envPath).catch(() => envPath) : envPath;
  return { hostId: env.hostId, rootPath };
}

async function readWorkspaceFile(api: RoomPluginApi, scope: FileScope, filePath: string): Promise<{ bytes: Buffer; text: string | null }> {
  const res = await api.sdk.files.read({ ...scope, path: filePath });
  return {
    bytes: Buffer.from(res.content, res.contentEncoding === "base64" ? "base64" : "utf8"),
    text: res.contentEncoding === "utf8" ? res.content : null,
  };
}

const ROOT_HELP = [
  "Usage: room-cli tasks <command> [options]",
  "",
  "Commands:",
  "  status                         Show plugin status",
  "  project create|list|show|update",
  "  folder create|list|update|delete",
  "  create                         Create a task",
  "  list                           List tasks",
  "  show <key-or-id>               Show task details",
  "  update <key-or-id>             Update a task",
  "  comment <key-or-id>            Add a comment",
  "  label create|list|delete",
  "  attachment add|get|list|remove",
  "  preset list|show|create|update|delete",
  "  dispatch <key> --preset <name> Dispatch task to an agent thread",
  "  attach <key> [--thread ID]     Attach a thread to a task",
  "  detach <key> [--thread ID]     Detach a thread from a task",
  "  threads <key>                  List attached threads",
  "  seed-demo --yes                Create sample data",
  "",
  "Run room-cli tasks <command> --help for its options.",
].join("\n");

export function registerTasksCli(
  api: RoomPluginApi,
  store: TasksDb,
  rawDomain: ApiHandlers,
  delegation: DelegateHandlers,
  attachments: AttachmentService,
): void {
  // Validate every CLI call against the exact RPC input schema so invalid values (e.g. 2026-02-31) never bypass contract checks.
  const domain = new Proxy(rawDomain, {
    get(target, prop, receiver) {
      const fn = Reflect.get(target, prop, receiver);
      if (typeof fn !== "function" || typeof prop !== "string" || !(prop in tasksRpcContract)) {
        return fn;
      }
      const method = prop as keyof typeof tasksRpcContract;
      return (input: unknown) => {
        const parsed = tasksRpcContract[method].input.safeParse(input);
        if (!parsed.success) {
          const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
          throw new CliInputError(msg);
        }
        return (fn as (arg: unknown) => unknown)(parsed.data);
      };
    },
  });
  const resolveProjectRef = (ref: string): Project => {
    const norm = ref.trim().toUpperCase();
    const hit = store.listProjects().find((p) => p.id.toUpperCase() === norm || p.prefix.toUpperCase() === norm);
    if (!hit) throw new CliInputError(`Project not found: ${ref}`);
    return hit;
  };

  const resolveDefaultProject = (ctx: PluginCliContext, required: boolean): Project | undefined => {
    if (!ctx.projectId) {
      if (required) throw new CliInputError("Pass --project or run inside a linked Cloudroom project");
      return undefined;
    }
    const matches = store.listProjects().filter((p) => p.linkedRoomProjectId === ctx.projectId);
    if (matches.length === 1) return matches[0]!;
    if (matches.length === 0) {
      if (!required) return undefined;
      throw new CliInputError(`No Tasks project is linked to Cloudroom project ${ctx.projectId}; pass --project`);
    }
    throw new CliInputError(`Multiple Tasks projects are linked to ${ctx.projectId}; pass --project explicitly`);
  };

  const resolveFolderRef = (ref: string): Folder => {
    const trimmed = ref.trim();
    const all = store.listFolders();
    const byId = all.find((f) => f.id === trimmed);
    if (byId) return byId;
    const byName = all.filter((f) => f.name.toLowerCase() === trimmed.toLowerCase());
    if (byName.length === 1) return byName[0]!;
    if (byName.length > 1) throw new CliInputError(`Multiple folders match "${ref}"; pass the folder ID`);
    throw new CliInputError(`Folder not found: ${ref}`);
  };

  const resolveTaskRef = (ref: string): Task => {
    const trimmed = ref.trim();
    const task = ULID_RE.test(trimmed) ? store.getTask(trimmed) : store.getTaskByKey(trimmed);
    if (!task) throw new CliInputError(`Task not found: ${ref}`);
    return task;
  };

  const resolvePresetRef = (ref: string): Preset => {
    const trimmed = ref.trim();
    const all = store.listPresets();
    const hit = all.find((p) => p.id === trimmed || p.name.toLowerCase() === trimmed.toLowerCase());
    if (!hit) throw new CliInputError(`Preset not found: ${ref}`);
    return hit;
  };

  const allowedPresetModes = async (ctx: PluginCliContext): Promise<readonly PresetPermissionMode[]> => {
    if (ctx.threadId === undefined) return PRESET_PERMISSIONS;
    const options = await api.sdk.threads.defaultExecutionOptions({ threadId: ctx.threadId });
    const ceiling = PRESET_PERMISSIONS.findIndex((mode) => mode === options?.permissionMode);
    return PRESET_PERMISSIONS.slice(0, ceiling + 1);
  };

  api.cli.register({
    name: "tasks",
    summary: "Manage Cloudroom Tasks projects, tasks, comments, attachments, and agent delegation",
    rendersHelp: true,
    commands: [
      { name: "status", summary: "Show Tasks plugin status", usage: "room-cli tasks status [--json]" },
      { name: "project", summary: "Manage task projects", usage: "room-cli tasks project create|list|show|update" },
      { name: "folder", summary: "Manage project folders", usage: "room-cli tasks folder create|list|update|delete" },
      { name: "create", summary: "Create a task", usage: "room-cli tasks create --title <title> [--project P]" },
      { name: "list", summary: "List tasks", usage: "room-cli tasks list [--project P] [--status S] [--json]" },
      { name: "show", summary: "Show task detail", usage: "room-cli tasks show <key-or-id> [--json]" },
      { name: "update", summary: "Update a task", usage: "room-cli tasks update <key-or-id> [--status S] [--priority P]" },
      { name: "comment", summary: "Comment on a task", usage: "room-cli tasks comment <key-or-id> --body <text> [--notify]" },
      { name: "label", summary: "Manage project labels", usage: "room-cli tasks label create|list|delete" },
      { name: "attachment", summary: "Manage attachments", usage: "room-cli tasks attachment add|get|list|remove" },
      { name: "preset", summary: "Manage execution presets", usage: "room-cli tasks preset list|show|create|update|delete" },
      { name: "dispatch", summary: "Dispatch task to an agent", usage: "room-cli tasks dispatch <key> --preset <name>" },
      { name: "attach", summary: "Attach thread to task", usage: "room-cli tasks attach <key> [--thread ID]" },
      { name: "detach", summary: "Detach thread from task", usage: "room-cli tasks detach <key> [--thread ID]" },
      { name: "threads", summary: "List task threads", usage: "room-cli tasks threads <key> [--json]" },
      { name: "seed-demo", summary: "Seed demo data", usage: "room-cli tasks seed-demo --yes" },
    ],
    async run(argv, ctx): Promise<PluginCliResult> {
      const [cmd, ...rest] = argv;
      // Any help token prints help and never runs the command. The CLI proxy skips stdin on the same rule.
      const isHelp = (t: string) => t === "-h" || t === "--help";
      if (!cmd || cmd === "help" || isHelp(cmd)) return fmtText(ROOT_HELP);
      if (rest.some(isHelp)) {
        return fmtText(commandHelp(cmd, rest.filter((t) => !t.startsWith("-"))) ?? ROOT_HELP);
      }

      try {
        const parsed = parseCli(rest);
        const asJson = parsed.flags.has("json");
        checkOptions(cmd, parsed);

        if (cmd === "status") {
          const payload = { name: "Tasks", version: TASKS_VERSION };
          return asJson ? fmtJson(payload) : fmtText(`Tasks ${TASKS_VERSION}`);
        }

        if (cmd === "folder") {
          const [sub, ...subPos] = parsed.pos;
          if (sub === "create") {
            const name = reqOpt(parsed, "name");
            const parent = getOpt(parsed, "parent");
            const { folder } = await domain.createFolder({
              name,
              parentFolderId: parent ? resolveFolderRef(parent).id : null,
            });
            return asJson ? fmtJson(folder) : fmtText(`Created folder ${folder.name} (${folder.id})`);
          }
          if (sub === "list") {
            const { folders } = await domain.listFolders(null);
            if (asJson) return fmtJson({ folders });
            if (!folders.length) return fmtText("No folders.");
            return fmtText(fmtTable(["ID", "NAME", "PARENT"], folders.map((f) => [f.id, f.name, f.parentFolderId ?? "-"])));
          }
          if (sub === "update") {
            const target = subPos[0];
            if (!target) throw new CliInputError("folder update requires <id-or-name>");
            let folder = resolveFolderRef(target);
            const name = getOpt(parsed, "name");
            const parent = getOpt(parsed, "parent");
            const noParent = parsed.flags.has("no-parent");
            if (parent && noParent) throw new CliInputError("Cannot combine --parent and --no-parent");
            if (name) folder = (await domain.renameFolder({ folderId: folder.id, name })).folder;
            if (parent || noParent) {
              folder = (
                await domain.moveFolder({ folderId: folder.id, parentFolderId: noParent ? null : resolveFolderRef(parent!).id })
              ).folder;
            }
            return asJson ? fmtJson(folder) : fmtText(`Updated folder ${folder.name} (${folder.id})`);
          }
          if (sub === "delete") {
            const target = subPos[0];
            if (!target) throw new CliInputError("folder delete requires <id-or-name>");
            const folder = resolveFolderRef(target);
            const res = await domain.deleteFolder({ folderId: folder.id });
            return asJson ? fmtJson(res) : fmtText(`Deleted folder ${folder.name}`);
          }
          throw new CliInputError(`Unknown folder subcommand: ${sub ?? "(none)"}`);
        }

        if (cmd === "project") {
          const [sub, ...subPos] = parsed.pos;
          if (sub === "create") {
            const name = reqOpt(parsed, "name");
            const existing = store.listProjects();
            const prefix = (getOpt(parsed, "prefix") ?? pickPrefix(name, new Set(existing.map((p) => p.prefix)))).toUpperCase();
            const folderArg = getOpt(parsed, "folder");
            const { project } = await domain.createProject({
              name,
              prefix,
              color: getOpt(parsed, "color") ?? "blue",
              folderId: folderArg ? resolveFolderRef(folderArg).id : null,
              linkedRoomProjectId:
                getOpt(parsed, "link-room-project") ??
                getOpt(parsed, "link-bb-project") ??
                null,
            });
            return asJson ? fmtJson(project) : fmtText(`Created project ${project.prefix} · ${project.name} (${project.id})`);
          }
          if (sub === "list") {
            const { projects } = await domain.listProjects({});
            if (asJson) return fmtJson({ projects });
            if (!projects.length) return fmtText("No projects.");
            return fmtText(
              fmtTable(
                ["PREFIX", "NAME", "LINKED", "ID"],
                projects.map((p) => [p.prefix, p.name, p.linkedRoomProjectId ?? "-", p.id]),
              ),
            );
          }
          if (sub === "show") {
            const target = subPos[0];
            if (!target) throw new CliInputError("project show requires <prefix-or-id>");
            const project = resolveProjectRef(target);
            const labels = store.listLabels(project.id);
            const taskCount = store.projectTaskCount(project.id);
            return asJson
              ? fmtJson({ project, labels, taskCount })
              : fmtText(
                  [
                    `${project.prefix} · ${project.name}`,
                    `ID: ${project.id}`,
                    `Color: ${project.color}`,
                    `Linked Cloudroom project: ${project.linkedRoomProjectId ?? "None"}`,
                    `Tasks: ${taskCount}`,
                    `Labels: ${labels.map((l) => l.name).join(", ") || "None"}`,
                  ].join("\n"),
                );
          }
          if (sub === "update") {
            const target = subPos[0];
            if (!target) throw new CliInputError("project update requires <prefix-or-id>");
            let project = resolveProjectRef(target);
            const folderArg = getOpt(parsed, "folder");
            const noFolder = parsed.flags.has("no-folder");
            const linkArg =
              getOpt(parsed, "link-room-project") ??
              getOpt(parsed, "link-bb-project");
            const unlink =
              parsed.flags.has("unlink-room-project") ||
              parsed.flags.has("unlink-bb-project");
            if (folderArg && noFolder) throw new CliInputError("Cannot combine --folder and --no-folder");
            if (linkArg && unlink) throw new CliInputError("Cannot combine --link-room-project and --unlink-room-project");
            const renamePrefix = getOpt(parsed, "rename-prefix");
            if (renamePrefix) {
              const res = await domain.renameProjectPrefix({ projectId: project.id, prefix: renamePrefix.toUpperCase() });
              if (!res.ok) throw new CliInputError(res.error.message);
              project = res.project;
            }
            const name = getOpt(parsed, "name");
            const color = getOpt(parsed, "color");
            if (name !== undefined || color !== undefined || folderArg !== undefined || noFolder || linkArg !== undefined || unlink) {
              project = (
                await domain.updateProject({
                  projectId: project.id,
                  ...(name !== undefined ? { name } : {}),
                  ...(color !== undefined ? { color } : {}),
                  ...(noFolder ? { folderId: null } : folderArg ? { folderId: resolveFolderRef(folderArg).id } : {}),
                  ...(unlink ? { linkedRoomProjectId: null } : linkArg ? { linkedRoomProjectId: linkArg } : {}),
                })
              ).project;
            }
            return asJson ? fmtJson(project) : fmtText(`Updated project ${project.prefix} · ${project.name}`);
          }
          throw new CliInputError(`Unknown project subcommand: ${sub ?? "(none)"}`);
        }

        if (cmd === "create") {
          const title = reqOpt(parsed, "title");
          const projectArg = getOpt(parsed, "project");
          const project = projectArg ? resolveProjectRef(projectArg) : resolveDefaultProject(ctx, true)!;
          const descInline = getOpt(parsed, "description");
          const descFile = getOpt(parsed, "description-file");
          if (descInline !== undefined && descFile !== undefined) {
            throw new CliInputError("Cannot combine --description and --description-file");
          }
          const attachPaths = getAllOpts(parsed, "attach");
          const scope = descFile || attachPaths.length ? await resolveFileScope(api, domain, parsed, ctx) : undefined;
          let description = descInline ?? "";
          if (descFile) {
            const f = await readWorkspaceFile(api, scope!, resolve(ctx.cwd ?? process.cwd(), descFile));
            if (f.text === null) throw new CliInputError(`File is not UTF-8 text: ${descFile}`);
            description = f.text;
          }
          const status = (getOpt(parsed, "status") ?? "backlog") as TaskStatus;
          if (!TASK_STATUSES.includes(status)) throw new CliInputError(`Invalid status: ${status}`);
          const priority = (getOpt(parsed, "priority") ?? "none") as TaskPriority;
          if (!TASK_PRIORITIES.includes(priority)) throw new CliInputError(`Invalid priority: ${priority}`);
          const parentArg = getOpt(parsed, "parent");
          const labelNames = getAllOpts(parsed, "label");
          const projectLabels = store.listLabels(project.id);
          const labelIds = labelNames.map((n) => {
            const hit = projectLabels.find((l) => l.name.toLowerCase() === n.trim().toLowerCase() || l.id === n.trim());
            if (!hit) throw new CliInputError(`Label not found in ${project.prefix}: ${n}`);
            return hit.id;
          });

          const task = unwrapTask(
            await domain.createTask({
              projectId: project.id,
              title,
              description,
              status,
              priority,
              dueDate: getOpt(parsed, "due") ?? null,
              parentTaskId: parentArg ? resolveTaskRef(parentArg).id : null,
              labelIds,
            }),
          );

          const savedAttachments = [];
          for (const rawPath of attachPaths) {
            const full = resolve(ctx.cwd ?? process.cwd(), rawPath);
            const { bytes } = await readWorkspaceFile(api, scope!, full);
            const name = rawPath.split(/[\\/]/).at(-1) || "attachment";
            savedAttachments.push(stripBlobPath(await attachments.saveBytes(bytes, { taskId: task.id, fileName: name })));
          }
          return asJson
            ? fmtJson(savedAttachments.length ? { task, attachments: savedAttachments } : { task })
            : fmtText(`Created ${task.key} · ${task.title}`);
        }

        if (cmd === "list") {
          const projectArg = getOpt(parsed, "project");
          const project = projectArg ? resolveProjectRef(projectArg) : undefined;
          const statuses = getAllOpts(parsed, "status") as TaskStatus[];
          const priorities = getAllOpts(parsed, "priority") as TaskPriority[];
          const labelArgs = getAllOpts(parsed, "label");
          let labelIds: string[] | undefined;
          if (labelArgs.length) {
            if (!project) throw new CliInputError("--label requires --project");
            const allLabels = store.listLabels(project.id);
            labelIds = labelArgs.map((n) => {
              const hit = allLabels.find((l) => l.name.toLowerCase() === n.trim().toLowerCase() || l.id === n.trim());
              if (!hit) throw new CliInputError(`Label not found: ${n}`);
              return hit.id;
            });
          }
          const sort = (getOpt(parsed, "sort") ?? "manual") as TaskSort;
          if (!TASK_SORTS.includes(sort)) throw new CliInputError(`Invalid sort: ${sort}`);
          const limitStr = getOpt(parsed, "limit");
          const limit = limitStr ? Number.parseInt(limitStr, 10) : DEFAULT_PAGE_LIMIT;
          if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
            throw new CliInputError(`--limit must be between 1 and ${MAX_PAGE_LIMIT}`);
          }
          const page = await domain.listTasks({
            ...(project ? { projectId: project.id } : {}),
            ...(statuses.length ? { statuses } : {}),
            ...(priorities.length ? { priorities } : {}),
            ...(labelIds?.length ? { labelIds } : {}),
            activeOnly: parsed.flags.has("active"),
            ...(getOpt(parsed, "search") ? { search: getOpt(parsed, "search") } : {}),
            sort,
            limit,
            ...(getOpt(parsed, "cursor") ? { cursor: getOpt(parsed, "cursor") } : {}),
          });
          if (asJson) return fmtJson(page);
          if (!page.tasks.length) return fmtText("No tasks found.");
          return fmtText(
            fmtTable(
              ["KEY", "STATUS", "PRIORITY", "DUE", "TITLE"],
              page.tasks.map((t) => [t.key, t.status, t.priority, t.dueDate ?? "-", t.title]),
            ),
          );
        }

        if (cmd === "show") {
          const ref = parsed.pos[0];
          if (!ref) throw new CliInputError("show requires <key-or-id>");
          const task = resolveTaskRef(ref);
          const project = store.getProject(task.projectId)!;
          const labels = store.listLabelsForTask(task.id);
          const subtasks = store.listSubtasks(task.id);
          const { comments } = await domain.listComments({ taskId: task.id });
          const taskAttachments = store.listAttachmentsForTask(task.id).map(stripBlobPath);
          const threads = store.listTaskThreads(task.id);
          const prData = await domain.listTaskPullRequests({ taskId: task.id });

          if (asJson) {
            return fmtJson({
              task,
              project,
              labels,
              subtasks,
              comments,
              attachments: taskAttachments,
              threads,
              pullRequests: prData.pullRequests,
              unavailableThreadIds: prData.unavailableThreadIds,
            });
          }
          const out = [
            `${task.key} · ${task.title}`,
            `Project: ${project.name} (${project.prefix})`,
            `Status: ${task.status} | Priority: ${task.priority} | Due: ${task.dueDate ?? "None"}`,
            `Labels: ${labels.map((l) => l.name).join(", ") || "None"}`,
            "",
            task.description.trim() || "(No description)",
            "",
            `Sub-tasks (${subtasks.length}):`,
            ...subtasks.map((s) => `  - ${s.key} [${s.status}] ${s.title}`),
            `Attachments (${taskAttachments.length}):`,
            ...taskAttachments.map((a) => `  - ${a.id} ${a.fileName} (${fmtBytes(a.sizeBytes)})`),
            `Threads (${threads.length}):`,
            ...threads.map((t) => `  - ${t.threadId} [${t.liveStatus}] ${t.title}`),
            `Pull Requests (${prData.pullRequests.length}):`,
            ...prData.pullRequests.map((p) => `  - #${p.number} [${p.state}] ${p.title} (${p.url})`),
            `Comments (${comments.length}):`,
            ...comments.map((c) => `  - [${c.createdAt}] ${c.authorName}: ${c.body.replace(/\s+/g, " ").slice(0, 140)}`),
          ];
          return fmtText(out.join("\n"));
        }

        if (cmd === "update") {
          const ref = parsed.pos[0];
          if (!ref) throw new CliInputError("update requires <key-or-id>");
          const task = resolveTaskRef(ref);
          const descInline = getOpt(parsed, "description");
          const descFile = getOpt(parsed, "description-file");
          if (descInline !== undefined && descFile !== undefined) throw new CliInputError("Cannot combine --description and --description-file");
          let description = descInline;
          if (descFile) {
            const scope = await resolveFileScope(api, domain, parsed, ctx);
            const f = await readWorkspaceFile(api, scope, resolve(ctx.cwd ?? process.cwd(), descFile));
            if (f.text === null) throw new CliInputError(`File is not UTF-8 text: ${descFile}`);
            description = f.text;
          }
          const due = getOpt(parsed, "due");
          const noDue = parsed.flags.has("no-due");
          if (due && noDue) throw new CliInputError("Cannot combine --due and --no-due");
          const parent = getOpt(parsed, "parent");
          const noParent = parsed.flags.has("no-parent");
          if (parent && noParent) throw new CliInputError("Cannot combine --parent and --no-parent");

          const addLabels = getAllOpts(parsed, "add-label");
          const remLabels = getAllOpts(parsed, "remove-label");
          let nextLabelIds: string[] | undefined;
          if (addLabels.length || remLabels.length) {
            const allLabels = store.listLabels(task.projectId);
            const findLabel = (n: string) => {
              const hit = allLabels.find((l) => l.name.toLowerCase() === n.trim().toLowerCase() || l.id === n.trim());
              if (!hit) throw new CliInputError(`Label not found: ${n}`);
              return hit.id;
            };
            const set = new Set(task.labelIds);
            addLabels.forEach((n) => set.add(findLabel(n)));
            remLabels.forEach((n) => set.delete(findLabel(n)));
            nextLabelIds = [...set];
          }

          const updated = unwrapTask(
            await domain.updateTask({
              taskId: task.id,
              ...(getOpt(parsed, "title") ? { title: getOpt(parsed, "title") } : {}),
              ...(description !== undefined ? { description } : {}),
              ...(getOpt(parsed, "status") ? { status: getOpt(parsed, "status") as TaskStatus } : {}),
              ...(getOpt(parsed, "priority") ? { priority: getOpt(parsed, "priority") as TaskPriority } : {}),
              ...(noDue ? { dueDate: null } : due ? { dueDate: due } : {}),
              ...(noParent ? { parentTaskId: null } : parent ? { parentTaskId: resolveTaskRef(parent).id } : {}),
              ...(nextLabelIds !== undefined ? { labelIds: nextLabelIds } : {}),
              authorName: ctx.threadId ? "Agent" : "You",
            }),
          );
          return asJson ? fmtJson({ task: updated }) : fmtText(`Updated ${updated.key} · ${updated.status}`);
        }

        if (cmd === "comment") {
          const ref = parsed.pos[0];
          if (!ref) throw new CliInputError("comment requires <key-or-id>");
          const task = resolveTaskRef(ref);
          const bodyInline = getOpt(parsed, "body");
          const bodyFile = getOpt(parsed, "body-file");
          if (bodyInline !== undefined && bodyFile !== undefined) throw new CliInputError("Cannot combine --body and --body-file");
          let body = bodyInline;
          if (bodyFile) {
            const scope = await resolveFileScope(api, domain, parsed, ctx);
            const f = await readWorkspaceFile(api, scope, resolve(ctx.cwd ?? process.cwd(), bodyFile));
            if (f.text === null) throw new CliInputError(`File is not UTF-8 text: ${bodyFile}`);
            body = f.text;
          }
          if (!body?.trim()) throw new CliInputError("Provide --body or --body-file");
          const comment = await postComment(api, store, {
            taskId: task.id,
            kind: ctx.threadId ? "agent" : "user",
            authorName: getOpt(parsed, "author") ?? (ctx.threadId ? "Agent" : "You"),
            threadId: ctx.threadId ?? null,
            body,
            notify: parsed.flags.has("notify"),
          });
          return asJson ? fmtJson({ comment }) : fmtText(`Added comment ${comment.id} on ${task.key}`);
        }

        if (cmd === "label") {
          const [sub, ...subPos] = parsed.pos;
          const projArg = getOpt(parsed, "project");
          const project = projArg ? resolveProjectRef(projArg) : resolveDefaultProject(ctx, true)!;
          if (sub === "create") {
            const { label } = await domain.createLabel({
              projectId: project.id,
              name: reqOpt(parsed, "name"),
              color: getOpt(parsed, "color") ?? "gray",
            });
            return asJson ? fmtJson(label) : fmtText(`Created label ${label.name} (${label.id})`);
          }
          if (sub === "list") {
            const { labels } = await domain.listLabels({ projectId: project.id });
            if (asJson) return fmtJson({ labels });
            if (!labels.length) return fmtText("No labels.");
            return fmtText(fmtTable(["NAME", "COLOR", "ID"], labels.map((l) => [l.name, l.color, l.id])));
          }
          if (sub === "delete") {
            const ref = subPos[0];
            if (!ref) throw new CliInputError("label delete requires <name-or-id>");
            const hit = store
              .listLabels(project.id)
              .find((l) => l.id === ref || l.name.toLowerCase() === ref.toLowerCase());
            if (!hit) throw new CliInputError(`Label not found: ${ref}`);
            const res = await domain.deleteLabel({ labelId: hit.id });
            return asJson ? fmtJson(res) : fmtText(`Deleted label ${hit.name}`);
          }
          throw new CliInputError(`Unknown label subcommand: ${sub ?? "(none)"}`);
        }

        if (cmd === "attachment") {
          const [sub, ...subPos] = parsed.pos;
          if (sub === "add") {
            const ownerRef = subPos[0];
            if (!ownerRef) throw new CliInputError("attachment add requires <key-or-comment-id>");
            const filePath = reqOpt(parsed, "file");
            const scope = await resolveFileScope(api, domain, parsed, ctx);
            const { bytes } = await readWorkspaceFile(api, scope, resolve(ctx.cwd ?? process.cwd(), filePath));
            const fileName = getOpt(parsed, "name") ?? (filePath.split(/[\\/]/).at(-1) || "attachment");
            const owner =
              ULID_RE.test(ownerRef) && store.getComment(ownerRef)
                ? { commentId: ownerRef }
                : { taskId: resolveTaskRef(ownerRef).id };
            const saved = stripBlobPath(await attachments.saveBytes(bytes, { ...owner, fileName }));
            return asJson
              ? fmtJson({ attachment: saved, url: attachmentUrl(saved.id) })
              : fmtText(`Attached ${saved.fileName} (${saved.id})`);
          }
          if (sub === "get") {
            const attId = subPos[0];
            if (!attId) throw new CliInputError("attachment get requires <attachment-id>");
            const outPath = reqOpt(parsed, "out");
            const scope = await resolveFileScope(api, domain, parsed, ctx);
            const { attachment, content } = await attachments.readBytes(attId);
            const dest = resolve(ctx.cwd ?? process.cwd(), outPath);
            await api.sdk.files.write({
              ...scope,
              path: dest,
              content: content.toString("base64"),
              contentEncoding: "base64",
              createParents: true,
            });
            return asJson ? fmtJson({ attachment: stripBlobPath(attachment), out: dest }) : fmtText(`Wrote ${attachment.fileName} to ${dest}`);
          }
          if (sub === "list") {
            const ref = subPos[0];
            if (!ref) throw new CliInputError("attachment list requires <key>");
            const task = resolveTaskRef(ref);
            const list = store.listAllAttachmentsForTaskTree([task.id]).map(stripBlobPath);
            if (asJson) return fmtJson({ attachments: list });
            if (!list.length) return fmtText("No attachments.");
            return fmtText(fmtTable(["ID", "FILE", "MIME", "SIZE"], list.map((a) => [a.id, a.fileName, a.mime, fmtBytes(a.sizeBytes)])));
          }
          if (sub === "remove") {
            const attId = subPos[0];
            if (!attId) throw new CliInputError("attachment remove requires <attachment-id>");
            const res = await domain.deleteAttachment({
              attachmentId: attId,
              removeDescriptionReferences: parsed.flags.has("remove-references"),
            });
            if (!res.ok) throw new CliInputError(res.error.message);
            return asJson ? fmtJson(res) : fmtText(res.deleted ? `Removed attachment ${attId}` : `Attachment not found: ${attId}`);
          }
          throw new CliInputError(`Unknown attachment subcommand: ${sub ?? "(none)"}`);
        }

        if (cmd === "preset") {
          const [sub, ...subPos] = parsed.pos;
          if (sub === "list") {
            const { presets } = await domain.listPresets(null);
            if (asJson) return fmtJson({ presets });
            if (!presets.length) return fmtText("No presets.");
            return fmtText(
              fmtTable(
                ["NAME", "PROVIDER", "MODEL", "PERMISSION", "ENV", "ID"],
                presets.map((p) => [p.name, p.providerId, p.modelId, p.permissionMode, p.environmentKind, p.id]),
              ),
            );
          }
          if (sub === "show") {
            const ref = subPos[0];
            if (!ref) throw new CliInputError("preset show requires <name-or-id>");
            const preset = resolvePresetRef(ref);
            return asJson ? fmtJson({ preset }) : fmtText(`${preset.name} (${preset.providerId}/${preset.modelId})`);
          }
          if (sub === "create") {
            const envRaw = getOpt(parsed, "environment") ?? "project-default";
            const envKind: PresetEnvironmentKind = envRaw === "worktree" || envRaw === "new-worktree" ? "new-worktree" : "project-default";
            const reasoning = reqOpt(parsed, "reasoning") as PresetReasoningLevel;
            if (!PRESET_REASONING.includes(reasoning)) throw new CliInputError(`Invalid reasoning level: ${reasoning}`);
            const permission = reqOpt(parsed, "permission") as PresetPermissionMode;
            if (!PRESET_PERMISSIONS.includes(permission)) throw new CliInputError(`Invalid permission mode: ${permission}`);
            const tierRaw = getOpt(parsed, "service-tier");
            const serviceTier: PresetServiceTier | null =
              !tierRaw || tierRaw === "none" ? null : (tierRaw as PresetServiceTier);
            if (serviceTier && !PRESET_SERVICE_TIERS.includes(serviceTier)) throw new CliInputError(`Invalid service tier: ${tierRaw}`);
            const machineArg = getOpt(parsed, "machine");
            const machineId = machineArg ? await resolveMachineId(domain, machineArg) : null;
            requirePresetMode(await allowedPresetModes(ctx), permission);
            const { preset } = await domain.createPreset({
              name: reqOpt(parsed, "name"),
              providerId: reqOpt(parsed, "provider"),
              modelId: reqOpt(parsed, "model"),
              reasoningLevel: reasoning,
              serviceTier,
              permissionMode: permission,
              environmentKind: envKind,
              baseBranch: getOpt(parsed, "base-branch") ?? null,
              machineId,
              instructions: getOpt(parsed, "instructions") ?? "",
            });
            return asJson ? fmtJson({ preset }) : fmtText(`Created preset ${preset.name} (${preset.id})`);
          }
          if (sub === "update") {
            const ref = subPos[0];
            if (!ref) throw new CliInputError("preset update requires <name-or-id>");
            const envRaw = getOpt(parsed, "environment");
            const envKind: PresetEnvironmentKind | undefined =
              envRaw === undefined ? undefined : envRaw === "worktree" || envRaw === "new-worktree" ? "new-worktree" : "project-default";
            const tierRaw = getOpt(parsed, "service-tier");
            const machineArg = getOpt(parsed, "machine");
            const machineId = machineArg ? await resolveMachineId(domain, machineArg) : undefined;
            const allowed = await allowedPresetModes(ctx);
            const existing = resolvePresetRef(ref);
            const permission = getOpt(parsed, "permission") as PresetPermissionMode | undefined;
            requirePresetMode(allowed, existing.permissionMode);
            if (permission) requirePresetMode(allowed, permission);
            const { preset } = await domain.updatePreset({
              presetId: existing.id,
              ...(getOpt(parsed, "name") ? { name: getOpt(parsed, "name") } : {}),
              ...(getOpt(parsed, "provider") ? { providerId: getOpt(parsed, "provider") } : {}),
              ...(getOpt(parsed, "model") ? { modelId: getOpt(parsed, "model") } : {}),
              ...(getOpt(parsed, "reasoning") ? { reasoningLevel: getOpt(parsed, "reasoning") as PresetReasoningLevel } : {}),
              ...(tierRaw !== undefined ? { serviceTier: tierRaw === "none" ? null : (tierRaw as PresetServiceTier) } : {}),
              ...(permission ? { permissionMode: permission } : {}),
              ...(envKind ? { environmentKind: envKind } : {}),
              ...(getOpt(parsed, "base-branch") !== undefined ? { baseBranch: getOpt(parsed, "base-branch") ?? null } : {}),
              ...(machineId ? { machineId } : {}),
              ...(getOpt(parsed, "instructions") !== undefined ? { instructions: getOpt(parsed, "instructions") } : {}),
            });
            return asJson ? fmtJson({ preset }) : fmtText(`Updated preset ${preset.name}`);
          }
          if (sub === "delete") {
            const ref = subPos[0];
            if (!ref) throw new CliInputError("preset delete requires <name-or-id>");
            const existing = resolvePresetRef(ref);
            const res = await domain.deletePreset({ presetId: existing.id });
            return asJson ? fmtJson(res) : fmtText(`Deleted preset ${existing.name}`);
          }
          throw new CliInputError(`Unknown preset subcommand: ${sub ?? "(none)"}`);
        }

        if (cmd === "dispatch") {
          const ref = parsed.pos[0];
          if (!ref) throw new CliInputError("dispatch requires <key>");
          const task = resolveTaskRef(ref);
          const allowed = await allowedPresetModes(ctx);
          const preset = resolvePresetRef(reqOpt(parsed, "preset"));
          requirePresetMode(allowed, preset.permissionMode);
          const res = await delegation.delegate({
            taskId: task.id,
            presetId: preset.id,
            extraInstructions: getOpt(parsed, "instructions"),
          });
          return asJson ? fmtJson(res) : fmtText(`Dispatched ${task.key} to ${preset.name} (${res.threadId})`);
        }

        if (cmd === "attach" || cmd === "detach") {
          const ref = parsed.pos[0];
          if (!ref) throw new CliInputError(`${cmd} requires <key>`);
          const task = resolveTaskRef(ref);
          const threadId = getOpt(parsed, "thread") ?? ctx.threadId;
          if (!threadId) throw new CliInputError(`Pass --thread <thread-id> or run inside a thread`);
          const res =
            cmd === "attach"
              ? await delegation.taskThreadsAttach({ taskId: task.id, threadId })
              : await delegation.taskThreadsDetach({ taskId: task.id, threadId });
          return asJson ? fmtJson(res) : fmtText(`${cmd === "attach" ? "Attached" : "Detached"} ${res.threadId} on ${task.key}`);
        }

        if (cmd === "threads") {
          const ref = parsed.pos[0];
          if (!ref) throw new CliInputError("threads requires <key>");
          const task = resolveTaskRef(ref);
          const { taskThreads } = await domain.listTaskThreads({ taskId: task.id });
          if (asJson) return fmtJson({ threads: taskThreads });
          if (!taskThreads.length) return fmtText("No attached threads.");
          return fmtText(
            fmtTable(
              ["THREAD", "STATUS", "PRESET", "TITLE"],
              taskThreads.map((t) => [t.threadId, t.liveStatus, t.presetName, t.title]),
            ),
          );
        }

        if (cmd === "seed-demo") {
          if (!parsed.flags.has("yes")) throw new CliInputError("Pass --yes to seed demo data");
          const existing = store.listProjects();
          const prefix = pickPrefix("DEMO", new Set(existing.map((p) => p.prefix)));
          const { project } = await domain.createProject({ name: "Demo Workspace", prefix, color: "blue", folderId: null, linkedRoomProjectId: null });
          const { label: bug } = await domain.createLabel({ projectId: project.id, name: "bug", color: "red" });
          const { label: feat } = await domain.createLabel({ projectId: project.id, name: "feature", color: "blue" });
          const t1 = unwrapTask(
            await domain.createTask({
              projectId: project.id,
              title: "Ship clean-room Tasks plugin",
              description: "Verify board drag-and-drop, attachments, and agent delegation.",
              status: "in_progress",
              priority: "high",
              dueDate: null,
              parentTaskId: null,
              labelIds: [feat.id],
            }),
          );
          const t2 = unwrapTask(
            await domain.createTask({
              projectId: project.id,
              title: "Fix broken edge case in filter bar",
              description: "",
              status: "todo",
              priority: "medium",
              dueDate: null,
              parentTaskId: null,
              labelIds: [bug.id],
            }),
          );
          return asJson ? fmtJson({ project, tasks: [t1, t2] }) : fmtText(`Seeded ${project.prefix} with ${t1.key} and ${t2.key}`);
        }

        throw new CliInputError(`Unknown command: ${cmd}`);
      } catch (err) {
        return { exitCode: 1, stderr: `${errText(err)}\n` };
      }
    },
  });
}
