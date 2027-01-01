import { useSyncExternalStore } from "react";
import type { CloudLoginProvider } from "@cloudroom/domain";
import { RoomHttpError, sdk } from "@/lib/net/sdk";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";

/** One Reconnect for an agent Cloud refused, shared by the banner, the thread row, and paused loop cards (no modal).
 *  Plugins ask with `cloudroom:reconnect` (detail: provider) and follow `cloudroom:reconnect-state`. */
export const RECONNECT_EVENT = "cloudroom:reconnect";
export const RECONNECT_STATE_EVENT = "cloudroom:reconnect-state";
/** The agent works in Cloud again; its waiting threads and loops continue by themselves. */
export const CLOUD_LOGIN_FIXED_EVENT = "cloudroom:cloud-login-fixed";

const CONNECT_CODEX_EVENT = "cloudroom:connect-codex";
export function openCodexConnection(threadId?: string) {
  window.dispatchEvent(
    new CustomEvent(CONNECT_CODEX_EVENT, { detail: threadId ?? null }),
  );
}

export function openCursorConnection(threadId?: string) {
  window.dispatchEvent(
    new CustomEvent("cloudroom:connect-cursor", { detail: threadId ?? null }),
  );
}

/** Signs in for a child that failed on its login, then continues by itself: retries a child that never started
 *  (`child`), or asks the parent to run the task again. */
export function openChildSignIn(
  provider: "codex" | "cursor",
  target: { child: string } | { parent: string; label: string },
) {
  window.dispatchEvent(
    new CustomEvent(
      provider === "cursor" ? "cloudroom:connect-cursor" : CONNECT_CODEX_EVENT,
      { detail: target },
    ),
  );
}

export function openTeleportLogin(error: unknown, providerId: string): boolean {
  if (!(error instanceof RoomHttpError) || error.code !== "teleport_login_required") {
    return false;
  }
  if (providerId === "acp-cursor" || providerId === "acp-grok") openCursorConnection();
  else if (providerId === "codex") openCodexConnection();
  else return false;
  return true;
}

/** `code`: the device code OpenAI's page asks for (a cloud VM's sign-in); it is copied when the page opens. */
export type ReconnectState = { waiting: boolean; loginId: string | null; url: string | null; code: string | null; error: string | null };
const IDLE: ReconnectState = { waiting: false, loginId: null, url: null, code: null, error: null };
// Codex's own sign-in on this Mac gives up after 10 minutes.
const POLL_MS = 1_500, GIVE_UP_MS = 10 * 60_000;

const states = new Map<CloudLoginProvider, ReconnectState>();
const generations = new Map<CloudLoginProvider, number>();
const listeners = new Set<() => void>();
function set(provider: CloudLoginProvider, state: ReconnectState): void {
  states.set(provider, state);
  for (const listener of listeners) listener();
  window.dispatchEvent(new CustomEvent(RECONNECT_STATE_EVENT, { detail: { provider, ...state } }));
}

export function useCloudReconnect(provider: CloudLoginProvider): ReconnectState {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => states.get(provider) ?? IDLE,
  );
}

// Each agent's sign-in: the server first copies this Mac's working login; otherwise it starts a browser sign-in.
const SIGN_IN = {
  codex: { start: () => sdk.cloudroom.codexLogin(crypto.randomUUID()), check: () => sdk.cloudroom.codexAuth(), cancel: (id: string) => sdk.cloudroom.cancelCodexLogin(id), name: "ChatGPT" },
  "acp-cursor": { start: () => sdk.cloudroom.cursorLogin(crypto.randomUUID()), check: () => sdk.cloudroom.cursorAuth(), cancel: (id: string) => sdk.cloudroom.cancelCursorLogin(id), name: "Cursor" },
} as const;

export function cancelCloudReconnect(provider: CloudLoginProvider): void {
  if (provider !== "codex" && provider !== "acp-cursor") return;
  const loginId = states.get(provider)?.loginId ?? "mac";
  generations.set(provider, (generations.get(provider) ?? 0) + 1);
  set(provider, IDLE);
  void SIGN_IN[provider].cancel(loginId).catch(() => {});
}

async function reconnect(provider: keyof typeof SIGN_IN): Promise<void> {
  const current = states.get(provider);
  if (current?.waiting) {
    if (current.url) openUrlInExternalBrowser(current.url);
    return;
  }
  const gen = (generations.get(provider) ?? 0) + 1;
  generations.set(provider, gen);
  const signIn = SIGN_IN[provider];
  set(provider, { ...IDLE, waiting: true });
  try {
    let status = await signIn.start();
    if (generations.get(provider) !== gen) return;
    // A device code (a cloud VM) or website-managed browser OAuth (`login_id === "oauth"`): open the page here.
    if (status.state === "waiting" && status.verification_url && (status.user_code || status.login_id === "oauth")) {
      openUrlInExternalBrowser(status.verification_url);
      if (status.user_code) void navigator.clipboard?.writeText(status.user_code).catch(() => {});
    }
    for (const until = Date.now() + GIVE_UP_MS; status.state === "waiting" && Date.now() < until;) {
      set(provider, { waiting: true, loginId: status.login_id, url: status.verification_url, code: status.user_code, error: null });
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (generations.get(provider) !== gen) return;
      status = await signIn.check();
      if (generations.get(provider) !== gen) return;
    }
    if (status.state !== "connected") throw new Error(status.message ?? `${signIn.name} sign-in didn't finish. Try again.`);
    set(provider, IDLE);
    window.dispatchEvent(new CustomEvent(CLOUD_LOGIN_FIXED_EVENT, { detail: provider }));
  } catch (error) {
    if (generations.get(provider) !== gen) return;
    set(provider, { ...IDLE, error: error instanceof Error ? error.message : String(error) });
  }
}

/** `openSettings` handles agents without an inline sign-in here (Claude Code connects in Settings → Agents). */
export function reconnectCloud(provider: CloudLoginProvider, openSettings: () => void): void {
  if (provider === "claude-code" || provider === "acp-antigravity") openSettings();
  else void reconnect(provider);
}

/** Cursor's other way in when this Mac has no Cursor login: a user API key, sent to Cloud and never kept here. */
export async function connectCursorKey(key: string): Promise<void> {
  set("acp-cursor", { ...IDLE, waiting: true });
  try {
    const status = await sdk.cloudroom.cursorApiKey(crypto.randomUUID(), key.trim());
    if (status.state !== "connected") throw new Error(status.message ?? "Cursor didn't accept this API key.");
    set("acp-cursor", IDLE);
    window.dispatchEvent(new CustomEvent(CLOUD_LOGIN_FIXED_EVENT, { detail: "acp-cursor" }));
  } catch (error) {
    set("acp-cursor", { ...IDLE, error: error instanceof Error ? error.message : String(error) });
  }
}
