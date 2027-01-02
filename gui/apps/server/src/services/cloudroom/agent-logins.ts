import { realpathSync } from "node:fs";
import { getAppSettings, setAppSettings } from "@cloudroom/db";
import type { AppSettings } from "@cloudroom/domain";
import { execPortableFile, findCliExecutable, killPortableProcess, spawnPortableProcess } from "@cloudroom/process-utils";
import { AGY_NO_AUTO_UPDATE } from "@cloudroom/process-utils/antigravity-status";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import type { PluginService } from "../plugins/plugin-service.js";
import { macClaudeSignedIn } from "./claude-token.js";
import { cloudroom } from "./commands.js";
import { macGrokSignedIn } from "./mac-agents.js";
import { hasMacCodexLogin, macCursorLogin, removeMacCodexLogin, type SandboxLogin } from "./sandboxes.js";
import { loginMarkers, markLogin, setCopyMacLogin } from "./sync.js";

type SignOut = {
  command?: readonly [string, ...string[]];
  run?: () => Promise<void>;
  signedIn: () => Promise<boolean>;
  withoutCli?: () => Promise<void>;
};

const agyEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...AGY_NO_AUTO_UPDATE };
  delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
  return env;
};

async function macAgySignedIn(): Promise<boolean> {
  const agy = findCliExecutable("agy");
  return agy !== null && execPortableFile(agy, ["models"], { timeoutMs: 15_000, env: agyEnv() }).then(() => true, () => false);
}

async function signOutAgy(): Promise<void> {
  const agy = findCliExecutable("agy");
  if (!agy) return;
  await new Promise<void>((resolve, reject) => {
    const child = spawnPortableProcess({ command: agy, args: ["acp", "--disable-telemetry"], env: agyEnv(), stdio: ["pipe", "pipe", "ignore"], timeout: 15_000, windowsHide: true });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      killPortableProcess(child, "SIGTERM");
      error ? reject(error) : resolve();
    };
    const send = (payload: object) => child.stdin?.write(`${JSON.stringify(payload)}\n`);
    child.stdin?.on("error", (error) => finish(error));
    child.on("error", (error) => finish(error));
    child.on("close", () => finish(new Error("agy acp exited before finishing logout.")));
    let buffer = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let at; (at = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(at + 1)) {
        let reply: { id?: unknown; error?: { code?: number; message?: string } };
        try { reply = JSON.parse(buffer.slice(0, at)); } catch { continue; }
        if (reply.id === 1) {
          if (reply.error) finish(new Error(reply.error.message || "agy initialize failed."));
          else send({ jsonrpc: "2.0", id: 2, method: "logout", params: {} });
        }
        if (reply.id === 2) {
          const error = reply.error;
          const unsupported = error?.code === -32601 || /method not found/iu.test(error?.message ?? "");
          finish(error ? new Error(unsupported ? "Update Antigravity (agy) to sign out from Cloudroom." : error.message || "agy logout failed.") : undefined);
        }
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  });
}

/** Each agent's login in Cloud, and how to sign its CLI out on this computer. */
const AGENTS: Record<string, { login: Exclude<SandboxLogin, "mcp" | "github">; signOut?: SignOut; macSignOut?: SignOut }> = {
  "claude-code": { login: "claude", signOut: { command: ["claude", "auth", "logout"], signedIn: async () => await macClaudeSignedIn() === true } },
  codex: { login: "codex", signOut: { command: ["codex", "logout"], signedIn: hasMacCodexLogin, withoutCli: removeMacCodexLogin } },
  pi: { login: "pi" },
  "acp-opencode": { login: "opencode" },
  "acp-hermes-agent": { login: "hermes" },
  "acp-devin": { login: "devin" },
  "acp-kimi": { login: "kimi" },
  // Cloud keeps its own Antigravity login, so only "This Mac" signs out locally.
  "acp-antigravity": { login: "antigravity", macSignOut: { run: signOutAgy, signedIn: macAgySignedIn } },
  "acp-openclaw": { login: "openclaw" },
  "acp-agent-zero": { login: "agent-zero" },
  "acp-omp": { login: "omp" },
  "acp-a0lite": { login: "a0lite" },
  "acp-cursor": { login: "cursor", signOut: { command: ["cursor-agent", "--disable-auto-update", "logout"], signedIn: async () => (await macCursorLogin()) !== null } },
  // Cursor renamed: the same account, so it shares Cursor's Cloud login and added accounts.
  "acp-grok": { login: "cursor", signOut: { command: ["grok", "logout"], signedIn: macGrokSignedIn } },
};

const cliFile = (providerId: string) => {
  const command = AGENTS[providerId]?.signOut?.command?.[0], found = command && findCliExecutable(command);
  // cmux.app's `grok` is a stand-in, found only when Grok isn't installed.
  return found && !/\.app\/Contents\//u.test(found) ? realpathSync(found) : null;
};
/** The other installed agent on the same account: Grok Build for Cursor, Cursor for Grok Build. Grok's installer also
 *  links `cursor-agent` to Grok, so one file under both names is one agent. */
const twinOf = (providerId: string) => Object.entries(AGENTS).find(([id, { login }]) =>
  id !== providerId && login === AGENTS[providerId]?.login && cliFile(id) && cliFile(id) !== cliFile(providerId));

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
let operations: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
  const run = operations.then(work);
  operations = run.catch(() => {});
  return run;
};

/** Disconnect (ADR 0327), in an order that fails safe: block syncing, delete the Cloud login (nothing else changes if
 *  the website refuses), remove added accounts, then sign the CLI out. Remove also hides the agent. */
export function disconnectAgent(deps: AppDeps, plugins: PluginService, providerId: string, remove: boolean): Promise<void> {
  return oneAtATime(async () => {
    requireAgent(deps, providerId);
    // Removing one of two agents on one account only hides it: the other still needs the login.
    const twin = twinOf(providerId);
    const agent = remove && twin && !getAppSettings(deps.db).hiddenProviderIds.includes(twin[0]) ? undefined : AGENTS[providerId];
    if (!remove && !agent?.signOut) throw new ApiError(400, "agent_not_disconnectable", "Only Claude Code, Codex, Grok Build, and Cursor can be disconnected. Remove the agent instead.");
    const settings = remove ? withHidden(deps, providerId, true) : null;
    const clearAccounts = agent?.signOut ? accountsClearer(plugins) : null;
    if (agent) {
      const sandboxes = cloudroom(deps).sandboxes;
      await sandboxes.withLogins(async () => {
        const before = (await loginMarkers(deps))[agent.login] ?? null;
        await markLogin(deps, agent.login, "blocked");
        if (agent.login === "codex") cloudroom(deps).codexAccounts.cancelBrowserSignIn();
        if (await sandboxes.account()) {
          await sandboxes.removeLogin(agent.login).catch(async (error: unknown) => {
            await markLogin(deps, agent.login, before);
            throw new ApiError(503, "agent_disconnect_unavailable", `Nothing changed. The Cloud login could not be removed: ${message(error)}`);
          });
        }
        if (!agent.signOut || !clearAccounts) return;
        await clearAccounts(providerId).catch((error: unknown) => {
          throw new ApiError(502, "agent_accounts_not_removed", `The Cloud login is removed, but the added accounts are not: ${message(error)} Try again.`);
        });
        for (const cli of [agent.signOut, twin?.[1].signOut])
          if (cli) await signOut(cli, "The Cloud login and added accounts are removed");
        if (agent.login === "cursor") await setCopyMacLogin(deps, "cursor", true);
        await markLogin(deps, agent.login, "signed-out");
      });
    }
    if (settings) saveSettings(deps, settings);
  });
}

/** Remove "This Mac" only (Accounts page): signs the CLI out on this computer. Codex also loses Cloud's copy of this
 *  computer's login, so the sync can't copy it back. Added accounts, and Cloud's login for other agents, stay. */
export function signOutMac(deps: AppDeps, providerId: string): Promise<void> {
  return oneAtATime(async () => {
    requireAgent(deps, providerId);
    const agent = AGENTS[providerId];
    const localSignOut = agent?.signOut ?? agent?.macSignOut;
    if (!agent || !localSignOut) throw new ApiError(400, "agent_not_disconnectable", "This agent can't be signed out here.");
    const sandboxes = cloudroom(deps).sandboxes;
    await sandboxes.withLogins(async () => {
      if (agent.login === "codex" && await sandboxes.account()) {
        await sandboxes.removeLogin("codex").catch((error: unknown) => {
          throw new ApiError(503, "agent_disconnect_unavailable", `Nothing changed. Cloud's copy of this login could not be removed: ${message(error)}`);
        });
      }
      for (const cli of [localSignOut, twinOf(providerId)?.[1].signOut])
        if (cli) await signOut(cli, agent.login === "codex" ? "Cloud's copy of this login is removed" : "Nothing else changed");
    });
  });
}

/** Add back: shows the agent again and lets its login copy again. */
export function restoreAgent(deps: AppDeps, providerId: string): Promise<void> {
  return oneAtATime(async () => {
    requireAgent(deps, providerId);
    const agent = AGENTS[providerId];
    if (agent) await markLogin(deps, agent.login, null);
    saveSettings(deps, withHidden(deps, providerId, false));
  });
}

function requireAgent(deps: AppDeps, providerId: string): void {
  if (!deps.providerRegistry.get(providerId)) throw new ApiError(404, "agent_not_found", `Unknown agent "${providerId}".`);
}

/** Added accounts live in the Accounts plugin, which removes them, the one in use last. */
function accountsClearer(plugins: PluginService): (provider: string) => Promise<void> {
  const plugin = plugins.list().find((entry) => entry.source === "builtin:accounts");
  const handler = plugin ? plugins.getRpcHandler(plugin.id, "accounts.clear") : null;
  if (!plugin || handler?.outcome !== "found") throw new ApiError(503, "accounts_unavailable", "Nothing changed. Accounts isn't running; restart Cloudroom and try again.");
  return async (provider) => {
    const result = await plugins.invokeRpcHandler(plugin.id, "accounts.clear", handler.value, { provider }, { kind: "client" });
    if (!result.ok) throw new Error(result.error.message);
  };
}

async function signOut({ command, run, signedIn, withoutCli }: SignOut, done: string): Promise<void> {
  const label = command ? `\`${command.join(" ")}\`` : "sign-out";
  const failed = (detail: string) => new ApiError(502, "agent_sign_out_failed", `${done}, but ${label} failed on this computer: ${detail}`);
  if (run) {
    await run().catch((error: unknown) => { throw failed(message(error)); });
  } else if (command) {
    const [bin, ...args] = command;
    const executable = findCliExecutable(bin);
    if (executable) await execPortableFile(executable, args, { timeoutMs: 30_000, maxBuffer: 64 * 1024 }).catch((error: unknown) => { throw failed(message(error)); });
    else await withoutCli?.();
  }
  if (await signedIn()) throw failed("it is still signed in.");
}

/** A hidden agent can't stay the default, so the next visible one takes over. At least one agent stays visible. */
function withHidden(deps: AppDeps, providerId: string, hidden: boolean): AppSettings {
  const settings = getAppSettings(deps.db);
  const hiddenProviderIds = hidden
    ? [...new Set([...settings.hiddenProviderIds, providerId])]
    : settings.hiddenProviderIds.filter((id) => id !== providerId);
  const ids = deps.providerRegistry.list().map((entry) => entry.info.id);
  const visible = ids.filter((id) => !hiddenProviderIds.includes(id));
  if (visible.length === 0) throw new ApiError(409, "last_agent", "Keep at least one agent.");
  const current = settings.defaultProviderId ?? ids[0];
  const defaultProviderId = hidden && current === providerId ? visible[0]! : settings.defaultProviderId;
  return { ...settings, hiddenProviderIds, defaultProviderId };
}

function saveSettings(deps: AppDeps, settings: AppSettings): void {
  const current = getAppSettings(deps.db);
  setAppSettings(deps.db, { ...current, hiddenProviderIds: settings.hiddenProviderIds, defaultProviderId: settings.defaultProviderId });
  deps.hub.notifySystem(["config-changed"]);
}
