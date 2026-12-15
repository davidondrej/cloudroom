// The app's real sign-in (account.ts) against sandbox-host: browser password page, callback, redeem, saved connection.
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cloudroomAccount } from "../../server/src/services/cloudroom/account.js";
import {
  createTestAppHarness,
  type TestAppHarness,
} from "../../server/test/helpers/test-app.js";
import { desktopCall, PASSWORD, startHost, type TestHost } from "./helpers.js";

const VM = { url: "http://127.0.0.1:1", token: "x".repeat(32) };

let host: TestHost;
let harness: TestAppHarness | undefined;

beforeEach(async () => {
  host = await startHost({ vm: VM });
});
afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
  await host.stop();
});

/** Acts as the browser: GET the page, POST the password, return the redirect. */
async function submitPassword(signInUrl: URL, password: string) {
  const pageResponse = await fetch(signInUrl);
  expect(pageResponse.status).toBe(200);
  expect(pageResponse.headers.get("cache-control")).toBe("no-store");
  expect(await pageResponse.text()).toContain('type="password"');
  const form = new URLSearchParams({
    callback: signInUrl.searchParams.get("callback")!,
    state: signInUrl.searchParams.get("state")!,
    challenge: signInUrl.searchParams.get("challenge")!,
    password,
  });
  return fetch(new URL("/desktop", host.url), {
    method: "POST",
    body: form,
    redirect: "manual",
  });
}

it("signs the app in and saves the account, the VM connection and the sandbox token", async () => {
  harness = await createTestAppHarness();
  const { url } = await cloudroomAccount(harness.deps).signIn({
    websiteUrl: host.url,
  });
  const signInUrl = new URL(url);
  expect(signInUrl.origin).toBe(host.url);
  expect(signInUrl.pathname).toBe("/desktop");

  const posted = await submitPassword(signInUrl, PASSWORD);
  expect(posted.status).toBe(302);
  const location = new URL(posted.headers.get("location")!);
  expect(
    location.href.startsWith(signInUrl.searchParams.get("callback")!),
  ).toBe(true);
  expect(location.searchParams.get("state")).toBe(
    signInUrl.searchParams.get("state"),
  );

  const callback = await fetch(location);
  expect(callback.status).toBe(200);
  expect(await callback.text()).toContain("signed in");

  const saved = JSON.parse(
    await readFile(join(harness.deps.config.dataDir, "cloudroom.json"), "utf8"),
  );
  expect(saved.account).toEqual({
    id: host.account.id,
    email: "owner@example.invalid",
  });
  expect(saved.sandboxToken).toBe(host.account.sandboxToken);
  expect(saved.url).toBe(VM.url);
  expect(saved.token).toBe(VM.token);
  expect(saved.websiteUrl).toBe(host.url);
});

it("refuses a wrong password and a second redeem of the same code", async () => {
  const verifier = randomBytes(32).toString("hex");
  const challenge = createHash("sha256").update(verifier).digest("hex");
  const signInUrl = new URL("/desktop", host.url);
  signInUrl.search = new URLSearchParams({
    callback: "http://127.0.0.1:9/cloudroom/return",
    state: "a".repeat(64),
    challenge,
  }).toString();

  const wrong = await submitPassword(signInUrl, "not-the-password");
  expect(wrong.status).toBe(401);
  expect(await wrong.text()).toContain("Wrong password.");

  const posted = await submitPassword(signInUrl, PASSWORD);
  expect(posted.status).toBe(302);
  const code = new URL(posted.headers.get("location")!).searchParams.get(
    "code",
  )!;
  const redeem = () =>
    fetch(`${host.url}/api/desktop/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, verifier }),
    });
  const first = await redeem();
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    account: { id: host.account.id },
    connection: VM,
    sandboxes: { token: host.account.sandboxToken },
  });
  const second = await redeem();
  expect(second.status).toBe(401);
  expect(await second.json()).toEqual({
    error: "Sign-in expired or was already used.",
  });
});

it("rejects a sign-in link that does not come from the app", async () => {
  const bad = new URL("/desktop", host.url);
  bad.search = new URLSearchParams({
    callback: "https://attacker.invalid/cloudroom/return",
    state: "a".repeat(64),
    challenge: "b".repeat(64),
  }).toString();
  expect((await fetch(bad)).status).toBe(400);
});

it("rotates the sandbox token on sign-out", async () => {
  const old = host.account.sandboxToken;
  const out = await desktopCall(host, "sign-out");
  expect(out.status).toBe(200);
  expect(await out.json()).toEqual({ ok: true });
  expect(host.account.sandboxToken).not.toBe(old);
  const refused = await desktopCall(host, "sandboxes", { action: "mode" }, old);
  expect(refused.status).toBe(401);
  expect(await refused.json()).toMatchObject({ code: "desktop_signed_out" });
});
