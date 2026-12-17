import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bridgeMessage, decide, parse, rateLimit, signInReturn } from "./rules.ts";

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
