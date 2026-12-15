// sandbox-host's replies, judged by the app's own SandboxDirectory and its schemas.
import { existsSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { CloudroomError } from "../../server/src/services/cloudroom/client.js";
import { SandboxDirectory } from "../../server/src/services/cloudroom/sandboxes.js";
import { kataMissing } from "../src/config.js";
import { STUBS } from "../src/contract/stubs.js";
import { basic, desktopCall, startHost, type TestHost } from "./helpers.js";

const hosts: TestHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
});

async function host(overrides: Parameters<typeof startHost>[0] = {}) {
  const started = await startHost(overrides);
  hosts.push(started);
  return started;
}

const directoryFor = (target: TestHost, token = target.owner.sandboxToken) =>
  new SandboxDirectory(async () => ({
    website: target.url,
    userId: target.owner.id,
    token,
  }));

it("sends new threads to the VM or to sandboxes, by mode", async () => {
  expect(await directoryFor(await host({ mode: "vm" })).forNewThreads()).toBe(
    false,
  );
  expect(
    await directoryFor(await host({ mode: "sandboxes" })).forNewThreads(),
  ).toBe(true);
});

it("turns off thread listing with a 400 on threads", async () => {
  expect(await directoryFor(await host()).followsThreads()).toBe(false);
});

it("answers a wrong token as signed out", async () => {
  const target = await host();
  const directory = directoryFor(target, "f".repeat(64));
  let refused = "";
  directory.onSignedOut = (token) => {
    refused = token;
  };
  const error = await directory.records("thr_x", "s", 0).catch((e) => e);
  expect(error).toBeInstanceOf(CloudroomError);
  expect(error.code).toBe("desktop_signed_out");
  expect(error.status).toBe(401);
  expect(refused).toBe("f".repeat(64));
});

it("answers login checks in the shapes the app parses", async () => {
  const directory = directoryFor(await host());
  const logins = await directory.logins();
  expect(Object.values(logins).every((value) => value === false)).toBe(true);
  expect(await directory.githubAccount()).toBeNull();
});

it("answers referrals and corner cards in the shapes the app parses", async () => {
  const target = await host();
  expect(await directoryFor(target).referrals("get")).toMatchObject({
    available: false,
    joined: false,
    link: null,
  });
  const corner = await desktopCall(target, "popups", {
    corner: "credits",
    key: "k",
    event: "shown",
  });
  expect(await corner.json()).toEqual({ ok: false });
});

it("answers every stubbed path with JSON, and an unknown path with not_supported", async () => {
  const target = await host();
  for (const path of Object.keys(STUBS)) {
    const response = await desktopCall(target, path, { action: "list" });
    expect(response.status, path).toBe(200);
    expect(response.headers.get("content-type"), path).toBe("application/json");
    await response.json();
  }
  const unknown = await desktopCall(target, "no-such-path");
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toEqual({
    error: "Not supported by sandbox-host",
    code: "not_supported",
  });
});

it("accepts the VM Core token for onboarding and the preview helper only", async () => {
  const vmToken = "v".repeat(40);
  const target = await host({
    vm: { url: "http://127.0.0.1:1", token: vmToken },
  });
  const response = await fetch(`${target.url}/api/desktop/onboarding`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: basic(target.owner.id, vmToken),
    },
    body: JSON.stringify({ connected: true, projectSelected: true }),
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(Date.parse(body.macConnectedAt)).not.toBeNaN();
  expect(Date.parse(body.projectSelectedAt)).not.toBeNaN();
  expect(body.firstMessageAt).toBeNull();
  // The Mac preview helper checks in with the VM token too; its reply only has to be a 2xx.
  const previews = await fetch(`${target.url}/api/desktop/previews`, {
    method: "POST",
    headers: { authorization: basic(target.owner.id, vmToken) },
  });
  expect(previews.status).toBe(200);
  // The VM token opens nothing else.
  const other = await desktopCall(
    target,
    "sandboxes",
    { action: "mode" },
    target.owner,
    vmToken,
  );
  expect(other.status).toBe(401);
});

it("serves health without auth", async () => {
  const target = await host({ driver: "runc" });
  const response = await fetch(`${target.url}/health`);
  expect(await response.json()).toEqual({
    ok: true,
    mode: "vm",
    driver: "runc",
    runtime: "runc",
    kvm: existsSync("/dev/kvm"),
  });
});

it("reports the Kata runtime in health", async () => {
  const target = await host({ driver: "kata", kataRuntime: "kata-test" });
  const response = await fetch(`${target.url}/health`);
  expect(await response.json()).toMatchObject({
    driver: "kata",
    runtime: "kata-test",
  });
});

it("names everything a kata host lacks before it starts", () => {
  const kata = { driver: "kata" as const, kataRuntime: "kata" };
  expect(kataMissing({ ...kata, driver: "runc" }, [], false)).toBeNull();
  expect(kataMissing(kata, ["runc", "kata"], true)).toBeNull();
  expect(kataMissing(kata, ["runc"], true)).toBe(
    'driver "kata" cannot start: Docker has no "kata" runtime (it has: runc). See deploy/kata.md.',
  );
  expect(kataMissing(kata, ["runc", "kata"], false)).toBe(
    'driver "kata" cannot start: /dev/kvm is missing, so this machine cannot run VMs. See deploy/kata.md.',
  );
  expect(kataMissing(kata, [], false)).toBe(
    'driver "kata" cannot start: Docker has no "kata" runtime (it has: none); /dev/kvm is missing, so this machine cannot run VMs. See deploy/kata.md.',
  );
});
