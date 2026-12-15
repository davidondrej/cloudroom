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
import {
  desktopCall,
  MEMBER_EMAIL,
  OWNER_EMAIL,
  PASSWORD,
  startHost,
  type TestHost,
} from "./helpers.js";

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
async function submitPassword(
  signInUrl: URL,
  password: string,
  email = OWNER_EMAIL,
) {
  const pageResponse = await fetch(signInUrl);
  expect(pageResponse.status).toBe(200);
  expect(pageResponse.headers.get("cache-control")).toBe("no-store");
  const html = await pageResponse.text();
  expect(html).toContain('type="email"');
  expect(html).toContain('type="password"');
  const form = new URLSearchParams({
    callback: signInUrl.searchParams.get("callback")!,
    state: signInUrl.searchParams.get("state")!,
    challenge: signInUrl.searchParams.get("challenge")!,
    email,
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
    id: host.owner.id,
    email: "owner@example.invalid",
  });
  expect(saved.sandboxToken).toBe(host.owner.sandboxToken);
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
  expect(await wrong.text()).toContain("Wrong email or password.");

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
    account: { id: host.owner.id },
    connection: VM,
    sandboxes: { token: host.owner.sandboxToken },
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

it("rotates only the caller's token on sign-out", async () => {
  const old = host.owner.sandboxToken;
  const memberToken = host.member.sandboxToken;
  const memberOut = await desktopCall(host, "sign-out", {}, host.member);
  expect(memberOut.status).toBe(200);
  expect(host.member.sandboxToken).not.toBe(memberToken);
  expect(host.owner.sandboxToken).toBe(old);
  expect(
    (await desktopCall(host, "sandboxes", { action: "mode" })).status,
  ).toBe(200);

  const out = await desktopCall(host, "sign-out");
  expect(out.status).toBe(200);
  expect(await out.json()).toEqual({ ok: true });
  expect(host.owner.sandboxToken).not.toBe(old);
  const refused = await desktopCall(
    host,
    "sandboxes",
    { action: "mode" },
    host.owner,
    old,
  );
  expect(refused.status).toBe(401);
  expect(await refused.json()).toMatchObject({ code: "desktop_signed_out" });
});

/** Signs `email` in through the page and redeems the code the way the app does. */
async function signInAs(email: string) {
  const verifier = randomBytes(32).toString("hex");
  const signInUrl = new URL("/desktop", host.url);
  signInUrl.search = new URLSearchParams({
    callback: "http://127.0.0.1:9/cloudroom/return",
    state: "a".repeat(64),
    challenge: createHash("sha256").update(verifier).digest("hex"),
  }).toString();
  const posted = await submitPassword(signInUrl, PASSWORD, email);
  expect(posted.status).toBe(302);
  const code = new URL(posted.headers.get("location")!).searchParams.get(
    "code",
  )!;
  return fetch(`${host.url}/api/desktop/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, verifier }),
  });
}

it("gives each user their own account and token, and only the owner the VM", async () => {
  const owner = await (await signInAs(OWNER_EMAIL)).json();
  const member = await (await signInAs(MEMBER_EMAIL.toUpperCase())).json();
  expect(owner.account).toEqual({ id: host.owner.id, email: OWNER_EMAIL });
  expect(member.account).toEqual({ id: host.member.id, email: MEMBER_EMAIL });
  expect(owner.sandboxes.token).toBe(host.owner.sandboxToken);
  expect(member.sandboxes.token).toBe(host.member.sandboxToken);
  expect(member.sandboxes.token).not.toBe(owner.sandboxes.token);
  expect(owner.connection).toEqual(VM);
  expect(member.connection).toBeUndefined();
});

it("refuses a disabled user at sign-in, at redeem and on desktop calls", async () => {
  expect((await signInAs(MEMBER_EMAIL)).status).toBe(200);
  host.member.disabled = true;
  await host.host.users.update(host.member);
  const signInUrl = new URL("/desktop", host.url);
  signInUrl.search = new URLSearchParams({
    callback: "http://127.0.0.1:9/cloudroom/return",
    state: "a".repeat(64),
    challenge: "b".repeat(64),
  }).toString();
  expect((await submitPassword(signInUrl, PASSWORD, MEMBER_EMAIL)).status).toBe(
    401,
  );
  const refused = await desktopCall(
    host,
    "sandboxes",
    { action: "mode" },
    host.member,
  );
  expect(refused.status).toBe(401);
  expect(await refused.json()).toMatchObject({ code: "desktop_signed_out" });
});

it("refuses a code redeemed after its user was disabled", async () => {
  const verifier = randomBytes(32).toString("hex");
  const code = host.host.codes.issue(
    createHash("sha256").update(verifier).digest("hex"),
    host.member.id,
  );
  host.member.disabled = true;
  const response = await fetch(`${host.url}/api/desktop/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, verifier }),
  });
  expect(response.status).toBe(401);
});
