import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../public/auth/index.js", import.meta.url), "utf8");
const pageSource = readFileSync(new URL("../src/auth/pages.ts", import.meta.url), "utf8");
const flush = () => new Promise(setImmediate);
const response = (status, payload) => ({ status, ok: status >= 200 && status < 300, json: async () => payload });
const originalFlow = "a".repeat(32);
const newFlow = "b".repeat(32);
const email = "demo@example.test";
const password = "a disposable fixture password";

async function fixture(available = true, { handle, hash = "" } = {}) {
  const nodes = new Map();
  const calls = [];
  const replies = [];
  const navigations = [];
  const timers = new Map();
  let now = 0;
  let timer = 0;
  const byId = (id) => {
    if (!nodes.has(id)) {
      const listeners = new Map();
      nodes.set(id, {
        hidden: true, disabled: true, readOnly: false, textContent: "", value: "",
        classList: { toggle() {} }, focus() {}, reset() {},
        querySelector: () => byId(`${id}-submit`),
        addEventListener: (event, listener) => listeners.set(event, listener),
        fire: (event) => listeners.get(event)?.({ preventDefault() {}, currentTarget: byId(id) }),
      });
    }
    return nodes.get(id);
  };
  const schedule = (fn, delay) => (timers.set(++timer, { fn, at: now + delay }), timer);
  const fetch = async (path, options) => {
    const data = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ path, data, signal: options.signal });
    const custom = handle?.(path, options, calls);
    if (custom !== undefined) return await custom;
    const [status, payload] = path.endsWith("/availability")
      ? [200, { emailCodeSignup: typeof available === "function" ? available() : available }]
      : replies.shift();
    return response(status, payload);
  };
  runInNewContext(source, {
    document: { getElementById: byId, body: { dataset: { accountPage: "signup" } } },
    location: { hash, pathname: "/signup/", search: "", replace: (path) => navigations.push(path) },
    history: { replaceState() {} }, URLSearchParams, addEventListener() {}, fetch,
    AbortSignal: { timeout(ms) { const controller = new AbortController(); schedule(() => controller.abort(new Error("Fixture deadline")), ms); return controller.signal; } },
    performance: { now: () => now },
    setTimeout: schedule,
    clearTimeout(id) { timers.delete(id); },
  });
  await flush();
  return {
    byId, calls, replies, navigations,
    tick(ms) {
      now += ms;
      for (const [id, { fn, at }] of Array.from(timers)) {
        if (at <= now) { timers.delete(id); fn(); }
      }
    },
  };
}

test("explicit retry respects cooldown and preserves prior proof on transport failure", async () => {
  const f = await fixture();
  const element = f.byId;
  const retry = element("signup-resend-code");
  const status = element("account-status");
  const request = () => element("open-signup-request").fire("submit");
  const finish = () => element("open-signup-finish").fire("submit");
  element("signup-email").value = email;
  f.replies.push([202, { flow: originalFlow }]);
  await request();
  assert.equal(retry.disabled, true);
  await retry.fire("click");
  assert.equal(f.calls.length, 2);
  element("signup-code").value = "123456";
  element("signup-password").value = password;
  element("signup-confirm").value = password;
  f.replies.push([400, {}]);
  await finish();
  assert.match(status.textContent, /invalid or expired.*Request a code again/);
  f.tick(59_999);
  assert.equal(retry.disabled, true);
  f.tick(1);
  assert.equal(retry.disabled, false);
  f.replies.push([503, {}]);
  await retry.fire("click");
  assert.match(status.textContent, /still try a code you already received/);
  assert.equal(retry.disabled, true);

  f.replies.push([400, {}]);
  await finish();
  assert.equal(f.calls.at(-1).data.flow, originalFlow);

  f.tick(60_000);
  f.replies.push([202, { flow: newFlow }]); // Browser may receive a new signed token after expiry.
  await retry.fire("click");
  assert.match(status.textContent, /If you already have a code/);
  assert.doesNotMatch(status.textContent, /sent a (new )?code/i);
  assert.equal(element("signup-code").value, "");
  element("signup-code").value = "654321";
  f.replies.push([201, { role: "member" }]);
  await finish();
  assert.equal(f.calls.at(-1).data.flow, newFlow);
  assert.deepEqual(f.navigations, ["/sign-in/"]);
  assert.ok(f.calls.every(({ path }) => !path.includes("?") && !path.includes("123456") && !path.includes("654321")));
});

test("disabled availability leaves resend and signup unreachable", async () => {
  const f = await fixture(false);
  assert.equal(f.byId("open-signup-request").hidden, true);
  assert.equal(f.byId("signup-resend-code").disabled, true);
  assert.match(f.byId("account-status").textContent, /invitation/);
  await f.byId("signup-resend-code").fire("click");
  assert.equal(f.calls.length, 1);
});

for (const stage of ["headers", "body"]) {
  test(`availability ${stage} stalled despite abort: bounded fail-closed retry and stale positive ignored`, async () => {
    let resolveLate;
    const late = new Promise(resolve => { resolveLate = resolve; });
    const h = await fixture(false, { handle: (path, options, calls) => calls.length === 1
      ? stage === "headers" ? late : { status: 200, ok: true, json: () => late }
      : undefined });
    const retry = h.byId("signup-retry");
    const status = h.byId("account-status");
    const form = h.byId("open-signup-request");
    assert.equal(retry.disabled, true);
    assert.match(status.textContent, /Checking.*availability/i);
    assert.equal(form.hidden, true);
    h.tick(9_999); await flush();
    assert.equal(retry.disabled, true);
    assert.equal(h.calls.length, 1);
    h.tick(1); await flush();
    assert.equal(h.calls[0].signal.aborted, true);
    assert.match(status.textContent, /Could not check.*availability/i);
    assert.equal(h.byId("signup-paused").hidden, false);
    assert.equal(form.hidden, true);
    assert.equal(retry.disabled, false);
    await retry.fire("click");
    assert.match(status.textContent, /invitation/i);
    assert.equal(h.calls.length, 2);
    resolveLate(stage === "headers" ? response(200, { emailCodeSignup: true }) : { emailCodeSignup: true });
    await flush();
    assert.equal(form.hidden, true, "late positive cannot open signup");
    assert.equal(h.byId("open-signup-finish").hidden, true);
    assert.equal(h.calls.length, 2);
    assert.ok(h.calls.every(({ path }) => path.endsWith("/availability")));
  });
}

test("availability recheck distinguishes failure, closed and boolean true; duplicate in-flight retries are suppressed", async () => {
  let enabled = "true", resolveCheck;
  const h = await fixture(() => enabled, { handle: (path, options, calls) => {
    if (!path.endsWith("/availability")) return undefined;
    if (calls.length === 2) return response(503, {});
    if (calls.length === 3) return new Promise(resolve => { resolveCheck = resolve; });
    return undefined;
  }});
  const retry = h.byId("signup-retry"), form = h.byId("open-signup-request"), status = h.byId("account-status");
  assert.equal(form.hidden, true);
  assert.match(status.textContent, /invitation/i);
  await retry.fire("click");
  assert.match(status.textContent, /Could not check.*availability/i);
  const pending = retry.fire("click");
  await flush();
  await retry.fire("click"); // programmatic duplicated event, not merely disabled native click
  assert.equal(h.calls.length, 3);
  assert.equal(retry.disabled, true);
  assert.match(status.textContent, /Checking.*availability/i);
  resolveCheck(response(200, { emailCodeSignup: null }));
  await pending;
  assert.equal(form.hidden, true);
  enabled = true;
  await retry.fire("click");
  assert.equal(h.byId("signup-paused").hidden, true);
  assert.equal(form.hidden, false);
  assert.equal(h.byId("open-signup-finish").hidden, true);
  await retry.fire("click");
  assert.equal(h.calls.length, 4);
  assert.ok(h.calls.every(({ path }) => path.endsWith("/availability")));
});

test("synthetic enabled verification fixes the requested email and labels the actual proof destination", async () => {
  let resolveRequest;
  const h = await fixture(true, { handle: (path) => path.endsWith("/code/request")
    ? new Promise(resolve => { resolveRequest = resolve; }) : undefined });
  const field = h.byId("signup-email"), form = h.byId("open-signup-request");
  field.value = email;
  const pending = form.fire("submit");
  await flush();
  assert.equal(field.readOnly, true);
  assert.match(h.byId("account-status").textContent, /Requesting.*code/i);
  // Even an artificial script mutation must not change the pending receipt or label.
  field.value = "other@example.test";
  await form.fire("submit");
  assert.equal(h.calls.length, 2);
  resolveRequest(response(202, { flow: originalFlow }));
  await pending;
  assert.equal(field.readOnly, false);
  assert.equal(field.value, email);
  assert.equal(h.calls[1].data.email, email);
  assert.equal(h.byId("open-signup-finish").hidden, false);
  assert.match(h.byId("signup-destination").textContent, /demo@example\.test/);
  assert.doesNotMatch(h.byId("signup-destination").textContent, /other@example\.test/);
  await h.byId("signup-change-email").fire("click");
  assert.equal(form.hidden, false);
  assert.equal(h.byId("signup-destination").textContent, "");
});

test("synthetic request failure unlocks the email without exposing a destination or verification form", async () => {
  const h = await fixture(true);
  const field = h.byId("signup-email"), form = h.byId("open-signup-request");
  field.value = email;
  h.replies.push([503, {}]);
  await form.fire("submit");
  assert.equal(field.readOnly, false);
  assert.equal(h.byId("open-signup-request-submit").disabled, false);
  assert.equal(h.byId("open-signup-finish").hidden, true);
  assert.equal(h.byId("signup-destination").textContent, "");
  assert.match(h.byId("account-status").textContent, /Could not start/);
});

test("valid invitation opens only the current invitation form without checking or enabling email signup", async () => {
  const h = await fixture(false, { hash: "#invite=" + "c".repeat(64) });
  assert.equal(h.calls.length, 0);
  assert.equal(h.byId("account-form").hidden, false);
  assert.equal(h.byId("account-form-submit").disabled, false);
  assert.equal(h.byId("open-signup-request").hidden, true);
  assert.equal(h.byId("open-signup-finish").hidden, true);
});

test("signup source preserves launch and paid-only account wording and accessible hidden retry controls", () => {
  const signup = pageSource.slice(pageSource.indexOf('"signup/index.html"'), pageSource.indexOf('"account/index.html"'));
  assert.match(signup, /5 February 2027 \(IST\)/);
  assert.match(signup, /Pre-launch test accounts are temporary\. Save a copy/);
  assert.match(signup, /Creating an account does not include hosting or start billing/);
  assert.doesNotMatch(signup, /1 January 2027|will be deleted|free account|Free is for/i);
  assert.match(signup, /id="signup-paused" hidden/);
  assert.match(signup, /id="signup-retry" type="button" disabled/);
  assert.match(signup, /id="signup-destination"/);
  assert.match(signup, /id="signup-code" aria-describedby="signup-destination"/);
});
