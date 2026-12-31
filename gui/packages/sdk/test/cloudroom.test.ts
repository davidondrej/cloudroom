import { expect, it } from "vitest";
import { createRoomSdk } from "../src/core.js";
import { createHttpTransport } from "../src/transport-http.js";

it("exposes account status, sign-in, cancellation and local logout over the same API", async () => {
  const calls: { path: string; method: string; body: unknown }[] = [];
  const sdk = createRoomSdk({ transport: createHttpTransport({ runtime: "node", baseUrl: "http://localhost:1234", fetch: async (input, init) => {
    calls.push({ path: new URL(String(input)).pathname, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    return Response.json(calls.length === 1 ? { account: null, ready: false } : calls.length === 2 ? { url: "https://www.cloudroom.dev/desktop" } : { ok: true });
  } }) });
  expect(await sdk.cloudroom.status()).toEqual({ account: null, ready: false });
  expect(await sdk.cloudroom.signIn()).toEqual({ url: "https://www.cloudroom.dev/desktop" });
  await sdk.cloudroom.cancel(); await sdk.cloudroom.logout();
  await sdk.cloudroom.retryStart("thread");
  await sdk.cloudroom.threadWorkspace("thread");
  await sdk.cloudroom.cursorAuth();
  await sdk.cloudroom.cursorLogin("cursor-login");
  await sdk.cloudroom.cancelCursorLogin("cursor-login");
  await sdk.cloudroom.cursorApiKey("cursor-key", "synthetic-key");
  expect(calls).toEqual([
    { path: "/api/v1/cloudroom/account", method: "GET", body: null },
    { path: "/api/v1/cloudroom/account/sign-in", method: "POST", body: {} },
    { path: "/api/v1/cloudroom/account/cancel", method: "POST", body: {} },
    { path: "/api/v1/cloudroom/account/logout", method: "POST", body: {} },
    { path: "/api/v1/cloudroom/threads/thread/retry-start", method: "POST", body: {} },
    { path: "/api/v1/cloudroom/threads/thread/workspace", method: "GET", body: null },
    { path: "/api/v1/cloudroom/account/cursor", method: "GET", body: null },
    { path: "/api/v1/cloudroom/account/cursor/login", method: "POST", body: { requestId: "cursor-login" } },
    { path: "/api/v1/cloudroom/account/cursor/cancel", method: "POST", body: { requestId: "cursor-login" } },
    { path: "/api/v1/cloudroom/account/cursor/key", method: "POST", body: { requestId: "cursor-key", apiKey: "synthetic-key" } },
  ]);
});

it("marks a skill settings write as local-only so an older server cannot accept it as an upload", async () => {
  const calls: { path: string; body: unknown }[] = [];
  const local = { auto: false, skills: [], issue: null, localOnly: true };
  const sdk = createRoomSdk({ transport: createHttpTransport({ runtime: "node", baseUrl: "http://localhost:1234", fetch: async (input, init) => {
    calls.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
    return Response.json(local);
  } }) });
  expect(await sdk.cloudroom.setCloudSkills({ names: ["fixture"], cloud: false })).toEqual(local);
  expect(await sdk.cloudroom.setCloudSkills({ auto: false })).toEqual(local);
  expect(calls).toEqual([
    { path: "/api/v1/cloudroom/account/skills", body: { names: ["fixture"], cloud: false, localOnly: true } },
    { path: "/api/v1/cloudroom/account/skills", body: { auto: false, localOnly: true } },
  ]);
});

it("carries the displayed environment revision and falls back only to a verified status", async () => {
  const calls: [string, string | null][] = [];
  let current: string | null = "b".repeat(64);
  const sdk = createRoomSdk({ transport: createHttpTransport({
    runtime: "node", baseUrl: "http://localhost:1234", fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      calls.push([path, new Headers(init?.headers).get("x-bapx-environment-revision")]);
      return path.endsWith("/account")
        ? Response.json({ environmentRevision: current })
        : Response.json({ variables: [], setup: "", mcp: [], repoSync: [] });
    },
  }) });
  const shown = "a".repeat(64);
  await sdk.cloudroom.updateEnvironment({ action: "setup", setup: "# benign" }, shown);
  await sdk.cloudroom.importMacVariables(["FIXTURE"], shown);
  await sdk.cloudroom.environment();
  current = null;
  await expect(sdk.cloudroom.environment()).rejects.toThrow("Refresh the Cloudroom account");
  expect(calls).toEqual([
    ["/api/v1/cloudroom/account/environment", shown],
    ["/api/v1/cloudroom/account/environment/mac", shown],
    ["/api/v1/cloudroom/account", null],
    ["/api/v1/cloudroom/account/environment", "b".repeat(64)],
    ["/api/v1/cloudroom/account", null],
  ]);
});
