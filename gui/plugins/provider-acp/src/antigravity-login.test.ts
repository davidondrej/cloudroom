import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityLogin, antigravityExecutable } from "./antigravity-login.js";

const FAKE_AGY = join(dirname(fileURLToPath(import.meta.url)), "fake-agy.mjs");

let dir: string;
let loginFile: string;
let envFile: string;
let login: AntigravityLogin;
let stopped: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "antigravity-login-test-"));
  loginFile = join(dir, "login");
  envFile = join(dir, "env");
  vi.stubEnv("FAKE_AGY_LOGIN_FILE", loginFile);
  vi.stubEnv("FAKE_AGY_ENV_FILE", envFile);
  vi.stubEnv("SSH_CONNECTION", undefined);
  stopped = 0;
  login = new AntigravityLogin(
    () => {
      stopped += 1;
    },
    () => FAKE_AGY,
  );
});

afterEach(() => {
  login.stop();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function outcome(requestId: string) {
  return vi.waitUntil(async () => {
    const next = await login.run({ action: "status", requestId });
    return next.state !== "connecting" ? next : false;
  });
}

describe("Antigravity sign-in on this machine", () => {
  it("signs in with Google's link and a pasted code, then signs out", async () => {
    expect(await login.run({ action: "status" })).toMatchObject({
      state: "missing",
    });

    const waiting = await login.run({ action: "login", requestId: "first" });
    expect(waiting).toMatchObject({ state: "waiting", login_id: "first" });
    expect(new URL(waiting.verification_url!).searchParams.get("state")).toBe("fake-state");
    expect(readFileSync(envFile, "utf8")).toBe("");

    expect(
      await login.run({
        action: "complete",
        requestId: "first",
        code: " good-code \n",
      }),
    ).toMatchObject({ state: "connecting", login_id: "first" });
    expect(await outcome("first")).toMatchObject({ state: "connected" });
    expect(existsSync(loginFile)).toBe(true);
    expect(await login.run({ action: "status" })).toMatchObject({
      state: "connected",
    });

    expect(await login.run({ action: "logout" })).toMatchObject({
      state: "missing",
    });
    expect(existsSync(loginFile)).toBe(false);
  });

  it("reports a refused code and lets the sign-in start again", async () => {
    await login.run({ action: "login", requestId: "first" });
    expect(
      await login.run({ action: "complete", requestId: "first", code: "bad" }),
    ).toMatchObject({ state: "connecting" });
    expect(await outcome("first")).toEqual({
      state: "error",
      message: "Google did not accept that code. Start the sign-in again.",
      login_id: null,
      verification_url: null,
    });

    const again = await login.run({ action: "login", requestId: "second" });
    expect(again).toMatchObject({ state: "waiting", login_id: "second" });
  });

  it("checks the native login even when the exchange exits successfully", async () => {
    await login.run({ action: "login", requestId: "unsaved" });
    await login.run({ action: "complete", requestId: "unsaved", code: "unsaved-code" });
    expect(await outcome("unsaved")).toMatchObject({ state: "error" });
    expect(await login.run({ action: "status" })).toMatchObject({ state: "missing" });
  });

  it("ignores a code or a cancel meant for another sign-in", async () => {
    await login.run({ action: "login", requestId: "first" });
    expect(
      await login.run({
        action: "complete",
        requestId: "other",
        code: "good-code",
      }),
    ).toMatchObject({ state: "waiting", login_id: "first" });
    expect(
      await login.run({ action: "cancel", requestId: "other" }),
    ).toMatchObject({ state: "waiting", login_id: "first" });
    expect(existsSync(loginFile)).toBe(false);

    expect(
      await login.run({ action: "cancel", requestId: "first" }),
    ).toMatchObject({ state: "missing" });
    expect(stopped).toBeGreaterThan(0);
  });

  it("does not start a sign-in when already signed in", async () => {
    await login.run({ action: "login", requestId: "first" });
    await login.run({
      action: "complete",
      requestId: "first",
      code: "good-code",
    });
    await outcome("first");
    expect(
      await login.run({ action: "login", requestId: "second" }),
    ).toMatchObject({ state: "connected", login_id: null });
  });

  it("says so when the CLI is not installed", async () => {
    const missing = new AntigravityLogin(
      () => {},
      () => join(dir, "no-such-agy"),
    );
    expect(await missing.run({ action: "status" })).toEqual({
      state: "unavailable",
      message: "Antigravity is not installed on this machine.",
      login_id: null,
      verification_url: null,
    });
  });
});

describe("antigravityExecutable", () => {
  it("finds agy on PATH, then where Google's installer puts it", () => {
    const fromPath = antigravityExecutable(
      { PATH: dirname(FAKE_AGY) },
      join(dir, "home"),
    );
    // No file named `agy` in that folder, and none under the empty home.
    expect(fromPath).toBe("agy");
  });
});
