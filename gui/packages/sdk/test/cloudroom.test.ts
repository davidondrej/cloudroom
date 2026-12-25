import { expect, it } from "vitest";
import { createRoomSdk } from "../src/core.js";
import { createHttpTransport } from "../src/http.js";

it("exposes account status, sign-in, cancellation and local logout over the same API", async () => {
  const calls: { path: string; method: string; body: unknown }[] = [];
  const sdk = createRoomSdk({ transport: createHttpTransport({ runtime: "node", baseUrl: "http://localhost:1234", fetch: async (input, init) => {
    calls.push({ path: new URL(String(input)).pathname, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    return Response.json(calls.length === 1 ? { account: null, ready: false } : calls.length === 2 ? { url: "https://www.cloudroom.dev/desktop" } : { ok: true });
  } }) });
  expect(await sdk.cloudroom.status()).toEqual({ account: null, ready: false });
  expect(await sdk.cloudroom.signIn()).toEqual({ url: "https://www.cloudroom.dev/desktop" });
  await sdk.cloudroom.submitSignInCode("K7QF-M2XD");
  await sdk.cloudroom.cancel(); await sdk.cloudroom.logout();
  await sdk.cloudroom.retryStart("thread");
  await sdk.cloudroom.threadWorkspace("thread");
  await sdk.cloudroom.cursorAuth();
  await sdk.cloudroom.cursorLogin("cursor-login");
  await sdk.cloudroom.cancelCursorLogin("cursor-login");
  await sdk.cloudroom.cursorApiKey("cursor-key", "synthetic-key");
  await sdk.cloudroom.antigravityAuth({ action: "status" });
  await sdk.cloudroom.antigravityAuth({ action: "begin", requestId: "11111111-1111-4111-8111-111111111111" });
  await sdk.cloudroom.antigravityAuth({ action: "complete", ticket: "tkt", code: "oauth-code" });
  await sdk.cloudroom.antigravityAuth({ action: "cancel", ticket: "tkt" });
  await sdk.cloudroom.antigravityAuth({ action: "key", requestId: "22222222-2222-4222-8222-222222222222", apiKey: "synthetic-gemini-key" });
  await sdk.cloudroom.antigravityAuth({ action: "disconnect" });
  expect(calls).toEqual([
    { path: "/api/v1/cloudroom/account", method: "GET", body: null },
    { path: "/api/v1/cloudroom/account/sign-in", method: "POST", body: {} },
    { path: "/api/v1/cloudroom/account/sign-in-code", method: "POST", body: { code: "K7QF-M2XD" } },
    { path: "/api/v1/cloudroom/account/cancel", method: "POST", body: {} },
    { path: "/api/v1/cloudroom/account/logout", method: "POST", body: {} },
    { path: "/api/v1/cloudroom/threads/thread/retry-start", method: "POST", body: {} },
    { path: "/api/v1/cloudroom/threads/thread/workspace", method: "GET", body: null },
    { path: "/api/v1/cloudroom/account/cursor", method: "GET", body: null },
    { path: "/api/v1/cloudroom/account/cursor/login", method: "POST", body: { requestId: "cursor-login" } },
    { path: "/api/v1/cloudroom/account/cursor/cancel", method: "POST", body: { requestId: "cursor-login" } },
    { path: "/api/v1/cloudroom/account/cursor/key", method: "POST", body: { requestId: "cursor-key", apiKey: "synthetic-key" } },
    { path: "/api/v1/cloudroom/account/antigravity", method: "POST", body: { action: "status" } },
    { path: "/api/v1/cloudroom/account/antigravity", method: "POST", body: { action: "begin", requestId: "11111111-1111-4111-8111-111111111111" } },
    { path: "/api/v1/cloudroom/account/antigravity", method: "POST", body: { action: "complete", ticket: "tkt", code: "oauth-code" } },
    { path: "/api/v1/cloudroom/account/antigravity", method: "POST", body: { action: "cancel", ticket: "tkt" } },
    { path: "/api/v1/cloudroom/account/antigravity", method: "POST", body: { action: "key", requestId: "22222222-2222-4222-8222-222222222222", apiKey: "synthetic-gemini-key" } },
    { path: "/api/v1/cloudroom/account/antigravity", method: "POST", body: { action: "disconnect" } },
  ]);
});
