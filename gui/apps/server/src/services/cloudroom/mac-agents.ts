import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execPortableFile, findCliExecutable, findCliOnPath, hermesHome } from "@cloudroom/process-utils";
import { AGY_NO_AUTO_UPDATE } from "@cloudroom/process-utils/antigravity-status";
import { macAgentZeroLogin, macCursorLogin, macKimiLogin, macOpenclawLogin, macOpencodeLogin, macVariables } from "./sandboxes.js";

const read = (path: string) => readFile(path, "utf8").catch(() => "");
const parse = (text: string | null): unknown => { try { return text ? JSON.parse(text) : null; } catch { return null; } };
const dir = (variable: string, fallback: string) => process.env[variable] || join(homedir(), fallback);
const hasSecret = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(hasSecret)
    : value !== null && typeof value === "object" && Object.entries(value).some(([name, entry]) =>
      typeof entry === "string" ? /(key|token|access|refresh|secret)$/i.test(name) && entry.trim() !== "" : hasSecret(entry));
const setsSecret = (text: string) => /^[ \t]*(export[ \t]+)?[\w.-]*(key|token|secret)[ \t]*=[ \t]*["']?[^\s"'#]/im.test(text);

const AGENTS: [id: string, cli: string, signedIn: () => Promise<boolean>][] = [
  ["pi", "pi", async () => hasSecret(parse(await read(join(dir("PI_CODING_AGENT_DIR", ".pi/agent"), "auth.json"))))],
  ["acp-opencode", "opencode", async () => hasSecret(parse(await macOpencodeLogin()))],
  ["acp-cursor", "cursor-agent", async () => Boolean(process.env.CURSOR_API_KEY) || (await macCursorLogin()) !== null],
  ["acp-hermes-agent", "hermes", async () => {
    const home = hermesHome();
    return hasSecret(parse(await read(join(home, "auth.json")))) || setsSecret(await read(join(home, ".env")));
  }],
  ["acp-openclaw", "openclaw", async () => (await macOpenclawLogin()) !== null],
  ["acp-grok", "grok", async () => Boolean(process.env.XAI_API_KEY) || hasSecret(parse(await read(join(dir("GROK_HOME", ".grok"), "auth.json"))))],
  ["acp-devin", "devin", async () => setsSecret(await read(join(dir("XDG_DATA_HOME", ".local/share"), "devin", "credentials.toml")))],
  ["acp-kimi", "kimi", async () => (await macKimiLogin()) !== null],
  // agy keeps its sign-in in the Keychain, so ask agy: signed out, `agy models` fails with "Please sign in".
  ["acp-antigravity", "agy", async () => {
    const agy = findCliExecutable("agy");
    return agy !== null && await execPortableFile(agy, ["models"], { timeoutMs: 15_000, env: { ...process.env, ...AGY_NO_AUTO_UPDATE } }).then(() => true, () => false);
  }],
  ["acp-agent-zero", "a0", async () => (await macAgentZeroLogin()) !== null],
  // Droid keeps its sign-in encrypted in ~/.factory (unlocked through the Keychain on macOS); an API key may live only in the login shell.
  ["acp-droid", "droid", async () => Boolean(process.env.FACTORY_API_KEY || (await macVariables()).FACTORY_API_KEY)
    || (await Promise.all(["auth.v2.loginkeychain", "auth.v2.file"].map((file) => read(join(homedir(), ".factory", file))))).some((text) => text.trim() !== "")],
  // fx keeps its key and sign-ins in ~/.fx; a Gateway key may live only in the login shell.
  ["acp-fx", "fx", async () => {
    const fx = join(homedir(), ".fx");
    if ((await read(join(fx, "api-key"))).trim()) return true;
    const logins = await Promise.all(["credentials.json", "chatgpt-auth.json", "grok-auth.json"].map((file) => read(join(fx, file))));
    return logins.some((text) => hasSecret(parse(text))) || Boolean(process.env.AI_GATEWAY_API_KEY || (await macVariables()).AI_GATEWAY_API_KEY);
  }],
];

export async function macSignedInAgents(): Promise<string[]> {
  const found = await Promise.all(AGENTS.map(async ([id, cli, signedIn]) => findCliExecutable(cli) && await signedIn().catch(() => false) ? id : null));
  return found.filter(id => id !== null);
}

/** Supported agent CLIs found on PATH, without reading fallback folders or auth files (used for onboarding telemetry). */
export function macInstalledAgents(): string[] {
  const primary = (["claude", "codex"] as const).filter((cli) => Boolean(findCliOnPath(cli)));
  const extra = AGENTS.filter(([, cli]) => Boolean(findCliOnPath(cli))).map(([id]) => id);
  return [...primary, ...extra];
}
