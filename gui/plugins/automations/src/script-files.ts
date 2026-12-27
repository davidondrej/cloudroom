import { readFile, realpath } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import type {
  AutomationAgentSummary,
  AutomationScriptInterpreter,
} from "./rpc-types.js";

const SCRIPT_DIR_NAME = "scripts";

const INTERPRETER_BY_EXTENSION: Record<string, AutomationScriptInterpreter> = {
  ".sh": "bash",
  ".bash": "bash",
  ".js": "node",
  ".mjs": "node",
  ".py": "python3",
};

const EXTENSION_BY_INTERPRETER: Record<AutomationScriptInterpreter, string> = {
  bash: ".sh",
  sh: ".sh",
  node: ".js",
  python3: ".py",
};

export function scriptsRoot(dataDir: string): string {
  return join(dataDir, SCRIPT_DIR_NAME);
}

export function automationScriptDir(
  dataDir: string,
  automationId: string,
): string {
  return join(scriptsRoot(dataDir), automationId);
}

export function interpreterForPath(
  path: string,
): AutomationScriptInterpreter | undefined {
  return INTERPRETER_BY_EXTENSION[extname(path).toLowerCase()];
}

export function resolveDefaultInterpreter(
  scriptFile?: string,
): AutomationScriptInterpreter {
  return (scriptFile ? interpreterForPath(scriptFile) : undefined) ?? "bash";
}

export function extensionForScript(
  interpreter: AutomationScriptInterpreter,
  scriptFile?: string,
): string {
  const ext = scriptFile ? extname(scriptFile).toLowerCase() : "";
  if (ext && INTERPRETER_BY_EXTENSION[ext] === interpreter) return ext;
  return EXTENSION_BY_INTERPRETER[interpreter];
}

const THREAD_SPAWN = /\b(?:room-cli|cloudroom) thread spawn\b/u;
const AGENT_FLAG =
  /--(provider|model|reasoning-level)[= ]+['"]?([\w.:[\]-]+)/gu;

export function scriptAgents(source: string): AutomationAgentSummary[] {
  if (!THREAD_SPAWN.test(source)) return [];
  const agents: { providerId: string | null; model: string | null }[] = [];
  let reasoningLevel: string | null = null;
  for (const [, flag, value = ""] of source.matchAll(AGENT_FLAG)) {
    const last = agents.at(-1);
    if (flag === "reasoning-level") reasoningLevel ??= value;
    else if (flag === "provider")
      agents.push({ providerId: value, model: null });
    else if (last !== undefined && last.model === null) last.model = value;
    else agents.push({ providerId: null, model: value });
  }
  const unique = new Map(
    (agents.length > 0 ? agents : [{ providerId: null, model: null }]).map(
      (agent) => [`${agent.providerId} ${agent.model}`, agent],
    ),
  );
  return [...unique.values()].map((agent) => ({ ...agent, reasoningLevel }));
}

function isContained(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return (
    rel === "" ||
    (!rel.startsWith("..") &&
      !rel.startsWith("/") &&
      !resolve(rel).startsWith(".."))
  );
}

/** One-time read of a legacy disk-stored script during startup migration into SQLite. */
export async function readLegacyDiskScript(args: {
  dataDir: string;
  automationId: string;
  scriptFile: string;
}): Promise<string | null> {
  const dir = automationScriptDir(args.dataDir, args.automationId);
  const candidate = resolve(dir, args.scriptFile);
  if (!isContained(dir, candidate)) return null;
  try {
    const [realRoot, realCandidate] = await Promise.all([
      realpath(dir),
      realpath(candidate),
    ]);
    if (!isContained(realRoot, realCandidate)) return null;
    return await readFile(realCandidate, "utf8");
  } catch {
    return null;
  }
}

/** One-time migration of legacy disk-stored scripts into SQLite `script_source` + `script_agents`.
 *  Leaves legacy `scripts/<loopId>/` files untouched so sibling script state and rollbacks stay intact. */
export async function migrateDiskScriptsToDb(args: {
  listUnmigrated: () => {
    id: string;
    execution: string;
    scriptSource: string | null;
  }[];
  saveScript: (entry: {
    automationId: string;
    source: string;
    agentsJson: string;
  }) => void;
  pluginDataDir: string;
  log: Pick<RoomPluginApi["log"], "info" | "warn">;
}): Promise<number> {
  const pending = args.listUnmigrated();
  if (pending.length === 0) return 0;
  let migrated = 0;
  for (const row of pending) {
    let source = row.scriptSource;
    if (source === null) {
      try {
        const parsed = JSON.parse(row.execution) as {
          script?: unknown;
          scriptFile?: unknown;
        };
        if (typeof parsed.script === "string" && parsed.script.length > 0) {
          source = parsed.script;
        } else if (
          typeof parsed.scriptFile === "string" &&
          parsed.scriptFile.length > 0
        ) {
          source = await readLegacyDiskScript({
            dataDir: args.pluginDataDir,
            automationId: row.id,
            scriptFile: parsed.scriptFile,
          });
        }
      } catch {
        continue;
      }
    }
    if (source === null) {
      args.log.warn(
        `Legacy script file for loop ${row.id} was missing on disk during SQLite migration`,
      );
      continue;
    }
    args.saveScript({
      automationId: row.id,
      source,
      agentsJson: JSON.stringify(scriptAgents(source)),
    });
    migrated += 1;
  }
  if (migrated > 0) {
    args.log.info(`Migrated ${migrated} script loop(s) into SQLite`);
  }
  return migrated;
}
