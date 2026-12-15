import { COMPUTER } from "@cloudroom/domain/computer-name";
import {
  connectCredentialSchema,
  deriveConnectBaseUrl,
} from "@cloudroom/connect-client";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import type { ConnectTunnel } from "./tunnel.js";

const ACCOUNT_KV_KEY = "relay-account";
// A signed-out key the relay hasn't retired yet, because this Mac was offline.
const RETIRE_KV_KEY = "relay-retire";
const CHECK_INTERVAL_MS = 60_000;

export class PhoneRelay {
  signedIn = false;
  error: string | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private checking: Promise<void> | null = null;

  constructor(
    private readonly room: Pick<RoomPluginApi, "sdk" | "storage" | "log">,
    private readonly tunnel: ConnectTunnel,
    private readonly onChange: () => void,
    private readonly isEnabled: () => boolean = () => true,
  ) {}

  async start(): Promise<void> {
    await this.tunnel.start(this.isEnabled());
    await this.check();
    this.timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.tunnel.stop();
  }

  async setEnabled(enabled: boolean): Promise<void> {
    // Stop the local tunnel immediately when turning off so a storage error can never leave it connected.
    if (!enabled) this.tunnel.stop();
    // Wait for any in-flight reconcile so a toggle never gets lost behind it.
    await this.checking?.catch(() => {});
    // Idempotent: disabling retires any credential; enabling registers only when no credential is active.
    await this.check(false);
  }

  check(force = false): Promise<void> {
    this.checking ??= this.reconcile(force)
      .then(() => {
        this.error = null;
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (message !== this.error)
          this.room.log.warn(
            `Cloudroom Connect registration failed: ${message}`,
          );
        this.error = message;
      })
      .finally(() => {
        this.checking = null;
        this.onChange();
      });
    return this.checking;
  }

  async signOutPhones(): Promise<{ revoked: number }> {
    const revoke = await this.call("/api/phone-sessions/revoke").then(
      (result) => ({ result: result as { revoked: number } }),
      (error: unknown) => ({ error }),
    );
    // Signed-out phones also stop getting notifications, which can show thread text (ADR 20261119-190200). Also after
    // a failed sign-out, which may have revoked them before it failed, and after the sign-out, so a phone turning
    // notifications on meanwhile is dropped too.
    const forgot = await Promise.resolve()
      .then(() => this.room.sdk.cloudroom.phonePush({ action: "forget" }))
      .then(
        () => true,
        () => false,
      );
    if ("error" in revoke) throw revoke.error;
    if (!forgot)
      throw new Error(
        "Phones are signed out, but their notifications could not be turned off. Try again.",
      );
    return revoke.result;
  }

  listSessions(): Promise<{ sessions: unknown }> {
    return this.call("/api/phone-sessions/list") as Promise<{ sessions: unknown }>;
  }

  revokeSession(sessionId: string): Promise<{ revoked: boolean }> {
    return this.call("/api/phone-sessions/revoke-one", { sessionId }) as Promise<{ revoked: boolean }>;
  }

  private async reconcile(force: boolean): Promise<void> {
    await this.retirePending();
    if (!this.isEnabled()) {
      const existing = this.tunnel.getCredential();
      if (existing !== null) await this.retire(existing);
      return;
    }
    const { accountId, blocked } = await this.room.sdk.cloudroom.connectAccount();
    this.signedIn = accountId !== null;
    if (accountId === null) {
      const signedOut = this.tunnel.getCredential();
      if (signedOut !== null) await this.retire(signedOut);
      if (blocked) throw new Error(blocked);
      return;
    }
    const registeredFor =
      await this.room.storage.kv.get<string>(ACCOUNT_KV_KEY);
    if (
      !force &&
      registeredFor === accountId &&
      this.tunnel.getCredential() !== null
    ) {
      return;
    }
    // Another account's key goes first, so that account's phones lose this Mac even if registering fails.
    const previous =
      registeredFor !== accountId ? this.tunnel.getCredential() : null;
    if (previous !== null) await this.retire(previous);
    const registration = await this.room.sdk.cloudroom.connectRegister();
    const credential = {
      serverUrl: registration.serverUrl,
      handle: registration.handle,
      credential: registration.credential,
    };
    if (!this.isEnabled()) {
      // Turned off while registration was in flight: retire the new key instead of opening a tunnel.
      await this.retire(credential);
      return;
    }
    await this.room.storage.kv.set(ACCOUNT_KV_KEY, registration.accountId);
    await this.tunnel.useCredential(credential);
  }

  /** Retires the key on the relay too, so no saved copy can still reach the account's other Macs. */
  private async retire(credential: NonNullable<ReturnType<ConnectTunnel["getCredential"]>>): Promise<void> {
    this.tunnel.stop();
    try {
      await this.room.storage.kv.set(RETIRE_KV_KEY, credential);
    } finally {
      await this.tunnel.forget();
    }
    await this.retirePending();
  }

  /** Offline or rate-limited, the key stays saved and the next check retries until the relay confirms retirement or invalidation. */
  private async retirePending(): Promise<void> {
    const saved = connectCredentialSchema.safeParse(
      await this.room.storage.kv.get<unknown>(RETIRE_KV_KEY),
    );
    if (!saved.success) return;
    const response = await fetch(new URL("/api/unregister", deriveConnectBaseUrl(saved.data.serverUrl)), {
      method: "POST",
      headers: { authorization: `Bearer ${saved.data.credential}` },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    const done =
      response !== null &&
      (response.ok ||
        response.status === 401 ||
        response.status === 403 ||
        response.status === 404);
    if (done) await this.room.storage.kv.delete(RETIRE_KV_KEY);
  }

  async call(path: string, body?: unknown): Promise<unknown> {
    if (!this.isEnabled()) {
      throw new Error("Remote access is turned off in Settings → Cloudroom Connect.");
    }
    const credential = this.tunnel.getCredential();
    if (credential === null) {
      throw new Error(
        this.signedIn
          ? "Cloudroom Connect is still setting up. Try again in a moment."
          : "Sign in to Cloudroom to use it on your phone.",
      );
    }
    const response = await fetch(
      new URL(path, deriveConnectBaseUrl(credential.serverUrl)),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential.credential}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (response.status === 401) {
      void this.check(true);
      throw new Error(
        `Cloudroom Connect is setting up this ${COMPUTER} again. Try again in a moment.`,
      );
    }
    if (!response.ok) {
      // The Connect worker's addMachine (apps/connect/src/worker.ts) answers 409 only for
      // { error: "machine_limit" }, so the status alone tells us; reading the body could stall.
      if (response.status === 409 && path === "/api/machines") {
        throw new Error(
          `This ${COMPUTER} reached the Cloudroom Connect machine limit. Remove Connect machines you no longer use in Settings → Machines; if none are listed or this keeps happening, contact support.`,
        );
      }
      throw new Error(`Cloudroom Connect returned HTTP ${response.status}.`);
    }
    return response.json();
  }
}
