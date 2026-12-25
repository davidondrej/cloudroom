import { DSH, DSH_CREDITS_MODEL, dshAcpModel, dshPatch } from "@cloudroom/domain";
import type { AcpDialect } from "./dialect.js";
import { compareVersions, readCliVersion } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const keyHint = "Check your DeepSeek key in dsh web → Settings → Models, or choose the Cloud Credits model.";

// npm launches dsh with the Node on the host PATH.
export async function dshNodeError(): Promise<string | undefined> {
  const version = await readCliVersion("node");
  if (version && ((version.startsWith("24.") && compareVersions(version, "24.22.3") >= 0) ||
      compareVersions(version, "26.13.1") >= 0)) return;
  return `DeepSeek Harness needs Node.js 24.22.3+ (24.x) or 26.13.1+. ${version ? `Found ${version}.` : "Node.js was not found on PATH."}`;
}

export const DSH_DIALECT: AcpDialect = {
  id: "dsh",
  resumeSession: true,
  startError: (message) => message.includes('unknown model option: ["deepseek-official"') ? keyHint : undefined,
  formatTurnError: (message) => message.includes('no API key for provider route "deepseek-official"') ? keyHint : undefined,
};

type Env = Record<string, string | undefined>;
const cloudroomHome = (env: Env) => join(env.DSH_HOME || join(homedir(), ".dsh"), "cloudroom");

// Model discovery creates a real dsh session. Redirect only its logs, keeping user settings intact.
// Never in the OS temp folder: sandboxed agents can write it, and a swapped patch adds commands dsh runs unsandboxed.
export function dshOverlay(args: string[], model: [string, string] | undefined, env: Env) {
  const home = cloudroomHome(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(home, "overlay-"));
  const file = join(dir, "acp.yml");
  const clear = () => {
    // Cleanup must never turn a successfully opened session into a failed start.
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 2 }); } catch { /* best-effort cleanup */ }
  };
  try {
    const patch = model ? dshAcpModel(...model) : { id: "session-persistence-jsonl", config: { root: join(dir, "sessions") } };
    writeFileSync(file, JSON.stringify([patch]), { mode: 0o600 });
    args.push("--patch", file);
    return clear;
  } catch (error) {
    clear();
    throw error;
  }
}

export function prepareDsh(env: Record<string, string | undefined>, args: string[], id: string | undefined, resume: boolean) {
  if (!resume && (!id || id === "default")) id = DSH.defaultModel;
  const model: unknown = id?.startsWith("[") ? JSON.parse(id) : undefined;
  const credits = id === DSH_CREDITS_MODEL;
  const home = cloudroomHome(env);
  const patch = join(home, "inference.yml");
  if (credits) {
    if (!env.CLOUDROOM_DSH_KEY || !env.CLOUDROOM_DSH_URL)
      throw new Error("Cloud Credits access is unavailable. Check your connection and try again.");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const temp = patch + "." + randomUUID();
    writeFileSync(temp, dshPatch(env.CLOUDROOM_DSH_URL), { mode: 0o600 });
    renameSync(temp, patch);
  }
  // dsh resolves the previous model before ACP can switch it. Only paid launches have a key.
  if (credits || (resume && existsSync(patch))) args.push("--patch", patch);
  if (Array.isArray(model) && model.length === 2 && model.every(v => typeof v === "string")) {
    return dshOverlay(args, [model[0], model[1]], env);
  }
  return undefined;
}
