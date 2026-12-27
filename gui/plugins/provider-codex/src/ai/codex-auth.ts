import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { JsonValue } from "@cloudroom/plugin-sdk";
import {
  jsonValueSchema,
  type JsonObject,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { resolveCodexHome } from "../codex-home.js";
import { AiServiceFailure } from "./failure.js";

const AUTH_FILENAME = "auth.json";
const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
const OPENAI_PROFILE_CLAIM = "https://api.openai.com/profile";
const SIGN_IN_HINT = "Connect Codex in Settings → Agents → Harness.";

export interface CodexChatGptAuthCredentials {
  type: "chatgpt";
  accessToken: string;
  accountId: string;
  accountEmail: string | null;
  expired: boolean;
  /** True when a refresh token exists so Codex CLI can renew on its next call; never refreshed here. */
  canRenew: boolean;
  isFedrampAccount: boolean;
}

export interface CodexOpenAiApiKeyCredentials {
  type: "apiKey";
  apiKey: string;
}

export type CodexAuthCredentials =
  | CodexChatGptAuthCredentials
  | CodexOpenAiApiKeyCredentials;

export type CodexAuthUnusableReason =
  | "not_object"
  | "api_key"
  | "access_token"
  | "account_id";

export type CodexAuthFile =
  | { state: "missing"; authPath: string }
  | { state: "unreadable"; authPath: string; error: Error }
  | { state: "malformed"; authPath: string; error: Error }
  | { state: "unusable"; authPath: string; reason: CodexAuthUnusableReason }
  | { state: "ok"; authPath: string; credentials: CodexAuthCredentials };

export function toJsonObject(value: JsonValue | undefined): JsonObject | null {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return null;
  }
  return value;
}

export function parseJsonValue(raw: string): JsonValue {
  return jsonValueSchema.parse(JSON.parse(raw));
}

function asNonEmptyString(value: JsonValue | undefined): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function decodeJwtPayload(jwt: string): JsonObject | null {
  const segments = jwt.split(".");
  if (segments.length !== 3 || !segments[1]) return null;
  try {
    const json = Buffer.from(segments[1], "base64url").toString("utf8");
    return toJsonObject(parseJsonValue(json));
  } catch {
    return null;
  }
}

function readEmailFromJwt(jwt: string): string | null {
  const payload = decodeJwtPayload(jwt);
  if (!payload) return null;
  const profile = toJsonObject(payload[OPENAI_PROFILE_CLAIM]);
  return asNonEmptyString(payload.email) ?? asNonEmptyString(profile?.email);
}

function isJwtExpired(jwt: string): boolean {
  const exp = decodeJwtPayload(jwt)?.exp;
  return typeof exp === "number" && Date.now() >= exp * 1000;
}

function readAuthClaims(jwt: string): JsonObject | null {
  return toJsonObject(decodeJwtPayload(jwt)?.[OPENAI_AUTH_CLAIM]);
}

function inspectAuthPayload(
  value: JsonValue,
):
  | { state: "unusable"; reason: CodexAuthUnusableReason }
  | { state: "ok"; credentials: CodexAuthCredentials } {
  const root = toJsonObject(value);
  if (!root) return { state: "unusable", reason: "not_object" };

  const mode = asNonEmptyString(root.auth_mode);
  const apiKey = asNonEmptyString(root.OPENAI_API_KEY);
  const wantsApiKey =
    mode === "apikey" ||
    mode === "apiKey" ||
    (mode === null && apiKey !== null);

  if (wantsApiKey) {
    return apiKey === null
      ? { state: "unusable", reason: "api_key" }
      : { state: "ok", credentials: { type: "apiKey", apiKey } };
  }

  const tokens = toJsonObject(root.tokens);
  const accessToken = asNonEmptyString(tokens?.access_token);
  if (!tokens || !accessToken) {
    return { state: "unusable", reason: "access_token" };
  }

  const accessClaims = readAuthClaims(accessToken);
  const idTokenStr = asNonEmptyString(tokens.id_token);
  const idClaims =
    idTokenStr === null
      ? toJsonObject(tokens.id_token)
      : readAuthClaims(idTokenStr);

  const accountId =
    asNonEmptyString(tokens.account_id) ??
    asNonEmptyString(accessClaims?.chatgpt_account_id) ??
    asNonEmptyString(idClaims?.chatgpt_account_id);

  if (!accountId) {
    return { state: "unusable", reason: "account_id" };
  }

  return {
    state: "ok",
    credentials: {
      type: "chatgpt",
      accessToken,
      accountId,
      accountEmail:
        readEmailFromJwt(accessToken) ??
        (idTokenStr ? readEmailFromJwt(idTokenStr) : null),
      expired: isJwtExpired(accessToken),
      canRenew: asNonEmptyString(tokens.refresh_token) !== null,
      isFedrampAccount:
        accessClaims?.chatgpt_account_is_fedramp === true ||
        idClaims?.chatgpt_account_is_fedramp === true,
    },
  };
}

export async function readCodexAuthFile(): Promise<CodexAuthFile> {
  const authPath = path.join(
    resolveCodexHome(os.homedir(), process.env),
    AUTH_FILENAME,
  );
  let raw: string;
  try {
    raw = await fs.readFile(authPath, "utf8");
  } catch (err) {
    const code =
      err instanceof Error && "code" in err && typeof err.code === "string"
        ? err.code
        : null;
    if (code === "ENOENT") return { state: "missing", authPath };
    return {
      state: "unreadable",
      authPath,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }

  let parsed: JsonValue;
  try {
    parsed = parseJsonValue(raw);
  } catch (err) {
    return {
      state: "malformed",
      authPath,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }

  return { ...inspectAuthPayload(parsed), authPath };
}

function formatUnusableAuthMessage(
  reason: CodexAuthUnusableReason,
  authPath: string,
): string {
  switch (reason) {
    case "not_object":
      return `Codex auth file at ${authPath} is not valid JSON. ${SIGN_IN_HINT}`;
    case "api_key":
      return `Codex auth file at ${authPath} does not contain a usable API key. ${SIGN_IN_HINT}`;
    case "access_token":
      return `Codex auth file at ${authPath} does not contain a usable access token. ${SIGN_IN_HINT}`;
    case "account_id":
      return `Codex auth tokens do not include a ChatGPT account id. ${SIGN_IN_HINT}`;
  }
}

// Codex reads this key only at the top level of config.toml.
const KEYRING_STORE =
  /^\s*(["']?)cli_auth_credentials_store\1\s*=\s*(["'])(keyring|auto)\2/m;

/** config.toml keeps the login in the Keychain, so Codex writes no auth.json
 *  (#114). Never reads the Keychain: that pops up a macOS password prompt. */
async function keychainHint(authPath: string): Promise<string | null> {
  const config = path.join(path.dirname(authPath), "config.toml");
  const toml = await fs.readFile(config, "utf8").catch(() => "");
  if (!KEYRING_STORE.test(toml.split(/^\s*\[/m)[0] ?? "")) return null;
  const store = process.platform === "darwin" ? "Keychain" : "system keyring";
  return `Codex keeps its login in the ${store}, where Cloudroom can't read it. Set \`cli_auth_credentials_store = "file"\` in ${config}. ${SIGN_IN_HINT}`;
}

export async function readCodexAuthCredentials(): Promise<CodexAuthCredentials> {
  const loaded = await readCodexAuthFile();
  switch (loaded.state) {
    case "ok":
      return loaded.credentials;
    case "missing":
    case "unreadable": {
      const hint =
        loaded.state === "missing" ? await keychainHint(loaded.authPath) : null;
      throw new AiServiceFailure(
        "auth_required",
        "codex_auth_missing",
        hint ??
          `Codex auth file not found at ${loaded.authPath}. ${SIGN_IN_HINT}`,
      );
    }
    case "malformed":
      throw new AiServiceFailure(
        "auth_required",
        "codex_auth_invalid",
        formatUnusableAuthMessage("not_object", loaded.authPath),
      );
    case "unusable":
      throw new AiServiceFailure(
        "auth_required",
        "codex_auth_invalid",
        formatUnusableAuthMessage(loaded.reason, loaded.authPath),
      );
  }
}
