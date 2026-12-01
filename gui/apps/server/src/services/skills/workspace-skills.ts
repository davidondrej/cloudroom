import { joinHostPathSegments } from "../lib/host-path.js";
import { Buffer } from "node:buffer";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import type { LoggedWorkSessionDeps } from "../../types.js";
import { callHostRetryableOnlineRpc } from "../hosts/online-rpc.js";
import {
  DEFAULT_PATH_LIST_EXCLUDE_NAMES,
  SKILL_PATH_LIST_INCLUDE_HIDDEN,
} from "../../routes/path-list-policy.js";
import { requireDaemonFileContentResult } from "../hosts/daemon-file-response.js";
import { SandboxAsleep } from "../cloudroom/sandboxes.js";
import { CloudThreadUnstarted } from "../cloudroom/git.js";
import type {
  ProviderNativeRoot,
  ProviderNativeRoots,
} from "@cloudroom/domain";
import type { HostProviderCommand } from "@cloudroom/host-daemon-contract";
import {
  parseFrontmatter,
  resolveProjectSkillSourceFromContent,
  type ProjectInjectedSkillSource,
} from "./injected-skills.js";

const SKILL_FILE_NAME = "SKILL.md";
const MAX_PROJECT_SKILLS = 1_000;
const MAX_PROJECT_SKILL_FILE_BYTES = 10 * 1024 * 1024;
const PROJECT_SKILL_READ_CONCURRENCY = 16;
const SANDBOX_SKILLS_TTL_MS = 60_000;
const SANDBOX_SKILLS_TIMEOUT_MS = 5_000;
const SANDBOX_SKILLS_MAX = 300;
const SANDBOX_SKILLS_DEPTH = 4;
const sandboxSkillLists = new Map<
  string,
  {
    at: number;
    commands: HostProviderCommand[];
    read?: Promise<HostProviderCommand[]>;
  }
>();
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The read's list, or `last` if it fails or takes over 5 s, connecting included. */
async function withinDeadline(
  read: Promise<HostProviderCommand[]>,
  last: HostProviderCommand[],
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<HostProviderCommand[]>((resolve) => {
        timer = setTimeout(() => resolve(last), SANDBOX_SKILLS_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return last;
  } finally {
    clearTimeout(timer);
  }
}

/** One root's skills as lines of index, prefixed name and SKILL.md path, by the host scanner's rules
 *  (command-discovery.ts): only user roots follow links; a recursive walk stops at SKILL.md, a skill's own folders
 *  being its resources, and names a skill by its folder; a plain root skips folders with the plugin marker. */
function sandboxRootScript(
  root: ProviderNativeRoot & { origin: "project" | "user" },
  index: number,
) {
  const user = root.origin === "user";
  const find = `find ${user ? "-L " : ""}"$r/"`;
  const emit = `printf '${index}\\t${root.namePrefix}%s\\t%s\\n' "\${d##*/}" "$d/${SKILL_FILE_NAME}"`;
  const marker = root.skipIfManifest && quote(root.skipIfManifest);
  const body = root.recursive
    ? `${find} -maxdepth ${SANDBOX_SKILLS_DEPTH} -name ${SKILL_FILE_NAME} -type f 2>/dev/null | while IFS= read -r f; do d=\${f%/*}; p=\${d%/*}; while [ \${#p} -ge \${#r} ] && [ ! -f "$p/${SKILL_FILE_NAME}" ]; do p=\${p%/*}; done; [ \${#p} -lt \${#r} ] && ${emit}; done`
    : `${find} -mindepth 1 -maxdepth 1 -type d 2>/dev/null | while IFS= read -r d; do [ -f "$d/${SKILL_FILE_NAME}" ]${user ? "" : ` && [ ! -L "$d/${SKILL_FILE_NAME}" ]`}${marker ? ` && { [ -L "$d/"${marker} ] || [ ! -f "$d/"${marker} ]; }` : ""} && ${emit}; done`;
  return `r=${user ? '"$HOME"/' : "./"}${quote(root.path)}; ${body}`;
}

/** A Cloud thread's skills, read in its sandbox, which the Mac never scans (#2629): the provider's project roots in
 *  the checkout and its user roots in the agent's home. One read a minute at most per thread and provider, failed or
 *  not, except a sleeping sandbox or a thread whose session hasn't started, which the next "/" asks again (the awake check is the app's shared, cached one).
 *  The list never waits more than 5 s for it, connecting included: a slow or unreachable sandbox answers with its last
 *  list, or none. */
export async function listSandboxSkills(args: {
  threadId: string;
  roots: ProviderNativeRoots;
  run: (script: string) => Promise<Buffer>;
}): Promise<HostProviderCommand[]> {
  const roots = [
    ...args.roots.project.map((root) => ({
      ...root,
      origin: "project" as const,
    })),
    ...args.roots.user.map((root) => ({ ...root, origin: "user" as const })),
  ];
  if (!roots.length) return [];
  const key = JSON.stringify([args.threadId, roots]);
  const cached = sandboxSkillLists.get(key);
  // A "/" during a read, such as a cancelled query's refetch, waits for that read too.
  if (cached?.read) return withinDeadline(cached.read, cached.commands);
  if (cached && Date.now() - cached.at < SANDBOX_SKILLS_TTL_MS) {
    return cached.commands;
  }
  const last = cached?.commands ?? [];
  const at = Date.now();
  // The first 300 names, each from the first root that has it (home folders are often synced copies), one record
  // each: \x1e, root index, \x1f, name, \x1f, the file's start (its frontmatter).
  const script = [
    "{",
    ...roots.map(sandboxRootScript),
    `} | awk -F'\\t' '!seen[$2]++' | head -n ${SANDBOX_SKILLS_MAX} | while IFS=$'\\t' read -r i n f; do printf '\\036%s\\037%s\\037' "$i" "$n"; head -c 8192 -- "$f"; done`,
    "true",
  ].join("\n");
  const read = (async () => {
    const output = await args.run(script);
    return output
      .toString("utf8")
      .split("\x1e")
      .slice(1)
      .flatMap((record): HostProviderCommand[] => {
        const [index, name, content = ""] = record.split("\x1f");
        const root = roots[Number(index)];
        if (!root || !name) return [];
        let description: unknown;
        try {
          description = parseFrontmatter(content).description;
        } catch {
          description = null;
        }
        return [
          {
            name,
            source: "skill",
            origin: root.origin,
            description:
              typeof description === "string" && description.trim()
                ? description.trim()
                : null,
            argumentHint: null,
          },
        ];
      });
  })();
  sandboxSkillLists.set(key, { at, commands: last, read });
  // A late answer still serves the next "/". A sleeping or unstarted one fails at once, so it holds nothing back later.
  read.then(
    (commands) => sandboxSkillLists.set(key, { at: Date.now(), commands }),
    (error: unknown) =>
      sandboxSkillLists.set(key, {
        at:
          error instanceof SandboxAsleep ||
          error instanceof CloudThreadUnstarted
            ? 0
            : at,
        commands: last,
      }),
  );
  return withinDeadline(read, last);
}

interface ResolveWorkspaceProjectSkillsArgs {
  hostId: string;
  workspacePath: string;
}

async function readProjectSkill(
  deps: LoggedWorkSessionDeps,
  args: {
    directoryName: string;
    skillsRootPath: string;
    workspacePath: string;
    hostId: string;
  },
): Promise<ProjectInjectedSkillSource | null> {
  const candidatePath = joinHostPathSegments(
    args.skillsRootPath,
    args.directoryName,
  );
  const skillFilePath = joinHostPathSegments(candidatePath, SKILL_FILE_NAME);
  let result;
  try {
    result = await callHostRetryableOnlineRpc(deps, {
      hostId: args.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: {
        type: "host.read_file",
        path: skillFilePath,
        rootPath: args.workspacePath,
      },
    });
  } catch (error) {
    if (error instanceof ApiError && error.body.code === "ENOENT") {
      return null;
    }
    // The host refuses a symlinked workspace root: skip the file, not the message (#1764).
    // Anything else, like a dropped host, still fails so dispatch can retry.
    if (!(error instanceof ApiError && error.body.code === "invalid_path")) {
      throw error;
    }
    deps.logger.warn(
      {
        candidatePath,
        reason: error instanceof Error ? error.message : String(error),
        sourceType: "project",
      },
      "Skipping invalid injected skill",
    );
    return null;
  }

  const contentResult = requireDaemonFileContentResult(result);
  if (contentResult.sizeBytes > MAX_PROJECT_SKILL_FILE_BYTES) {
    deps.logger.warn(
      {
        candidatePath,
        reason: `SKILL.md exceeds ${MAX_PROJECT_SKILL_FILE_BYTES} bytes`,
        sourceType: "project",
      },
      "Skipping invalid injected skill",
    );
    return null;
  }
  const content =
    contentResult.contentEncoding === "utf8"
      ? contentResult.content
      : Buffer.from(contentResult.content, "base64").toString("utf8");
  return resolveProjectSkillSourceFromContent(deps.logger, {
    candidatePath,
    content,
    directoryName: args.directoryName,
  });
}

const WORKSPACE_SKILL_ROOT_DIRS = [".cloudroom", ".bb"] as const;

export async function resolveWorkspaceProjectSkills(
  deps: LoggedWorkSessionDeps,
  args: ResolveWorkspaceProjectSkillsArgs,
): Promise<ProjectInjectedSkillSource[]> {
  const seenDirectoryNames = new Set<string>();
  const sources: ProjectInjectedSkillSource[] = [];

  for (const rootDirName of WORKSPACE_SKILL_ROOT_DIRS) {
    const skillsRootPath = joinHostPathSegments(
      args.workspacePath,
      rootDirName,
      "skills",
    );
    const result = await callHostRetryableOnlineRpc(deps, {
      hostId: args.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: {
        type: "host.list_files",
        path: skillsRootPath,
        query: SKILL_FILE_NAME,
        limit: MAX_PROJECT_SKILLS,
        includeHidden: SKILL_PATH_LIST_INCLUDE_HIDDEN,
        respectGitIgnore: false,
        excludeNames: [...DEFAULT_PATH_LIST_EXCLUDE_NAMES],
      },
    });
    if (result.truncated) {
      deps.logger.warn(
        { skillsRootPath, limit: MAX_PROJECT_SKILLS },
        "Project skill enumeration reached the skill count limit",
      );
    }

    const directoryNames = result.files
      .map((file) => file.path.split("/"))
      .filter(
        (segments) => segments.length === 2 && segments[1] === SKILL_FILE_NAME,
      )
      .map((segments) => segments[0])
      .filter(
        (name): name is string =>
          name !== undefined && !seenDirectoryNames.has(name),
      )
      .sort((left, right) => left.localeCompare(right));
    for (const name of directoryNames) {
      seenDirectoryNames.add(name);
    }
    for (
      let offset = 0;
      offset < directoryNames.length;
      offset += PROJECT_SKILL_READ_CONCURRENCY
    ) {
      const batch = directoryNames.slice(
        offset,
        offset + PROJECT_SKILL_READ_CONCURRENCY,
      );
      const batchSources = await Promise.all(
        batch.map((directoryName) =>
          readProjectSkill(deps, {
            directoryName,
            hostId: args.hostId,
            skillsRootPath,
            workspacePath: args.workspacePath,
          }),
        ),
      );
      for (const source of batchSources) {
        if (source) sources.push(source);
      }
    }
  }
  return sources;
}
