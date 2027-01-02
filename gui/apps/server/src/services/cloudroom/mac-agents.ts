import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execPortableFile, findCliExecutable, findCliOnPath, hermesHome, killPortableProcess, spawnPortableProcess } from "@cloudroom/process-utils";
import { AGY_NO_AUTO_UPDATE } from "@cloudroom/process-utils/antigravity-status";
import { stripLocalHermesConfigYaml } from "@cloudroom/process-utils/local-models";
import { stripCloudroomYamlProvider } from "@cloudroom/process-utils/cloudroom-inference";
import { HERMES_CONFIG_KEY, macA0liteLogin, macAgentZeroLogin, macCursorLogin, macKimiLogin, macOmpLogin, macOpenclawLogin, macOpencodeLogin, macVariables } from "./sandboxes.js";

const read = (path: string) => readFile(path, "utf8").catch(() => "");
const parse = (text: string | null): unknown => { try { return text ? JSON.parse(text) : null; } catch { return null; } };
const dir = (variable: string, fallback: string) => process.env[variable] || join(homedir(), fallback);
const hasSecret = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(hasSecret)
    : value !== null && typeof value === "object" && Object.entries(value).some(([name, entry]) =>
      typeof entry === "string" ? /(key|token|access|refresh|secret)$/i.test(name) && entry.trim() !== "" : hasSecret(entry));
const setsSecret = (text: string) => /^[ \t]*(export[ \t]+)?[\w.-]*(key|token|secret)[ \t]*=[ \t]*["']?[^\s"'#]/im.test(text);

export const macGrokSignedIn = async () => hasSecret(parse(await read(join(dir("GROK_HOME", ".grok"), "auth.json"))));

const AGENTS: [id: string, cli: string, signedIn: () => Promise<boolean>][] = [
  ["pi", "pi", async () => hasSecret(parse(await read(join(dir("PI_CODING_AGENT_DIR", ".pi/agent"), "auth.json"))))],
  ["acp-opencode", "opencode", async () => hasSecret(parse(await macOpencodeLogin()))],
  ["acp-cursor", "cursor-agent", async () => Boolean(process.env.CURSOR_API_KEY) || (await macCursorLogin()) !== null],
  ["acp-hermes-agent", "hermes", async () => {
    const home = hermesHome();
    return hasSecret(parse(await read(join(home, "auth.json")))) || setsSecret(await read(join(home, ".env"))) || HERMES_CONFIG_KEY.test(stripCloudroomYamlProvider(stripLocalHermesConfigYaml(await read(join(home, "config.yaml")))));
  }],
  ["acp-openclaw", "openclaw", async () => (await macOpenclawLogin()) !== null],
  ["acp-grok", "grok", async () => Boolean(process.env.CURSOR_API_KEY) || await macGrokSignedIn()],
  ["acp-devin", "devin", async () => setsSecret(await read(join(dir("XDG_DATA_HOME", ".local/share"), "devin", "credentials.toml")))],
  ["acp-kimi", "kimi", async () => (await macKimiLogin()) !== null],
  // agy keeps its sign-in in the Keychain, so ask agy: signed out, `agy models` fails with "Please sign in".
  ["acp-antigravity", "agy", async () => {
    const agy = findCliExecutable("agy");
    return agy !== null && await execPortableFile(agy, ["models"], { timeoutMs: 15_000, env: { ...process.env, ...AGY_NO_AUTO_UPDATE } }).then(() => true, () => false);
  }],
  ["acp-agent-zero", "a0", async () => (await macAgentZeroLogin()) !== null],
  ["acp-omp", "omp", async () => (await macOmpLogin()) !== null],
  ["acp-a0lite", "a0lite", async () => (await macA0liteLogin()) !== null],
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

/** The Hermes sign-in still open. A new one ends it, so a closed browser tab never blocks the next try. */
let signingIn: ReturnType<typeof spawnPortableProcess> | undefined;

/** Signs Hermes in on this computer with Hermes's own command: the provider's browser sign-in (Hermes opens the page),
 *  or a pasted API key. Returns once Hermes has saved it. */
export async function macHermesSignIn(provider: string, apiKey?: string): Promise<void> {
  const hermes = findCliExecutable("hermes");
  if (!hermes) throw new Error("Hermes isn't installed on this computer.");
  const args = ["auth", "add", provider, "--type", ...(apiKey ? ["api-key", `--api-key=${apiKey}`] : ["oauth"])];
  // By default ChatGPT asks for a code that Hermes prints, which nobody sees here.
  if (provider === "openai-codex" && !apiKey) args.push("--browser");
  if (signingIn) await killPortableProcess(signingIn, "SIGTERM");
  // No input is attached: Hermes's "Import these credentials? [Y/n]" takes its default instead of waiting for 10 minutes.
  const child = signingIn = spawnPortableProcess({ command: hermes, args, stdio: ["ignore", "pipe", "pipe"], timeout: 10 * 60_000, windowsHide: true });
  let output = "";
  const portBusy = () => /Port \d+ is already in use/.test(output);
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    // Hermes would go on with that printed code.
    if (portBusy()) void killPortableProcess(child, "SIGTERM");
  });
  const code = await new Promise<number | null>((resolve) => { child.on("error", () => resolve(null)); child.on("exit", resolve); });
  if (signingIn === child) signingIn = undefined;
  if (code === 0) return;
  if (portBusy()) throw new Error("Another ChatGPT sign-in is still open. Finish or close it, then try again.");
  // Hermes's last line says why, without the key.
  const said = output.trim().split("\n").at(-1)?.trim().replaceAll(apiKey || "\0", "your key").replace(/[.:]+$/, "");
  throw new Error(`Hermes sign-in didn't finish${said ? `: ${said}` : ""}. Try again.`);
}

/** Supported agent CLIs found on PATH, without reading fallback folders or auth files (used for onboarding telemetry). */
export function macInstalledAgents(): string[] {
  const primary = (["claude", "codex"] as const).filter((cli) => Boolean(findCliOnPath(cli)));
  const extra = AGENTS.filter(([, cli]) => Boolean(findCliOnPath(cli))).map(([id]) => id);
  return [...primary, ...extra];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

/** True when ~/.hermes/auth.json holds a Nous Portal OAuth token (single-use refresh tokens revoke if shared). */
export function hermesAuthUsesNousOAuth(auth: unknown): boolean {
  if (!isRecord(auth)) return false;
  const providers = isRecord(auth.providers) ? auth.providers : null;
  const nous = providers && isRecord(providers.nous) ? providers.nous : null;
  if (nous && nonEmpty(nous.refresh_token)) return true;
  const pool = isRecord(auth.credential_pool) && Array.isArray(auth.credential_pool.nous) ? auth.credential_pool.nous : [];
  return pool.some((entry) => isRecord(entry) && entry.auth_type === "oauth" && (nonEmpty(entry.refresh_token) || nonEmpty(entry.access_token)));
}

/** Non-blocking warnings for synced Cloud logins on this computer (keyed by provider ID). */
export async function macAgentWarnings(): Promise<Record<string, string>> {
  const warnings: Record<string, string> = {};
  const auth = parse(await read(join(hermesHome(), "auth.json")));
  if (hermesAuthUsesNousOAuth(auth)) {
    warnings["acp-hermes-agent"] =
      "Hermes uses Nous Portal OAuth, whose single-use refresh tokens can revoke when shared between this computer and Cloud. Add a provider API key (e.g. OpenRouter or Anthropic) in Settings → Cloud environment for reliable Cloud runs.";
  }
  return warnings;
}
