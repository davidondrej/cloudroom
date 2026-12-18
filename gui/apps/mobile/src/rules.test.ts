import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { bridgeMessage, bridgeScript, decide, openThreadScript, parse, pathScript, pushScript, pushThread, rateLimit, readSaved, sameAccount, serial, tokenToRemove, showsThread, signInReturn } from "./rules.ts";

const SECRET = "s".repeat(32);
/** Messages as the bridge sends them, with its secret. */
const bridgeMessageS = (raw: string, from: string, app: string, site: string) => {
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return bridgeMessage(raw, from, app, site, SECRET); }
  return bridgeMessage(body && typeof body === "object" ? JSON.stringify({ ...body, secret: SECRET }) : raw, from, app, site, SECRET);
};

const APP = "https://app.cloudroom.run", SITE = "https://www.cloudroom.dev";

test("only the app's exact address shows in the top frame", () => {
  assert.equal(decide(`${APP}/threads/thr_1`, true, APP, SITE), "allow");
  assert.equal(decide("https://app.cloudroom.run:443/", true, APP, SITE), "allow");
  // App-Bound Domains allow all of cloudroom.run: another account's address and port shares still open outside.
  assert.equal(decide("https://abc123.cloudroom.run/", true, APP, SITE), "external");
  assert.equal(decide("https://abc123--3000.cloudroom.run/__pair?code=X", true, APP, SITE), "external");
  assert.equal(decide("https://app.cloudroom.run.evil.test/", true, APP, SITE), "external");
  assert.equal(decide("https://github.com/x/y", true, APP, SITE), "external");
  assert.equal(decide("http://app.cloudroom.run/", true, APP, SITE), "external");
  assert.equal(decide("mailto:a@b.c", true, APP, SITE), "external");
  assert.equal(decide("javascript:alert(1)", true, APP, SITE), "refuse");
  assert.equal(decide("data:text/html,x", true, APP, SITE), "refuse");
  assert.equal(decide("about:blank", true, APP, SITE), "allow");
  // Frames (previews) are not limited.
  assert.equal(decide("https://abc--5173.cloudroom.run/", false, APP, SITE), "allow");
});

test("a signed-out WebView gets the app's sign-in, billing never opens, and sign-in ends come back", () => {
  assert.equal(decide(`${SITE}/m`, true, APP, SITE), "sign-in");
  assert.equal(decide(`${SITE}/m?signed_out=1`, true, APP, SITE), "sign-in");
  assert.equal(decide(`${SITE}/login?next=%2Fm`, true, APP, SITE), "sign-in");
  assert.equal(decide(`${SITE}/mobile`, true, APP, SITE), "external");
  // Settings → Account → Delete account opens the website's, in the system browser (#4748).
  assert.equal(decide(`${SITE}/settings?from=delete#delete-account`, true, APP, SITE), "external");
  for (const url of [`${SITE}/billing?buy=10000`, "https://cloudroom.dev/pricing", `${SITE}/ultra`, `${SITE}/Bill%69ng`, `${SITE}/billing/`]) assert.equal(decide(url, true, APP, SITE), "refuse");
  assert.equal(decide("cloudroom://signin?code=x", true, APP, SITE), "return");
  // Staging serves the website's sign-in pages on the app's own address.
  const staging = "https://mac.tail1.ts.net:10000";
  assert.equal(decide(`${staging}/m`, true, staging, staging), "sign-in");
  assert.equal(decide(`${staging}/threads/x`, true, staging, staging), "allow");
  assert.equal(decide(`${staging}/billing?buy=1`, true, staging, staging), "refuse");
  assert.equal(decide(`${APP}/billing`, true, APP, SITE), "allow");
  assert.equal(decide("https://mac.tail1.ts.net/", true, staging, staging), "external");
});

test("sign-in ends carry a code or an error word only", () => {
  const code = "a".repeat(64);
  assert.deepEqual(signInReturn(`cloudroom://signin?code=${code}`), { code });
  assert.deepEqual(signInReturn("cloudroom://signin/?error=no-access"), { error: "no-access" });
  assert.equal(signInReturn("cloudroom://signin?code=short"), null);
  assert.equal(signInReturn("cloudroom://other?code=" + code), null);
  assert.equal(signInReturn("https://evil.test/?code=" + code), null);
});

test("the bridge takes a few checked messages from the app's own address only", () => {
  const from = `${APP}/threads/x`;
  assert.deepEqual(bridgeMessageS('{"type":"haptic","kind":"light"}', from, APP, SITE), { type: "haptic", kind: "light" });
  assert.equal(bridgeMessageS('{"type":"haptic","kind":"light"}', "https://abc.cloudroom.run/", APP, SITE), null);
  assert.equal(bridgeMessageS('{"type":"haptic","kind":"loud"}', from, APP, SITE), null);
  assert.deepEqual(bridgeMessageS('{"type":"share","text":"hi","url":"https://x.test/"}', from, APP, SITE), { type: "share", title: undefined, text: "hi", url: "https://x.test/" });
  assert.equal(bridgeMessageS(JSON.stringify({ type: "share", text: "x".repeat(4001) }), from, APP, SITE), null);
  assert.equal(bridgeMessageS('{"type":"share","url":"javascript:alert(1)"}', from, APP, SITE), null);
  assert.equal(bridgeMessageS('{"type":"share"}', from, APP, SITE), null);
  assert.deepEqual(bridgeMessageS('{"type":"open","url":"https://github.com/"}', from, APP, SITE), { type: "open", url: "https://github.com/" });
  assert.equal(bridgeMessageS(`{"type":"open","url":"${SITE}/billing"}`, from, APP, SITE), null);
  assert.equal(bridgeMessageS('{"type":"open","url":"http://x.test/"}', from, APP, SITE), null);
  assert.equal(bridgeMessageS('{"type":"eval","code":"1"}', from, APP, SITE), null);
  assert.deepEqual(bridgeMessageS('{"type":"painted"}', from, APP, SITE), { type: "painted" });
  // A frame without the bridge's secret (a sandboxed preview on the app's address) gets nothing.
  assert.equal(bridgeMessage('{"type":"haptic","kind":"light"}', from, APP, SITE, SECRET), null);
  assert.equal(bridgeMessage('{"type":"haptic","kind":"light","secret":"guess"}', from, APP, SITE, SECRET), null);
  assert.equal(bridgeMessageS("not json", from, APP, SITE), null);
});

test("parsing and the rate limit", () => {
  assert.deepEqual(parse("HTTPS://App.Cloudroom.run:443/a?b=1#c"), { scheme: "https", origin: "https://app.cloudroom.run", host: "app.cloudroom.run", path: "/a", query: "?b=1" });
  for (const tricky of ["https://user@evil.test/", "https://app.cloudroom.run@evil.test/", "https://evil.test\\@app.cloudroom.run/", "https://app.cloudroom.run\\.evil.test/"]) {
    assert.equal(parse(tricky), null);
    assert.equal(decide(tricky, true, APP, SITE), "refuse");
  }
  let now = 0;
  const allow = rateLimit(2, () => now);
  assert.deepEqual([allow(), allow(), allow()], [true, true, false]);
  now = 1000;
  assert.equal(allow(), true);
});

test("push: the thread on screen drops its push, and a tap opens the thread", () => {
  const request = { trigger: { type: "push", payload: { aps: {}, thread: "thr_a", account: "0".repeat(16) } }, content: { data: null } };
  assert.equal(pushThread(request), "thr_a");
  // Another account's push, or one before this sign-in registered, is ignored.
  assert.ok(sameAccount(request, "0".repeat(16)));
  assert.ok(!sameAccount(request, "1".repeat(16)));
  assert.ok(!sameAccount(request, undefined));
  assert.equal(pushThread({ trigger: { payload: { thread: "../x" } } }), null);
  assert.ok(showsThread("/threads/thr_a", "thr_a"));
  assert.ok(showsThread("/projects/p1/threads/thr_a/files", "thr_a"));
  assert.ok(!showsThread("/threads/thr_b", "thr_a"));
  assert.ok(!showsThread("/", "thr_a"));
  assert.ok(!showsThread(null, "thr_a"));
  assert.equal(openThreadScript('x"; alert(1); "', "0".repeat(16)), "true;");
  assert.equal(openThreadScript("thr_a", "not-a-tag"), "true;");
});

test("push: the shell registers its token from the page only when the account changed", async () => {
  const token = "ab".repeat(32), account = "1".repeat(16);
  const run = async (last: string | null, apns = true) => {
    const calls: string[] = [], posted: Record<string, unknown>[] = [], told: unknown[] = [];
    const fetch = async (path: string, init?: { body?: string }) => {
      calls.push(init?.body ? `${path} ${JSON.parse(init.body).action}` : path);
      return { ok: true, json: async () => (path === "/__session" ? { account } : { apns }) };
    };
    runInNewContext(pushScript("subscribe", token, SECRET, APP, last), { location: { origin: APP }, fetch, JSON, window: { cloudroomNative: {}, __cloudroomPush: (key: string, state: string) => told.push(key === SECRET && state === "on"), ReactNativeWebView: { postMessage: (raw: string) => posted.push(JSON.parse(raw)) } } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { calls, posted, told };
  };
  const first = await run(null);
  assert.deepEqual(first.calls, ["/__session", "/__cloud/push", "/__cloud/push subscribe"]);
  assert.deepEqual(bridgeMessage(JSON.stringify(first.posted[0]), `${APP}/`, APP, SITE, SECRET), { type: "push-saved", token, account });
  // The switch shows On only after the website saved it.
  assert.deepEqual(first.told, [true]);
  assert.deepEqual((await run(account)).calls, ["/__session"]);
  const unset = await run(null, false);
  assert.deepEqual(unset.calls, ["/__session", "/__cloud/push"]);
  // Not saved (the website has no APNs keys, or a check failed): the switch shows Off, not On.
  assert.deepEqual(unset.told, [false]);
});

test("push: updates run one at a time, so a late registration can't undo Off", async () => {
  // Two read-and-write updates of one saved value, the first slower: both changes stay.
  let store: Record<string, unknown> = {};
  const one = serial(), wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const save = (patch: Record<string, unknown>, ms: number) => one(async () => { const was = { ...store }; await wait(ms); store = { ...was, ...patch }; });
  await Promise.all([save({ account: "a" }, 20), save({ off: true }, 0)]);
  assert.deepEqual(store, { account: "a", off: true });
  // In the page: a removal asked after a registration reaches the website after it, even if the first is slow.
  const token = "ab".repeat(32), calls: string[] = [], window: Record<string, unknown> = { cloudroomNative: {}, __cloudroomPush: () => undefined, ReactNativeWebView: { postMessage: () => undefined } };
  const fetch = async (path: string, init?: { body?: string }) => {
    if (path === "/__session") await wait(20);
    if (init?.body) calls.push(JSON.parse(init.body).action);
    return { ok: true, json: async () => (path === "/__session" ? { account: "1".repeat(16) } : { apns: true }) };
  };
  const page = { location: { origin: APP }, fetch, JSON, Promise, window };
  runInNewContext(pushScript("subscribe", token, SECRET, APP), page);
  runInNewContext(pushScript("unsubscribe", token, SECRET, APP), page);
  await wait(60);
  assert.deepEqual(calls, ["subscribe", "unsubscribe"]);
});

test("push: a slow page still gets push, not only when the launch screen's 10 s look finds it drawn", () => {
  const posted: Record<string, unknown>[] = [];
  // A page that never draws anything in time.
  const window: Record<string, unknown> = { origin: APP, ReactNativeWebView: { postMessage: (raw: string) => posted.push(JSON.parse(raw)) } };
  const page = { window, location: { origin: APP }, navigator: {}, document: { readyState: "complete", getElementById: () => ({ childElementCount: 0 }) }, setTimeout: () => 0, requestAnimationFrame: () => 0, Date, JSON, Object, Promise };
  runInNewContext(bridgeScript("ios", "1.0.0", SECRET, APP), page);
  assert.deepEqual(posted.map((message) => message.type), ["loaded"]);
  assert.deepEqual(bridgeMessage(JSON.stringify(posted[0]), `${APP}/`, APP, SITE, SECRET), { type: "loaded" });
});

test("push: settings that can't be read are not \"nothing saved\": push stays Off", async () => {
  assert.deepEqual(await readSaved(async () => null), {});
  assert.deepEqual(await readSaved(async () => '{"off":true}'), { off: true });
  // A keychain read that fails must not look like a fresh install, which would turn push back on.
  assert.equal(await readSaved(async () => { throw new Error("keychain locked"); }), null);
  assert.equal(await readSaved(async () => "{broken"), null);
});

test("push: a tap opens its thread only while the page is signed in to the push's account", async () => {
  const tap = async (signedIn: string) => {
    const page = { location: { pathname: "/" }, popped: 0, history: { pushState(_: unknown, __: string, path: string) { page.location.pathname = path; } }, PopStateEvent: class {}, dispatchEvent() { page.popped++; },
      fetch: async () => ({ ok: true, json: async () => ({ account: signedIn }) }) };
    runInNewContext(openThreadScript("thr_a", "0".repeat(16)), page);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return page.location.pathname;
  };
  assert.equal(await tap("0".repeat(16)), "/threads/thr_a");
  // Another account signed in since the push came (a tap waiting for the page to load): it stays where it is.
  assert.equal(await tap("1".repeat(16)), "/");
});

test("push: only the app's own page says which path it shows, so a tap knows when to load a fresh one", () => {
  const ask = (root: object | null, cloudroomNative?: object) => {
    const posted: string[] = [];
    runInNewContext(pathScript(7, SECRET), { document: { getElementById: () => root }, location: { pathname: "/threads/thr_a" }, JSON, window: { cloudroomNative, ReactNativeWebView: { postMessage: (raw: string) => posted.push(raw) } } });
    return posted.map((raw) => bridgeMessage(raw, `${APP}/`, APP, SITE, SECRET));
  };
  assert.deepEqual(ask({}, {}), [{ type: "path", id: 7, path: "/threads/thr_a" }]);
  // A sandboxed file has no bridge, and a plain one no app in it.
  assert.deepEqual([...ask({}), ...ask(null, {})], []);
});

test("push: while Off, every app open removes the token again, even after an earlier removal was confirmed", () => {
  const token = "ab".repeat(32);
  assert.equal(tokenToRemove({ token, account: "1".repeat(16) }), token);
  // The website confirmed a removal (the account is cleared), but a registration sent before a reload can land later
  // and turn push back on: the next open removes it again.
  assert.equal(tokenToRemove({ token }), token);
  assert.equal(tokenToRemove({}), undefined);
});

test("Android's native top-frame check never lets through what these rules keep out", () => {
  let app = "", checked = 0;
  for (const line of readFileSync(new URL("top-frame-cases.txt", import.meta.url), "utf8").split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [kind, verdict, url] = line.split(" ");
    if (kind === "app") {
      app = verdict;
      continue;
    }
    const site = app === APP ? SITE : app;
    const decision = decide(url, kind === "main", app, site);
    // What native lets start, these rules allow. In the top frame they allow nothing native keeps out. A frame may be
    // stricter natively: schemes a WebView can't load (intent:, mailto:) are dropped there.
    const ok = verdict === "ALLOW" ? decision === "allow" : verdict === "ASK_JS" ? decision === "allow" || decision === "sign-in" : verdict === "HAND_TO_JS" ? decision !== "allow" : true;
    assert.ok(ok, `${line} -> ${decision}`);
    checked++;
  }
  assert.ok(checked > 20);
});
