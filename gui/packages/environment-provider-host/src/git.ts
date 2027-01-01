import {
  experimental_sanitizeInheritedChildProcessEnv as sanitizeInheritedChildProcessEnv,
  experimental_spawnPortableOutputProcess as spawnPortableOutputProcess,
} from "@cloudroom/plugin-sdk/host";
import { execFile } from "node:child_process";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createGitBranchQueries } from "./git-branches.js";

const execFileAsync = promisify(execFile);

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export class WorkspaceError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
    this.name = "WorkspaceError";
  }
}

export interface GitProcessOptions {
  shellPath?: string;
}

interface GitTimeoutOptions extends GitProcessOptions {
  timeoutMs?: number;
}

export interface RunGitOptions extends GitProcessOptions {
  cwd: string;
  timeoutMs?: number;
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Runs the checkout's hooks, as the user's own `git worktree add` or `git switch` would. */
  hooks?: boolean;
  /**
   * Runs the programs the checkout's own Git config names (filters, helpers), as the user's own Git would; `hooks`
   * does too. Only for Git the user starts, such as the project-checkout branch switch, never automatic calls (#3721).
   */
  trustCheckoutConfig?: boolean;
  /** `-c` arguments kept out of error messages, since credential helpers can hold a token. */
  configArgs?: string[];
  /** For `-z` output: keeps only the records it accepts, as they arrive, so a long list fits the output limit. */
  keepRecords?: (record: string) => boolean;
}

/**
 * Settings a checkout's own Git config can't override, so agents and cloned folders can't make Cloudroom's Git calls
 * run their programs on this computer (#2189): no file watcher (`core.fsmonitor`), no `ext::` transport, and no
 * hooks unless the caller asks. Config hooks (Git 2.54+) ignore `core.hooksPath`, and these settings can't reach them
 * all: Git 2.54 reads `hook.<event>.enabled` only for a hook named after the event, and from Git 2.55 a hook named
 * after the event makes it turn off only that hook. So `repoConfigSafety()` turns each config hook off by name; a call
 * that skips it and can fire a hook (any index or ref write, fetch or commit) needs `withConfigHooksOff()`.
 */
export function gitSafetyArgs(hooks = false): string[] {
  return [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "protocol.ext.allow=never",
    // A checkout's `log.showSignature` would run its `gpg.program` on every `git log`.
    "-c",
    "log.showSignature=false",
    // Child Git processes would read the submodule's own config outside repoConfigSafety.
    "-c",
    "fetch.recurseSubmodules=false",
    "-c",
    "diff.submodule=short",
    "-c",
    "status.submoduleSummary=false",
    ...(hooks
      ? []
      : [
          "-c",
          // Git LFS on Windows reads `/dev/null` as a folder in the checkout and writes its hooks there (#4283).
          `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
          // A checkout, reset or restore would start a Git in each submodule, under the submodule's own config.
          "-c",
          "submodule.recurse=false",
          ...[
            "post-checkout",
            "post-commit",
            "post-index-change",
            "pre-auto-gc",
            "prepare-commit-msg",
            "reference-transaction",
          ].flatMap((event) => ["-c", `hook.${event}.enabled=false`]),
        ]),
  ];
}

/**
 * For automatic reads only: a partial clone's missing objects are never fetched, so no transport program the checkout
 * picks (`core.sshCommand`, `core.gitProxy`) can start (#2189). `GIT_ALLOW_PROTOCOL` covers Git before 2.44.
 * Fetches, clones and checkouts the user asked for keep lazy fetches.
 */
export const GIT_NO_FETCH_ENV = {
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
};

/**
 * Keys whose value Git or Git LFS runs as a program. The checkout picks their names (`filter.<any>.clean`), so
 * `gitSafetyArgs()` can't list them (#3721). Pagers, merge and diff tools, browsers and `submodule.<name>.update`
 * run only from commands Cloudroom never runs. A subsection can be empty (`filter..clean`), and Git LFS reads its keys
 * in any case (`lfs.customTransfer.x.path`). `core.unsetEnvVars` would make Git for Windows drop these settings.
 */
const PROGRAM_KEY =
  /^(?:alias\..+|filter\..*\.(?:clean|smudge|process)|diff\.(?:external|.*\.(?:textconv|command))|merge\..*\.driver|remote\..*\.(?:uploadpack|receivepack|vcs)|credential\.(?:.*\.)?helper|core\.(?:sshcommand|askpass|editor|alternaterefscommand|gitproxy|unsetenvvars)|sequence\.editor|gpg\.(?:.*\.)?program|gpg\.ssh\.defaultkeycommand|gc\.recentobjectshook|lfs\.(?:extension\..*\.(?:clean|smudge)|customtransfer\..*\.path))$/isu;
/**
 * A program key that a tool reading `git config --list` line by line, each line up to its first "=", finds in this
 * entry and Git doesn't: before an "=" in the key, or on a later line of the value. Git LFS, which the user's own
 * filter runs, reads its config so. The same check as Core's `hidden_program` in core/src/git.rs: keep both alike.
 */
function hiddenProgram(key: string, value: string): string | undefined {
  return [key, ...value.split(/[\n\r]/u).slice(1)]
    .filter((line) => line.includes("="))
    .map((line) => line.slice(0, line.indexOf("=")).trim())
    .find((name) => PROGRAM_KEY.test(name));
}
/** A config hook's key (Git 2.54+): `hook.<name>.command` runs on each `hook.<name>.event`. The name is the subsection. */
const HOOK_KEY = /^hook\.(.*)\.[^.]+$/su;
/** Any key of a remote, which defines it: the remote's name is the subsection. `remotes.<group>` lists names instead. */
const REMOTE_KEY = /^remote\.(.*)\.[^.]+$/su;
/** Git uses the first of these (or runs them all), so no later setting overrides the checkout's: turn off what would run them. */
const FIRST_WINS_KEYS: [RegExp, string[]][] = [
  // Over SSH an upload or receive pack runs on the server; on this computer only for a remote that is a local path.
  [/^remote\..*\.(?:uploadpack|receivepack)$/su, ["protocol.file.allow=never"]],
  [/^gc\.recentobjectshook$/u, ["gc.auto=0", "maintenance.auto=false"]],
];
/** Whether Git may read this URL, or one that starts with it, from this computer: no `host:` or `scheme:` in front. */
const mayBeLocal = (url: string) => !/^(?!file:)[^/\\:]{2,}:/iu.test(url);
/** What Git runs when these are unset; an empty value would run nothing and fail. */
const UNSET_PROGRAMS = new Map([
  ["core.sshcommand", "ssh"],
  ["gpg.program", "gpg"],
  ["gpg.openpgp.program", "gpg"],
  ["gpg.x509.program", "gpgsm"],
  ["gpg.ssh.program", "ssh-keygen"],
  // Git for Windows' default.
  ["core.unsetenvvars", "PERL5LIB"],
]);
// A path the shell passes on as is.
const SSH_PATH = String.raw`(?!-)(?:[\w./~:+@%,-]+|"[^"$\u0060\\]+")`;
/** `ssh` with only key files and a port: no option that runs a program or reads another config file. */
const SAFE_SSH_COMMAND = new RegExp(
  String.raw`^ssh(?: +(?:-i ${SSH_PATH}|-o IdentityFile=${SSH_PATH}|-o IdentitiesOnly=(?:yes|no)|-p \d{1,5}|-F /dev/null))*$`,
  "u",
);
const REPO_CONFIG_CACHE_LIMIT = 256;
interface RepoConfigSafety {
  /** `GIT_CONFIG_PARAMETERS` entries: off the command line, which error messages and logs show. */
  settings: string;
  /**
   * Only the entries that keep config hooks off, for `withConfigHooksOff()`: each hook by name, and the user's own
   * `core.unsetEnvVars` over the checkout's, which could make Git for Windows drop these settings for the Git it starts.
   */
  hookSettings: string;
  /** Gives each local-path remote with an upload pack of the checkout's a transport Git doesn't have. */
  packSettings: string;
  proxyOff: boolean;
  askPassOff: boolean;
  filtersOff: boolean;
  /** Filters whose `clean` or `process` is off, by name, so `git add` stores their files as they are. */
  offFilters: string[];
  /** Filters made not `required` whose `clean` or `process` still runs: if that fails, `git add` stores the file as it is. */
  requiredOff: string[];
}
const NO_SAFETY: RepoConfigSafety = {
  settings: "",
  hookSettings: "",
  packSettings: "",
  proxyOff: false,
  askPassOff: false,
  filtersOff: false,
  offFilters: [],
  requiredOff: [],
};
const repoConfigSafetyByCwd = new Map<
  string,
  { files: string[]; envKey: string; stamp: string; safety: RepoConfigSafety }
>();

/**
 * A checkout value that runs only what the user installed: what `git lfs install --local` writes, plain `ssh` with a
 * key file, or a credential helper or remote helper by name (`store`, `hg`), which runs `git credential-<name>` or
 * `git remote-<name>`; the checkout's own aliases are off.
 */
function runsOnlyInstalledProgram(key: string, value: string): boolean {
  if (key.startsWith("filter.lfs.")) {
    return /^git-lfs (?:clean -- %f|smudge(?: --skip)? -- %f|filter-process(?: --skip)?)$/u.test(
      value,
    );
  }
  if (key === "core.sshcommand") return SAFE_SSH_COMMAND.test(value);
  return (
    /^(?:credential\.|remote\..*\.vcs$)/su.test(key) &&
    /^(?:[A-Za-z0-9][\w-]*)?$/u.test(value)
  );
}

/** The caller's environment with the settings added after its own, so a caller's `-c` still wins. */
function withSafety(
  env: NodeJS.ProcessEnv,
  safety: RepoConfigSafety,
): { env: NodeJS.ProcessEnv; filtersOff: boolean; offFilters: string[]; requiredOff: string[] } {
  // `file` in `GIT_ALLOW_PROTOCOL`, as when fetching a Cloud bundle, beats `protocol.file.allow=never`.
  const allowsFile = env.GIT_ALLOW_PROTOCOL?.split(":").includes("file") === true;
  const settings = [safety.settings, allowsFile ? safety.packSettings : ""].filter(Boolean);
  return {
    env: {
      ...env,
      // Git then connects directly, as with no proxy. A caller's own value still wins.
      ...(safety.proxyOff && env.GIT_PROXY_COMMAND === undefined
        ? { GIT_PROXY_COMMAND: "" }
        : {}),
      // An empty `core.askPass` skips SSH_ASKPASS, which Git uses when it is unset.
      ...(safety.askPassOff &&
      env.SSH_ASKPASS !== undefined &&
      env.GIT_ASKPASS === undefined
        ? { GIT_ASKPASS: env.SSH_ASKPASS }
        : {}),
      ...(settings.length === 0
        ? {}
        : {
            GIT_CONFIG_PARAMETERS: [env.GIT_CONFIG_PARAMETERS, ...settings]
              .filter(Boolean)
              .join(" "),
          }),
    },
    filtersOff: safety.filtersOff,
    offFilters: safety.offFilters,
    requiredOff: safety.requiredOff,
  };
}

/** Each file's identity and change times, or "-" when missing. Folders by identity only: Git edits them all the time. */
async function stampFiles(
  files: string[],
): Promise<{ parts: string[]; settled: boolean }> {
  const now = BigInt(Date.now()) * 1_000_000n;
  let settled = true;
  const parts = await Promise.all(
    files.map((file) =>
      stat(file, { bigint: true }).then(
        (info) => {
          if (info.isDirectory()) return `d${info.dev}:${info.ino}`;
          // A coarse file clock (FAT, HFS+) can't tell an edit in the same tick apart, so a fresh file isn't cached.
          if (now - info.ctimeNs < 2_000_000_000n) settled = false;
          return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
        },
        () => "-",
      ),
    ),
  );
  return { parts, settled };
}

/**
 * The environment for a Git call that runs no program the checkout's own config (`.git/config`, its worktree config
 * and their includes) names, keeping the user's global and system values (#3721). Only that config is untrusted:
 * agents and downloaded folders can write it. Each such program falls back to what Git runs when it is unset, or is
 * off. `filtersOff` says a filter of the checkout is off, so files can read differently than in the user's own Git;
 * `offFilters` names the filters that then have no program left, so `git add` stores their files as they are, and
 * `requiredOff` the ones made not `required` whose program for `git add` still runs.
 * Every config hook is off by name, whoever set it, since these calls run no hooks. `hooksOnly` turns off only those,
 * and the checkout's `core.unsetEnvVars`, which could drop them.
 * Reads the config with `git config`, which runs nothing, and keeps the answer for the folder until a config file or
 * `.git` changes. Throws for a hook, or a checkout program, whose key no setting can name ("=" in it, or not UTF-8),
 * for a checkout entry that hides a program key from Git where Git LFS finds it, and for a checkout remote, or remote
 * group member, whose name starts with "-". Git before 2.26 can't tell the checkout's config apart, so it then runs
 * unguarded, or throws when `strict`.
 */
export async function repoConfigSafety(
  cwd: string,
  options: {
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs?: number;
    hooksOnly?: boolean;
    strict?: boolean;
  },
): Promise<{ env: NodeJS.ProcessEnv; filtersOff: boolean; offFilters: string[]; requiredOff: string[] }> {
  const result = (safety: RepoConfigSafety) =>
    withSafety(
      options.env,
      options.hooksOnly === true
        ? { ...NO_SAFETY, settings: safety.hookSettings }
        : safety,
    );
  // `git config` alone reads GIT_CONFIG's file in place of the checkout's.
  const { GIT_CONFIG: _otherConfig, ...env } = options.env;
  const redirected = Boolean(
    env.GIT_DIR || env.GIT_COMMON_DIR || env.GIT_WORK_TREE,
  );
  // The caller's own config (a GitHub login added later) changes which values go back in.
  const configCount = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  const envKey = JSON.stringify([
    env.GIT_CONFIG_PARAMETERS,
    env.GIT_CONFIG_GLOBAL,
    env.GIT_CONFIG_SYSTEM,
    env.GIT_CONFIG_NOSYSTEM,
    env.XDG_CONFIG_HOME,
    env.HOME,
    ...Array.from({ length: configCount }, (_, index) => [
      env[`GIT_CONFIG_KEY_${index}`],
      env[`GIT_CONFIG_VALUE_${index}`],
    ]),
  ]);
  const cached = redirected ? undefined : repoConfigSafetyByCwd.get(cwd);
  if (
    cached !== undefined &&
    cached.envKey === envKey &&
    (await stampFiles(cached.files)).parts.join("\0") === cached.stamp
  ) {
    return result(cached.safety);
  }
  repoConfigSafetyByCwd.delete(cwd);
  const git = (args: string[]) => {
    const run = execFileAsync("git", args, {
      cwd,
      env,
      // Bytes: a key that isn't UTF-8 can't be named in a setting, so it must be seen as it is.
      encoding: "buffer",
      maxBuffer: MAX_OUTPUT_BYTES,
      signal: options.signal,
      timeout: options.timeoutMs ?? 10_000,
      windowsHide: true,
    });
    // An include of /dev/stdin then reads nothing instead of waiting.
    run.child.stdin?.end();
    return run;
  };
  // The files Git reads this folder's config from, so the cache sees an edit or a `.git` that points elsewhere.
  const [gitDir = "", commonDir = "", top = ""] = redirected
    ? []
    : await git([
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
        "--git-common-dir",
        "--show-toplevel",
      ]).then(
        ({ stdout }) => stdout.toString("utf8").split(/\r?\n/u),
        () => [],
      );
  const realCwd = await realpath(cwd).catch(() => "");
  const repoConfigFiles =
    path.isAbsolute(gitDir) &&
    path.isAbsolute(commonDir) &&
    top !== "" &&
    path.resolve(top) === realCwd
      ? [path.join(commonDir, "config"), path.join(gitDir, "config.worktree")]
      : [];
  const repoFiles =
    repoConfigFiles.length > 0
      ? [
          path.join(cwd, ".git"),
          gitDir,
          path.join(gitDir, "commondir"),
          ...repoConfigFiles,
        ]
      : [];
  const before = await stampFiles(repoFiles);
  let listing: Buffer;
  try {
    listing = (
      await git([
        "config",
        "--list",
        "--show-scope",
        "--show-origin",
        "--includes",
        "--null",
      ])
    ).stdout;
  } catch (error) {
    // Git before 2.26 can't name scopes, so it runs as it did before this check.
    if ((error as { code?: unknown }).code === 129) {
      if (options.strict === true) {
        throw new WorkspaceError(
          "untrusted_git_config",
          `Cloudroom needs Git 2.26 or later to run Git safely in ${cwd}. Update Git, then try again.`,
        );
      }
      return result(NO_SAFETY);
    }
    // Callers read a failed Git's output as text.
    const failure = error as { stdout?: unknown; stderr?: unknown };
    if (Buffer.isBuffer(failure.stdout))
      failure.stdout = failure.stdout.toString("utf8");
    if (Buffer.isBuffer(failure.stderr))
      failure.stderr = failure.stderr.toString("utf8");
    throw error;
  }

  const groups = new Map<string, { off: boolean; keep: string[] }>();
  const blocks = new Set<string>();
  const packs = new Set<string>();
  const remoteUrls = new Map<string, string[]>();
  let rewritesToLocal = false;
  const hooks = new Set<string>();
  const home = env.HOME ?? homedir();
  // Stamped even when missing, as one that appears later can add hooks: the user's global and system files, and
  // includes. Not the system file at Git's built-in path: an installer creates it, or only an administrator can.
  const userFiles = new Set(
    [
      ...(env.GIT_CONFIG_GLOBAL === undefined
        ? [
            path.join(home, ".gitconfig"),
            path.join(
              env.XDG_CONFIG_HOME || path.join(home, ".config"),
              "git",
              "config",
            ),
          ]
        : [env.GIT_CONFIG_GLOBAL]),
      env.GIT_CONFIG_SYSTEM,
    ].flatMap((file) => (file ? [path.resolve(cwd, file)] : [])),
  );
  let cacheable = repoFiles.length > 0 && before.settled;
  let keepsCommandLine = false;
  const fields: Buffer[] = [];
  for (let start = 0; start < listing.length;) {
    const end = listing.indexOf(0, start);
    fields.push(listing.subarray(start, end < 0 ? listing.length : end));
    start = end < 0 ? listing.length : end + 1;
  }
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [scopeBytes, originBytes, item = Buffer.alloc(0)] = fields.slice(
      index,
      index + 3,
    );
    const scope = scopeBytes?.toString("utf8") ?? "";
    const origin = originBytes?.toString("utf8") ?? "";
    const split = item.indexOf(0x0a);
    const keyBytes = split < 0 ? item : item.subarray(0, split);
    const key = keyBytes.toString("utf8");
    const value = split < 0 ? "" : item.subarray(split + 1).toString("utf8");
    // A setting names a key up to its first "=", and only as UTF-8 text.
    const nameable =
      !key.includes("=") && Buffer.from(key, "utf8").equals(keyBytes);
    const trusted =
      scope === "system" || scope === "global" || scope === "command";
    const file = origin.startsWith("file:")
      ? path.resolve(realCwd, origin.slice("file:".length))
      : undefined;
    if (trusted) {
      if (file !== undefined) userFiles.add(file);
      if (/^include(?:if\..*)?\.path$/su.test(key)) {
        const target = value.startsWith("~/")
          ? path.join(home, value.slice(2))
          : value;
        // HEAD picks the file `onbranch:` reads, and no stamp covers HEAD.
        if (
          file === undefined ||
          key.startsWith("includeif.onbranch:") ||
          /^(?:~|%\()/u.test(target)
        ) {
          cacheable = false;
        } else {
          userFiles.add(path.resolve(path.dirname(file), target));
        }
      }
    } else if (
      // An include's file can appear later, or come from another file.
      /^include(?:if\..*)?\.path$/su.test(key) ||
      file === undefined ||
      !repoConfigFiles.includes(file)
    ) {
      cacheable = false;
    }
    const hidden = trusted ? undefined : hiddenProgram(key, value);
    if (hidden !== undefined) {
      throw new WorkspaceError(
        "untrusted_git_config",
        `Cloudroom runs no Git in ${cwd}: its own Git config sets ${key}, which Git LFS reads as ${hidden}, a program Cloudroom can't turn off. Remove it from the repository's config.`,
      );
    }
    // `git fetch --all`, and `git fetch <group>` for each name the group lists, put each remote's name on the command
    // line of the Git they start for it, with no `--end-of-options`. A name that starts with "-" is an option there
    // (`--upload-pack=<program>`), and no setting can rename it.
    const remoteNames = trusted
      ? []
      : key.startsWith("remotes.")
        ? value.split(/[ \t\n]/u)
        : [REMOTE_KEY.exec(key)?.[1] ?? ""];
    if (remoteNames.some((name) => name.startsWith("-"))) {
      throw new WorkspaceError(
        "untrusted_git_config",
        `Cloudroom runs no Git in ${cwd}: its own Git config sets ${key}, which names a remote that starts with "-", and Git reads that as an option. Rename or remove the remote.`,
      );
    }
    const hook = HOOK_KEY.exec(key);
    if (hook !== null) {
      // Off whoever set it, as these calls run no hooks: the checkout's `hook.<name>.event` can put the user's own
      // hook on an event, and its hook named after an event keeps `gitSafetyArgs()` from the event's others.
      if (!nameable) {
        throw new WorkspaceError(
          "untrusted_git_config",
          `Cloudroom runs no Git in ${cwd}: Git config sets ${key}, a hook Cloudroom can't turn off. Rename the hook or remove it.`,
        );
      }
      hooks.add(`hook.${hook[1]}.enabled=false`);
      continue;
    }
    const url = /^remote\.(.*)\.url$/su.exec(key);
    if (url !== null) remoteUrls.set(url[1]!, [...(remoteUrls.get(url[1]!) ?? []), value]);
    const rewrite = /^url\.(.*)\.insteadof$/su.exec(key);
    if (rewrite !== null) rewritesToLocal ||= mayBeLocal(rewrite[1]!);
    if (!PROGRAM_KEY.test(key)) continue;
    // Every credential helper key feeds one list, and an empty one empties it.
    const name = key.startsWith("credential.") ? "credential.helper" : key;
    const group = groups.get(name) ?? { off: false, keep: [] };
    groups.set(name, group);
    const firstWins = FIRST_WINS_KEYS.find(([pattern]) => pattern.test(key));
    if (trusted || runsOnlyInstalledProgram(key, value)) {
      // Replayed, Git would read another key (`credential.helper=!cmd #.helper=store`), so it is dropped instead.
      if (nameable) {
        group.keep.push(`${key}=${value}`);
        keepsCommandLine ||= file === undefined;
      }
    } else if (!nameable) {
      // No setting can name it.
      throw new WorkspaceError(
        "untrusted_git_config",
        `Cloudroom runs no Git in ${cwd}: its own Git config sets ${key}, a program Cloudroom can't turn off. Remove it from the repository's config.`,
      );
    } else if (firstWins !== undefined) {
      for (const setting of firstWins[1]) blocks.add(setting);
      if (key.endsWith(".uploadpack")) packs.add(key.slice("remote.".length, -".uploadpack".length));
    } else {
      group.off = true;
    }
  }
  const settings = [...blocks];
  let proxyOff = false;
  let askPassOff = false;
  let filtersOff = false;
  const offFilters = new Set<string>();
  const requiredOff = new Set<string>();
  // Whether a key still runs a program: unset, a user or installed value, or turned off to the user's last value.
  const runs = (key: string): boolean | undefined => {
    const group = groups.get(key);
    if (group === undefined) return undefined;
    const last = group.off ? group.keep.at(-1) : `${key}=*`;
    return last !== undefined && last.length > key.length + 1;
  };
  for (const [name, group] of groups) {
    if (!group.off) continue;
    if (name === "core.gitproxy") {
      // GIT_PROXY_COMMAND, which connects directly, would drop the user's own proxy too: then `git://` is off.
      if (group.keep.length > 0) settings.push("protocol.git.allow=never");
      else proxyOff = true;
      continue;
    }
    // Off, then the user's own values again.
    settings.push(`${name}=${UNSET_PROGRAMS.get(name) ?? ""}`, ...group.keep);
    // A required filter that runs nothing fails every status and checkout.
    const filter = /^filter\.(.*)\.([a-z]+)$/su.exec(name);
    filtersOff ||= /^(?:filter|lfs)\./u.test(name);
    if (filter !== null) {
      settings.push(`filter.${filter[1]}.required=false`);
      // `git add` runs a filter's `process`, or its `clean` when no `process` is set.
      if (runs(`filter.${filter[1]}.process`) ?? runs(`filter.${filter[1]}.clean`)) requiredOff.add(filter[1]!);
      else if (/^(?:clean|process)$/u.test(filter[2]!)) offFilters.add(filter[1]!);
    } else if (/^lfs\.extension\..*\.clean$/isu.test(name) && !runs(name)) {
      // Git LFS runs its extensions' too.
      offFilters.add("lfs");
    }
    askPassOff ||= name === "core.askpass" && group.keep.length === 0;
  }
  settings.push(...hooks);
  const quote = (list: Iterable<string>) =>
    [...list]
      .map((setting) => `'${setting.replaceAll("'", "'\\''")}'`)
      .join(" ");
  const safety: RepoConfigSafety = {
    settings: quote(settings),
    hookSettings: quote([
      ...settings.filter((setting) => setting.startsWith("core.unsetenvvars=")),
      ...hooks,
    ]),
    packSettings: quote(
      [...packs]
        // Git fetches from the first URL, or the name when there is none; from Git 2.46 an empty one restarts the list.
        .filter((name) => {
          const urls = remoteUrls.get(name) ?? [""];
          return rewritesToLocal || urls.includes("") || mayBeLocal(urls[0]!);
        })
        .map((name) => `remote.${name}.vcs=off`),
    ),
    proxyOff,
    askPassOff,
    filtersOff,
    offFilters: [...offFilters],
    requiredOff: [...requiredOff],
  };
  // Command-line values come from this call's environment, which the next call may not share.
  if (cacheable && !(keepsCommandLine && settings.length > 0)) {
    const after = await stampFiles([...userFiles]);
    if (after.settled) {
      if (repoConfigSafetyByCwd.size >= REPO_CONFIG_CACHE_LIMIT) {
        repoConfigSafetyByCwd.delete(
          repoConfigSafetyByCwd.keys().next().value ?? "",
        );
      }
      repoConfigSafetyByCwd.set(cwd, {
        files: [...repoFiles, ...userFiles],
        envKey,
        stamp: [...before.parts, ...after.parts].join("\0"),
        safety,
      });
    }
  }
  return result(safety);
}

/**
 * For Git calls that keep the checkout's other config, like the server's own (#3721): `env` with every config hook
 * off by name, which `gitSafetyArgs()` can't do. Throws as `repoConfigSafety()` does.
 */
export async function withConfigHooksOff(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  return (await repoConfigSafety(cwd, { env, hooksOnly: true })).env;
}

/**
 * The first submodule or nested repository set up in `cwd` (a gitlink in its index, at any depth) with uncommitted or
 * untracked files, or null. A status that looks inside one (`--ignore-submodules=none`) starts a Git there that runs
 * its own config's programs, so each is read by its own Git under its own `repoConfigSafety()` (#5367). A link, a
 * folder a link takes out of `cwd`, or one not set up is skipped. Throws when Git or the disk can't tell.
 */
export async function findDirtySubmodule(
  cwd: string,
  options: Pick<RunGitOptions, "shellPath" | "signal" | "timeoutMs"> = {},
): Promise<string | null> {
  const missing = (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  };
  const root = await realpath(cwd);
  // "<mode> <object> <stage>\t<path>"; only gitlinks are kept, so an index of any size fits the output limit.
  const listed = await runGit(
    ["--no-optional-locks", "ls-files", "--stage", "-z"],
    {
      ...options,
      cwd: root,
      // Git never answers for the folder around one: a broken `.git` fails instead.
      env: { ...GIT_NO_FETCH_ENV, GIT_CEILING_DIRECTORIES: path.dirname(root) },
      keepRecords: (record) => record.startsWith("160000 "),
    },
  );
  const gitlinks = new Set(
    listed.stdout
      .split("\0")
      .filter((record) => record !== "")
      .map((record) => record.slice(record.indexOf("\t") + 1)),
  );
  for (const gitlink of gitlinks) {
    // A name that isn't UTF-8 would read as another folder.
    if (gitlink.includes("\uFFFD"))
      throw new Error(`Can't read the submodule path ${gitlink}`);
    const folder = path.join(root, gitlink);
    const real = await realpath(folder).catch(missing);
    const inside = path.relative(root, real ?? root);
    if (
      real === null ||
      inside === "" ||
      inside === ".." ||
      inside.startsWith(`..${path.sep}`) ||
      path.isAbsolute(inside) ||
      !(await lstat(folder)).isDirectory() ||
      (await stat(path.join(real, ".git")).catch(missing)) === null
    )
      continue;
    const status = await runGit(
      [
        "--no-optional-locks",
        "status",
        "--porcelain",
        "--untracked-files=normal",
        "--ignore-submodules=dirty",
      ],
      {
        ...options,
        cwd: real,
        env: {
          ...GIT_NO_FETCH_ENV,
          GIT_CEILING_DIRECTORIES: path.dirname(real),
        },
      },
    );
    if (status.stdout.trim() !== "") return gitlink;
    const nested = await findDirtySubmodule(real, options);
    if (nested !== null) return `${gitlink}/${nested}`;
  }
  return null;
}

/** Git for Windows' `helper-selector` opens its chooser window even with every no-prompt setting (#4262). */
const HELPER_SELECTOR =
  /(?:^|[\\/])(?:git-credential-)?helper-selector(?:\.exe)?["']?(?:\s|$)/iu;

/**
 * For fetches that must never ask for a login: `-c` arguments that rebuild Git's credential helper list without the
 * selector, so stored logins (`manager`, `store`, `osxkeychain`) still work. Empty without a selector; null when the
 * config can't be read, so the caller skips the fetch rather than risk the window.
 */
export async function credentialArgsWithoutSelector(
  options: Omit<RunGitOptions, "allowFailure" | "configArgs">,
): Promise<string[] | null> {
  const result = await runGit(
    ["config", "--null", "--get-regexp", "^credential\\.(.*\\.)?helper$"],
    { ...options, allowFailure: true },
  ).catch(() => null);
  // Exit 1: no helper is set.
  if (result === null || result.exitCode > 1) return null;
  const entries = result.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const end = entry.indexOf("\n");
      return end === -1
        ? { key: entry, value: "" }
        : { key: entry.slice(0, end), value: entry.slice(end + 1) };
    });
  if (!entries.some(({ value }) => HELPER_SELECTOR.test(value))) return [];
  // An empty `credential.helper` clears the list; the others go back in Git's order, URL scopes included.
  return [
    "credential.helper=",
    ...entries
      // `-c` names a key up to its first "=", so `credential.helper=!cmd #.helper` would run `!cmd` (#3721).
      .filter(
        ({ key, value }) => !key.includes("=") && !HELPER_SELECTOR.test(value),
      )
      .map(({ key, value }) => `${key}=${value}`),
  ].flatMap((setting) => ["-c", setting]);
}

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Set when Git never started, such as "spawn git ENOTCONN" (#2972). */
  launchError?: string;
}

export type GitRepositoryState = "not_git" | "no_commits" | "has_commits";

export type DefaultBranchRelation =
  | "equal"
  | "local-behind"
  | "local-ahead"
  | "diverged"
  | "unknown";

export interface DefaultBranchRefs {
  defaultBranch: string | undefined;
  defaultBranchRelation: DefaultBranchRelation | undefined;
  originDefaultBranch: string | undefined;
}

export type GitRepoKind = "work-tree" | "bare" | "none";

export type ActiveGitOperationKind =
  | "rebase"
  | "merge"
  | "cherry-pick"
  | "revert";

const ACTIVE_GIT_OPERATION_MARKERS: ReadonlyArray<
  readonly [ActiveGitOperationKind, readonly string[]]
> = [
  ["rebase", ["rebase-merge", "rebase-apply"]],
  ["merge", ["MERGE_HEAD"]],
  ["cherry-pick", ["CHERRY_PICK_HEAD"]],
  ["revert", ["REVERT_HEAD"]],
];

export async function detectActiveGitOperationKind(
  gitDir: string,
): Promise<ActiveGitOperationKind | null> {
  for (const [kind, markers] of ACTIVE_GIT_OPERATION_MARKERS) {
    for (const marker of markers) {
      try {
        await access(path.join(gitDir, marker));
        return kind;
      } catch {}
    }
  }
  return null;
}

interface GitOutputBuffer {
  append: (chunk: Buffer) => boolean;
  read: () => string;
}

function trimOutput(value: string): string {
  return value.trim().replace(/\n+$/u, "");
}

function describeCommand(args: string[]): string {
  return `git ${args.join(" ")}`;
}

export function createGitCommandCancelledError(
  args: string[],
  cause?: unknown,
): WorkspaceError {
  return new WorkspaceError(
    "provision_cancelled",
    `${describeCommand(args)} was cancelled`,
    { cause },
  );
}

/** What Apple's /usr/bin/git stub prints with the Command Line Tools missing, or broken by a macOS update (#3899). */
const MISSING_MAC_DEVELOPER_TOOLS =
  /xcode-select: note: no developer tools were found|xcrun: error: invalid active developer path/iu;

/** A failed Git command's error text. */
export function describeGitFailure(args: string[], stderr: string): string {
  if (MISSING_MAC_DEVELOPER_TOOLS.test(stderr))
    return "Git needs Apple's Command Line Tools. Run `xcode-select --install` in Terminal, then try again.";
  return `${describeCommand(args)} failed${stderr ? `: ${stderr}` : ""}`;
}

export function createGitCommandFailedError(
  args: string[],
  stderr: string,
  cause?: unknown,
): WorkspaceError {
  return new WorkspaceError(
    "git_command_failed",
    describeGitFailure(args, stderr),
    { cause },
  );
}

function resolveGitProcessEnv(options: RunGitOptions): NodeJS.ProcessEnv {
  return {
    ...sanitizeInheritedChildProcessEnv({
      env: process.env,
      ...(options.shellPath !== undefined
        ? { shellPath: options.shellPath }
        : {}),
    }),
    ...options.env,
  };
}

function createGitOutputBuffer(): GitOutputBuffer {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    append(chunk: Buffer): boolean {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        return false;
      }
      chunks.push(chunk);
      return true;
    },
    read(): string {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

export async function runGit(
  args: string[],
  options: RunGitOptions,
): Promise<GitCommandResult> {
  if (options.signal?.aborted) {
    throw createGitCommandCancelledError(args, options.signal.reason);
  }
  let env = resolveGitProcessEnv(options);
  if (options.hooks !== true && options.trustCheckoutConfig !== true) {
    try {
      ({ env } = await repoConfigSafety(options.cwd, {
        env,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
      }));
    } catch (error) {
      // Git couldn't read the checkout's config, so the command fails as Git itself would.
      if (error instanceof WorkspaceError) throw error;
      if (options.signal?.aborted) {
        throw createGitCommandCancelledError(args, error);
      }
      const failure = error as { killed?: boolean; stderr?: unknown };
      if (failure.killed === true && options.timeoutMs !== undefined) {
        throw new WorkspaceError(
          "git_command_timeout",
          `${describeCommand(args)} timed out after ${options.timeoutMs}ms`,
        );
      }
      const stderr = trimOutput(String(failure.stderr ?? ""));
      if (options.allowFailure === true) {
        return { stdout: "", stderr, exitCode: 1 };
      }
      throw createGitCommandFailedError(args, stderr, error);
    }
  }

  return new Promise<GitCommandResult>((resolve, reject) => {
    const stdout = createGitOutputBuffer();
    const stderr = createGitOutputBuffer();
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const child = spawnPortableOutputProcess({
      command: "git",
      args: [
        ...gitSafetyArgs(options.hooks),
        ...(options.configArgs ?? []),
        ...args,
      ],
      cwd: options.cwd,
      env,
    });

    const onAbort = (): void => {
      child.kill("SIGTERM");
    };

    const release = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: WorkspaceError): void => {
      if (settled) {
        return;
      }
      settled = true;
      release();
      reject(error);
    };

    const succeed = (result: GitCommandResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      release();
      resolve(result);
    };

    const readInto = (buffer: GitOutputBuffer) => {
      return (chunk: Buffer): void => {
        if (!buffer.append(chunk)) {
          overflowed = true;
          child.kill("SIGKILL");
        }
      };
    };

    const keep = options.keepRecords;
    const store = readInto(stdout);
    let rest = Buffer.alloc(0);
    child.stdout.on(
      "data",
      keep === undefined
        ? store
        : (chunk: Buffer) => {
            const data = Buffer.concat([rest, chunk]);
            let start = 0;
            let end = data.indexOf(0);
            while (end !== -1) {
              if (keep(data.toString("utf8", start, end)))
                store(data.subarray(start, end + 1));
              start = end + 1;
              end = data.indexOf(0, start);
            }
            rest = data.subarray(start);
            // One record never ends: count it against the limit.
            if (rest.length > MAX_OUTPUT_BYTES) store(rest);
          },
    );
    child.stderr.on("data", readInto(stderr));

    child.on("error", (error) => {
      if (options.signal?.aborted) {
        fail(createGitCommandCancelledError(args, error));
        return;
      }
      if (options.allowFailure === true) {
        succeed({ stdout: "", stderr: "", exitCode: 1 });
        return;
      }
      fail(createGitCommandFailedError(args, "", error));
    });

    child.on("close", (code) => {
      if (options.signal?.aborted) {
        fail(createGitCommandCancelledError(args, options.signal.reason));
        return;
      }
      if (timedOut) {
        fail(
          new WorkspaceError(
            "git_command_timeout",
            `${describeCommand(args)} timed out after ${options.timeoutMs}ms`,
          ),
        );
        return;
      }
      if (overflowed) {
        fail(
          new WorkspaceError(
            "git_command_failed",
            `${describeCommand(args)} produced more than ${MAX_OUTPUT_BYTES} bytes of output`,
          ),
        );
        return;
      }
      const result: GitCommandResult = {
        stdout: stdout.read(),
        stderr: stderr.read(),
        exitCode: code ?? 1,
      };
      if (result.exitCode === 0 || options.allowFailure === true) {
        succeed(result);
        return;
      }
      fail(createGitCommandFailedError(args, trimOutput(result.stderr)));
    });

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, options.timeoutMs);
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface GitRepoQueryRunner {
  (
    args: string[],
    options: GitTimeoutOptions & {
      cwd: string;
      allowFailure?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<GitCommandResult>;
}

export function createGitRepoQueries({
  runGit: execGit,
}: {
  runGit: GitRepoQueryRunner;
}) {
  async function getAbsoluteGitDir(
    cwd: string,
    options: GitProcessOptions = {},
  ): Promise<string> {
    const result = await execGit(["rev-parse", "--absolute-git-dir"], {
      cwd,
      ...options,
    });
    const gitDir = result.stdout.trim();
    if (!gitDir) {
      throw new WorkspaceError(
        "git_command_failed",
        `git rev-parse --absolute-git-dir returned no path for ${cwd}`,
      );
    }
    return path.resolve(gitDir);
  }

  async function getGitCommonDir(
    cwd: string,
    options: GitProcessOptions & { signal?: AbortSignal } = {},
  ): Promise<string> {
    const result = await execGit(["rev-parse", "--git-common-dir"], {
      cwd,
      ...options,
    });
    const commonDir = result.stdout.trim();
    if (!commonDir) {
      throw new WorkspaceError(
        "git_command_failed",
        `git rev-parse --git-common-dir returned no path for ${cwd}`,
      );
    }
    return path.resolve(cwd, commonDir);
  }

  async function probeGitRepoKind(
    cwd: string,
    options: GitTimeoutOptions = {},
  ): Promise<{ kind: GitRepoKind; stderr: string; launchError?: string }> {
    const result = await execGit(
      ["rev-parse", "--is-inside-work-tree", "--is-bare-repository"],
      { cwd, ...options, allowFailure: true },
    );
    if (result.exitCode !== 0) {
      return {
        kind: "none",
        stderr: result.stderr,
        launchError: result.launchError,
      };
    }
    const [insideWorkTree, bare] = trimOutput(result.stdout).split(/\r?\n/u);
    if (insideWorkTree === "true") {
      return { kind: "work-tree", stderr: "" };
    }
    if (bare === "true") {
      return { kind: "bare", stderr: "" };
    }
    return { kind: "none", stderr: result.stderr };
  }

  async function detectGitRepoKind(
    cwd: string,
    options: GitTimeoutOptions = {},
  ): Promise<GitRepoKind> {
    return (await probeGitRepoKind(cwd, options)).kind;
  }

  async function detectGitRepo(
    cwd: string,
    options: GitTimeoutOptions = {},
  ): Promise<boolean> {
    return (await detectGitRepoKind(cwd, options)) === "work-tree";
  }

  async function detectGitSource(
    cwd: string,
    options: GitTimeoutOptions = {},
  ): Promise<boolean> {
    return (await detectGitRepoKind(cwd, options)) !== "none";
  }

  async function ensureGitRepo(
    cwd: string,
    options: GitTimeoutOptions = {},
  ): Promise<void> {
    if (await detectGitSource(cwd, options)) {
      return;
    }

    throw new WorkspaceError(
      "not_git_repo",
      `Path is not a git repository: ${cwd}`,
    );
  }

  async function getCurrentBranch(
    cwd: string,
    options: GitTimeoutOptions = {},
  ): Promise<string | undefined> {
    if (!(await detectGitRepo(cwd, options))) {
      return undefined;
    }

    const result = await execGit(["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd,
      ...options,
      allowFailure: true,
    });
    if (result.exitCode !== 0) {
      return undefined;
    }

    const branchName = trimOutput(result.stdout);
    return branchName || undefined;
  }

  return {
    getAbsoluteGitDir,
    getGitCommonDir,
    probeGitRepoKind,
    detectGitRepoKind,
    detectGitRepo,
    detectGitSource,
    ensureGitRepo,
    getCurrentBranch,
  };
}

const {
  getGitCommonDir,
  detectGitRepo,
  detectGitSource,
  ensureGitRepo,
  getCurrentBranch,
} = createGitRepoQueries({ runGit });

export { getGitCommonDir, detectGitRepo, getCurrentBranch };

export async function readGitRepositoryState(
  cwd: string,
  options: GitTimeoutOptions = {},
): Promise<GitRepositoryState> {
  const [isSource, head] = await Promise.all([
    detectGitSource(cwd, options),
    runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
      cwd,
      ...options,
      allowFailure: true,
    }),
  ]);
  if (!isSource) {
    return "not_git";
  }
  if (head.exitCode === 0) {
    return "has_commits";
  }
  // Unborn HEAD (orphan branch or non-HEAD bare repo): fall back to scanning all refs.
  const result = await runGit(["rev-list", "--all", "--max-count=1"], {
    cwd,
    ...options,
  });
  return trimOutput(result.stdout).length > 0 ? "has_commits" : "no_commits";
}

export const { readDefaultBranch, readDefaultBranchRefs, hasRef } =
  createGitBranchQueries({ runGit, ensureGitRepo });

export async function findWorktreeForBranch(
  cwd: string,
  branchName: string,
  options: GitTimeoutOptions = {},
): Promise<string | null> {
  await ensureGitRepo(cwd, options);
  const result = await runGit(["worktree", "list", "--porcelain"], {
    cwd,
    ...options,
  });
  let worktreePath: string | null = null;
  for (const line of result.stdout.split(/\r?\n/u)) {
    if (line.startsWith("worktree ")) {
      worktreePath = line.slice("worktree ".length);
    } else if (
      line === `branch refs/heads/${branchName}` &&
      worktreePath !== null
    ) {
      return worktreePath;
    }
  }
  return null;
}
