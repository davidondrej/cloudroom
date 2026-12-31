import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../public/auth/index.js", import.meta.url), "utf8");
const pageSource = readFileSync(new URL("../src/auth/pages.ts", import.meta.url), "utf8");
const privateProfile = { organizationName: "Private A", businessDetails: "Private details" };
const flush = () => new Promise(setImmediate);
const response = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });

function harness({ handle, BroadcastChannel, requestAbortSignal = AbortSignal } = {}) {
  const nodes = new Map();
  const listeners = new Map();
  const documentListeners = new Map();
  const intervals = [];
  const requests = [];
  const navigation = [];
  const state = { user: "A", profile: privateProfile, revision: 1, sessionStatus: 200, readStatus: 200 };
  function element(id) {
    if (!nodes.has(id)) {
      const events = new Map();
      nodes.set(id, {
        hidden: true, disabled: false, textContent: "", value: "", validity: "", reports: 0,
        addEventListener(event, cb) { events.set(event, cb); },
        emit(event) { return events.get(event)?.({ preventDefault() {}, currentTarget: this }); },
        classList: { toggle() {} }, setAttribute() {}, focus() {},
        setCustomValidity(message) { this.validity = message; },
        reportValidity() { this.reports++; },
        querySelector: () => element("save"),
      });
    }
    return nodes.get(id);
  }
  const document = {
    getElementById: element, body: { dataset: { accountPage: "account" } }, hidden: false,
    addEventListener: (event, cb) => documentListeners.set(event, cb),
  };
  runInNewContext(source, {
    document, BroadcastChannel, AbortSignal: requestAbortSignal,
    location: { reload() { navigation.push("reload"); }, replace(path) { navigation.push(path); } },
    addEventListener: (event, cb) => listeners.set(event, cb),
    setInterval: (callback, ms) => intervals.push({ callback, ms }),
    crypto: { randomUUID: () => "signal" },
    localStorage: { setItem() { throw new Error("storage blocked"); } },
    fetch: async (path, options) => {
      const endpoint = path.replace("/api/auth/", "");
      requests.push({ endpoint, method: options.method ?? "GET", body: options.body && JSON.parse(options.body) });
      const custom = handle?.(endpoint, options, state);
      if (custom !== undefined) return await custom;
      if (endpoint === "session") {
        return response(state.sessionStatus, { id: state.user, role: "member", identifier: state.user });
      }
      if (endpoint === "business-profile") {
        if (options.method === "POST") {
          const parsed = JSON.parse(options.body);
          state.profile = { organizationName: parsed.organizationName, businessDetails: parsed.businessDetails };
          state.revision++;
          return response(200, { revision: state.revision, profile: state.profile, state: "saved" });
        }
        return response(state.readStatus, {
          message: "Storage temporarily unavailable.", accountId: state.user, revision: state.revision, profile: state.profile,
        });
      }
      if (endpoint === "sign-out") return response(204);
      throw new Error(`Unexpected endpoint ${endpoint}`);
    },
  });
  return { element, listeners, documentListeners, intervals, requests, navigation, state, document };
}

function assertScrubbed(h) {
  assert.equal(h.element("business-profile-form").hidden, true);
  assert.equal(h.element("organization-name").value, "");
  assert.equal(h.element("business-details").value, "");
  assert.equal(h.element("profile-draft-review").hidden, true);
  assert.equal(h.element("profile-draft-name").textContent, "");
  assert.equal(h.element("profile-draft-details").textContent, "");
}

test("a late profile response cannot populate the previous member's form before or after replacement-session verification", async () => {
  let resolveProfile, resolveReplacement, sessionReads = 0;
  const delayed = new Promise(resolve => { resolveProfile = resolve; });
  const replacement = new Promise(resolve => { resolveReplacement = resolve; });
  const h = harness({ handle: (endpoint) => {
    if (endpoint === "business-profile") return delayed;
    if (endpoint === "session" && ++sessionReads === 2) return replacement;
  }});
  await flush();
  assert.deepEqual(h.requests.map(r => r.endpoint), ["session", "business-profile"]);
  h.state.user = "B";
  resolveProfile(response(200, { accountId: "A", revision: 1, profile: privateProfile }));
  await flush();
  assert.equal(h.requests.at(-1).endpoint, "session");
  assertScrubbed(h);
  assert.deepEqual(h.navigation, []);
  resolveReplacement(response(200, { id: "B", role: "member", identifier: "B" }));
  await flush();
  assert.deepEqual(h.navigation, ["reload"]);
  assertScrubbed(h);
  assert.equal(h.element("account-details").hidden, true);
});

test("non-401 session revalidation failure after a save scrubs the form and offers a safe retry", async () => {
  let release;
  const saved = new Promise(resolve => { release = resolve; });
  const h = harness({ handle: (endpoint, options) => endpoint === "business-profile" && options.method === "POST" ? saved : undefined });
  await flush();
  assert.equal(h.element("organization-name").value, "Private A");
  h.element("business-details").value = "Edited A";
  const pending = h.element("business-profile-form").emit("submit");
  assert.equal(h.element("organization-name").disabled, true);
  assert.equal(h.element("business-details").disabled, true);
  h.state.sessionStatus = 503;
  release(response(200, { revision: 2, profile: { organizationName: "Private A", businessDetails: "Edited A" }, state: "saved" }));
  await pending;
  assertScrubbed(h);
  assert.equal(h.element("profile-retry").hidden, false);
  assert.equal(h.element("profile-retry").disabled, false);
  assert.equal(h.element("account-identifier").textContent, "");
  assert.notEqual(h.element("profile-status").textContent, "Business profile saved.");
  h.state.sessionStatus = 200;
  h.state.profile = { organizationName: "Private A", businessDetails: "Edited A" };
  h.state.revision = 2;
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("business-profile-form").hidden, false);
  assert.equal(h.element("business-details").value, "Edited A");
});

test("temporary profile storage failure has an in-page retry without allowing an unversioned save", async () => {
  let readCount = 0;
  const h = harness({ handle: (endpoint, options) => {
    if (endpoint === "business-profile" && !options.method && ++readCount === 1) return response(503, { message: "Storage temporarily unavailable." });
  }});
  await flush();
  assertScrubbed(h);
  assert.equal(h.element("profile-retry").hidden, false);
  await h.element("business-profile-form").emit("submit");
  assert.equal(h.requests.filter(r => r.method === "POST").length, 0);
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("business-profile-form").hidden, false);
  assert.equal(h.element("organization-name").value, "Private A");
  assert.equal(h.element("profile-retry").hidden, true);
});

test("a same-origin broadcast clears another tab even when localStorage writes throw", async () => {
  const channels = [];
  class BroadcastChannel {
    constructor() { channels.push(this); }
    addEventListener(_, callback) { this.callback = callback; }
    postMessage(data) {
      for (const channel of channels) if (channel !== this) channel.callback?.({ data });
    }
  }
  const previous = harness({ BroadcastChannel });
  const signingOut = harness({ BroadcastChannel });
  await flush();
  assert.equal(previous.element("organization-name").value, "Private A");
  await signingOut.element("account-sign-out").emit("click");
  assert.deepEqual(previous.navigation, ["reload"]);
  assertScrubbed(previous);
  assert.equal(previous.element("account-details").hidden, true);
});

test("focus revalidates immediately without either notification channel", async () => {
  const h = harness();
  await flush();
  h.state.user = "B";
  h.listeners.get("focus")();
  assert.equal(h.element("business-profile-form").hidden, true);
  await flush();
  assertScrubbed(h);
  assert.deepEqual(h.navigation, ["reload"]);
});

test("visible-tab polling catches a session change without focus or notifications", async () => {
  const h = harness();
  await flush();
  assert.equal(h.intervals.length, 1);
  assert.equal(h.intervals[0].ms, 15_000);
  h.state.user = "B";
  h.intervals[0].callback();
  await flush();
  assertScrubbed(h);
  assert.deepEqual(h.navigation, ["reload"]);
});

test("visibility resume obscures the profile until verification; a same-member draft survives", async () => {
  const h = harness();
  await flush();
  h.element("business-details").value = "Unsaved draft";
  h.document.hidden = true;
  h.documentListeners.get("visibilitychange")();
  assert.equal(h.element("business-profile-form").hidden, true);
  h.document.hidden = false;
  h.documentListeners.get("visibilitychange")();
  assert.equal(h.element("business-profile-form").hidden, true);
  await flush();
  assert.equal(h.element("business-profile-form").hidden, false);
  assert.equal(h.element("business-details").value, "Unsaved draft");
  h.state.sessionStatus = 503;
  h.listeners.get("focus")();
  await flush();
  assertScrubbed(h);
  assert.equal(h.element("profile-retry").hidden, false);
  h.state.sessionStatus = 200;
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("business-profile-form").hidden, false);
});

test("cross-tab notification invalidates in-flight data and clears previously rendered fields", async () => {
  let resolveProfile;
  const delayed = new Promise(resolve => { resolveProfile = resolve; });
  const h = harness({ handle: (endpoint) => endpoint === "business-profile" ? delayed : undefined });
  await flush();
  h.listeners.get("storage")({ key: "bapx.session-change" });
  resolveProfile(response(200, { accountId: "A", revision: 1, profile: privateProfile }));
  await flush();
  assert.deepEqual(h.navigation, ["reload"]);
  assertScrubbed(h);
  assert.equal(h.element("account-details").hidden, true);
});

test("profile validation accepts full scalar lengths and refuses excess Unicode before submitting", async () => {
  const h = harness();
  await flush();
  assert.doesNotMatch(pageSource.match(/<input id="organization-name"[^>]*>/)[0], /maxlength/);
  assert.doesNotMatch(pageSource.match(/<textarea id="business-details"[^>]*>/)[0], /maxlength/);
  const name = h.element("organization-name");
  const details = h.element("business-details");
  name.value = "😀".repeat(100);
  details.value = "🪷".repeat(240);
  name.emit("input");
  details.emit("input");
  assert.equal(name.validity, "");
  assert.equal(details.validity, "");
  await h.element("business-profile-form").emit("submit");
  const posts = () => h.requests.filter(r => r.method === "POST");
  assert.equal(posts().length, 1);
  assert.equal(posts()[0].body.organizationName, name.value);
  assert.equal(posts()[0].body.businessDetails, details.value);
  name.value += "😀";
  details.value += "🪷";
  name.emit("input");
  details.emit("input");
  assert.equal(name.validity, "Use at most 100 characters.");
  assert.equal(details.validity, "Use at most 240 characters.");
  await h.element("business-profile-form").emit("submit");
  assert.equal(posts().length, 1);
  assert.equal(h.element("business-profile-form").reports, 1);
});

test("a profile save never reuses a session check sent before the profile response", async () => {
  let sessionReads = 0, resolveOld, resolveSave;
  const oldSession = new Promise(resolve => { resolveOld = resolve; });
  const delayedSave = new Promise(resolve => { resolveSave = resolve; });
  const h = harness({ handle: (endpoint, options) => {
    if (endpoint === "session" && ++sessionReads === 3) return oldSession;
    if (endpoint === "business-profile" && options.method === "POST") return delayedSave;
  }});
  await flush();
  assert.equal(sessionReads, 2);
  const pending = h.element("business-profile-form").emit("submit");
  h.intervals[0].callback();
  assert.equal(sessionReads, 3);
  h.state.user = "B";
  resolveSave(response(200, { revision: 2, profile: privateProfile, state: "saved" }));
  await pending;
  assert.equal(sessionReads, 4);
  assertScrubbed(h);
  assert.deepEqual(h.navigation, ["reload"]);
  resolveOld(response(200, { id: "A", role: "member", identifier: "A" }));
  await flush();
  assertScrubbed(h);
  assert.equal(h.element("account-identifier").textContent, "");
});

test("identity switch while old polling check pending cannot re-show on fresh focus", async () => {
  let reads = 0, finish;
  const stale = new Promise(resolve => { finish = resolve; });
  const h = harness({ handle(endpoint) {
    if (endpoint === "session" && ++reads === 3) return stale;
  }});
  await flush();
  assert.equal(h.element("organization-name").value, "Private A");
  h.intervals[0].callback();
  assert.equal(reads, 3);
  h.document.hidden = true;
  h.documentListeners.get("visibilitychange")();
  h.state.user = "B";
  h.document.hidden = false;
  h.documentListeners.get("visibilitychange")();
  h.listeners.get("focus")();
  assert.equal(h.element("business-profile-form").hidden, true);
  finish(response(200, { id: "A", role: "member", identifier: "A" }));
  await flush();
  assert.equal(h.element("business-profile-form").hidden, true, "Private A was shown to B after stale pre-switch polling response");
  assertScrubbed(h);
});

test("BFCache restore requires a fresh session and old poll cannot unhide the profile", async () => {
  let reads = 0, finishOld, finishNew;
  const old = new Promise(resolve => { finishOld = resolve; });
  const fresh = new Promise(resolve => { finishNew = resolve; });
  const h = harness({ handle(endpoint) {
    if (endpoint === "session" && ++reads === 3) return old;
    if (endpoint === "session" && reads === 4) return fresh;
  }});
  await flush();
  h.intervals[0].callback();
  assert.equal(reads, 3);
  h.listeners.get("pagehide")();
  h.state.user = "B";
  h.listeners.get("pageshow")({ persisted: true });
  assert.equal(reads, 4);
  assert.equal(h.element("business-profile-form").hidden, true);
  finishOld(response(200, { id: "A", role: "member", identifier: "A" }));
  await flush();
  assert.equal(h.element("business-profile-form").hidden, true);
  finishNew(response(200, { id: "B", role: "member", identifier: "B" }));
  await flush();
  assertScrubbed(h);
  assert.deepEqual(h.navigation, ["reload"]);
});

test("a superseded restore cannot reveal fields while the newest focus check waits", async () => {
  let reads = 0, finishRestore, finishFocus;
  const restoring = new Promise(resolve => { finishRestore = resolve; });
  const focused = new Promise(resolve => { finishFocus = resolve; });
  const h = harness({ handle(endpoint) {
    if (endpoint === "session" && ++reads === 3) return restoring;
    if (endpoint === "session" && reads === 4) return focused;
  }});
  await flush();
  h.document.hidden = true;
  h.documentListeners.get("visibilitychange")();
  h.document.hidden = false;
  h.documentListeners.get("visibilitychange")();
  h.state.user = "B";
  h.listeners.get("focus")();
  assert.equal(reads, 4);
  assert.equal(h.element("account-identifier").textContent, "");
  finishRestore(response(200, { id: "A", role: "member", identifier: "A" }));
  await flush();
  assert.equal(h.element("business-profile-form").hidden, true);
  assert.equal(h.element("account-identifier").textContent, "");
  finishFocus(response(200, { id: "B", role: "member", identifier: "B" }));
  await flush();
  assertScrubbed(h);
  assert.deepEqual(h.navigation, ["reload"]);
});

test("a superseded same-member save receipt requires a fresh profile reload before next save", async () => {
  let reads = 0, finish;
  const delayed = new Promise(resolve => { finish = resolve; });
  const h = harness({ handle(endpoint) {
    if (endpoint === "session" && ++reads === 3) return delayed;
  }});
  await flush();
  h.element("business-details").value = "Saved A";
  const pending = h.element("business-profile-form").emit("submit");
  await flush();
  assert.equal(h.state.revision, 2);
  assert.equal(reads, 3);
  h.listeners.get("focus")();
  await flush();
  finish(response(200, { id: "A", role: "member", identifier: "A" }));
  await pending;
  assertScrubbed(h);
  assert.equal(h.element("profile-retry").hidden, false);
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("business-profile-form").hidden, false);
  assert.equal(h.element("business-details").value, "Saved A");
  h.element("business-details").value = "Save after recovery";
  await h.element("business-profile-form").emit("submit");
  assert.equal(h.requests.filter(r => r.method === "POST").at(-1).body.expectedRevision, 2);
});

test("a superseded verification after a lost save response also forces profile reload", async () => {
  let reads = 0, finish;
  const delayed = new Promise(resolve => { finish = resolve; });
  const h = harness({ handle(endpoint, options, state) {
    if (endpoint === "session" && ++reads === 3) return delayed;
    if (endpoint === "business-profile" && options.method === "POST") {
      const payload = JSON.parse(options.body);
      state.profile = { organizationName: payload.organizationName, businessDetails: payload.businessDetails };
      state.revision++;
      return Promise.reject(new Error("Response lost after storage"));
    }
  }});
  await flush();
  h.element("business-details").value = "Stored despite lost response";
  const pending = h.element("business-profile-form").emit("submit");
  await flush();
  assert.equal(h.state.revision, 2);
  h.listeners.get("focus")();
  await flush();
  finish(response(200, { id: "A", role: "member", identifier: "A" }));
  await pending;
  assertScrubbed(h);
  assert.equal(h.element("profile-retry").hidden, false);
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("business-profile-form").hidden, false);
  assert.equal(h.element("business-details").value, "Stored despite lost response");
});

test("long raw padding is trimmed before the bounded profile POST", async () => {
  const h = harness();
  await flush();
  h.element("organization-name").value = " ".repeat(2100) + "Studio ";
  h.element("business-details").value = " ".repeat(2100) + "Design ";
  await h.element("business-profile-form").emit("submit");
  const post = h.requests.filter(request => request.method === "POST").at(-1);
  assert.equal(post.body.organizationName, "Studio");
  assert.equal(post.body.businessDetails, "Design");
  assert.ok(Buffer.byteLength(JSON.stringify(post.body)) <= 2048);
});

for (const status of [undefined, 503]) test(
  "a committed save with an ambiguous response requires a fresh read before another mutation: " + status,
  async () => {
    let written = false;
    const h = harness({ handle(endpoint, options, state) {
      if (endpoint === "business-profile" && options.method === "POST" && !written) {
        written = true;
        const input = JSON.parse(options.body);
        state.profile = { organizationName: input.organizationName, businessDetails: input.businessDetails };
        state.revision++;
        return status ? response(status, { message: "Could not confirm save." }) : Promise.reject(new Error("Lost response after storage"));
      }
    }});
    await flush();
    h.element("business-details").value = "Persisted A";
    await h.element("business-profile-form").emit("submit");
    assert.equal(h.state.revision, 2);
    assertScrubbed(h);
    assert.equal(h.element("profile-retry").hidden, false);
    await h.element("business-profile-form").emit("submit");
    assert.equal(h.requests.filter(request => request.method === "POST").length, 1);
    h.element("profile-retry").emit("click");
    await flush();
    assert.equal(h.element("business-details").value, "Persisted A");
    assert.equal(h.element("profile-draft-review").hidden, true);
    h.element("business-details").value = "New edit";
    await h.element("business-profile-form").emit("submit");
    assert.equal(h.requests.filter(request => request.method === "POST").at(-1).body.expectedRevision, 2);
  }
);

test("a conflict exposes the latest saved profile and preserves the private draft for explicit review", async () => {
  let conflicted = false;
  const h = harness({ handle(endpoint, options, state) {
    if (endpoint === "business-profile" && options.method === "POST" && !conflicted) {
      conflicted = true;
      state.profile = { organizationName: "Current A", businessDetails: "Concurrent edit" };
      state.revision = 2;
      return response(409, { message: "Your profile changed." });
    }
  }});
  await flush();
  h.element("organization-name").value = "Draft A";
  h.element("business-details").value = "Unapplied edit";
  await h.element("business-profile-form").emit("submit");
  assertScrubbed(h);
  assert.equal(h.element("profile-retry").hidden, false);
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("organization-name").value, "Current A");
  assert.equal(h.element("business-details").value, "Concurrent edit");
  assert.equal(h.element("profile-draft-review").hidden, false);
  assert.equal(h.element("profile-draft-name").textContent, "Draft A");
  assert.equal(h.element("profile-draft-details").textContent, "Unapplied edit");
  h.listeners.get("focus")();
  assert.equal(h.element("profile-draft-review").hidden, true);
  assert.equal(h.element("profile-draft-details").textContent, "");
  await flush();
  assert.equal(h.element("profile-draft-review").hidden, false);
  h.element("profile-use-draft").emit("click");
  assert.equal(h.element("business-details").value, "Unapplied edit");
  assert.equal(h.element("profile-draft-review").hidden, true);
  assert.equal(h.requests.filter(request => request.method === "POST").length, 1);
  await h.element("business-profile-form").emit("submit");
  assert.equal(h.requests.filter(request => request.method === "POST").at(-1).body.expectedRevision, 2);
  assert.equal(h.state.profile.businessDetails, "Unapplied edit");
});

test("a pending conflict draft is cleared on an account change and never exposed to another member", async () => {
  const h = harness({ handle(endpoint, options, state) {
    if (endpoint === "business-profile" && options.method === "POST") return response(409, { message: "Your profile changed." });
  }});
  await flush();
  h.element("business-details").value = "Private A conflict draft";
  await h.element("business-profile-form").emit("submit");
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("profile-draft-review").hidden, false);
  h.state.user = "B";
  h.listeners.get("focus")();
  await flush();
  assertScrubbed(h);
  assert.deepEqual(h.navigation, ["reload"]);
});

for (const status of [400,429]) test("definitive save rejection remains editable: " + status, async () => {
  const h=harness({handle(endpoint,options) {
    if (endpoint === "business-profile" && options.method === "POST") return response(status, {message:"Definitive rejection"});
  }});
  await flush();
  h.element("business-details").value = "Current unsaved edit";
  await h.element("business-profile-form").emit("submit");
  assert.equal(h.element("business-profile-form").hidden,false);
  assert.equal(h.element("business-details").disabled,false);
  assert.equal(h.element("business-details").value,"Current unsaved edit");
  assert.equal(h.element("profile-retry").hidden,true);
});

function controlledDeadlines() {
  const calls = [];
  return {
    calls,
    signal: {
      timeout(ms) {
        const controller = new AbortController();
        calls.push({ ms, controller });
        return controller.signal;
      },
    },
  };
}

test("conflict draft survives a transient session failure and same-member retry", async () => {
  let conflicted = false;
  const h = harness({ handle(endpoint, options) {
    if (endpoint === "business-profile" && options.method === "POST" && !conflicted) {
      conflicted = true;
      return response(409, { message: "Conflict" });
    }
  }});
  await flush();
  h.element("business-details").value = "Preserve draft";
  await h.element("business-profile-form").emit("submit");
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("profile-draft-details").textContent, "Preserve draft");
  h.state.sessionStatus = 503;
  h.listeners.get("focus")();
  await flush();
  assertScrubbed(h);
  h.state.sessionStatus = 200;
  h.listeners.get("focus")();
  await flush();
  // A successful session poll alone cannot disclose the preserved draft.
  assertScrubbed(h);
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("profile-draft-details").textContent, "Preserve draft");
  assert.equal(h.element("business-details").value, "Private details");
});

test("a retained draft stays scrubbed if recovery identifies a different member", async () => {
  const h = harness({ handle(endpoint, options) {
    if (endpoint === "business-profile" && options.method === "POST") return response(409, { message: "Conflict" });
  }});
  await flush();
  h.element("business-details").value = "Confidential previous draft";
  await h.element("business-profile-form").emit("submit");
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("profile-draft-review").hidden, false);
  h.state.sessionStatus = 503;
  h.listeners.get("focus")();
  await flush();
  assertScrubbed(h);
  h.state.sessionStatus = 200;
  h.state.user = "B";
  h.element("profile-retry").emit("click");
  await flush();
  assertScrubbed(h);
  assert.deepEqual(h.navigation, ["reload"]);
  h.element("profile-use-draft").emit("click");
  assertScrubbed(h);
});

test("sign-out discards a conflict draft even if the sign-out response fails", async () => {
  const h = harness({ handle(endpoint, options) {
    if (endpoint === "business-profile" && options.method === "POST") return response(409, { message: "Conflict" });
    if (endpoint === "sign-out") return response(503, { message: "Sign out unavailable" });
  }});
  await flush();
  h.element("business-details").value = "Discard on sign-out";
  await h.element("business-profile-form").emit("submit");
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("profile-draft-review").hidden, false);
  await h.element("account-sign-out").emit("click");
  assertScrubbed(h);
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("business-profile-form").hidden, false);
  assert.equal(h.element("profile-draft-review").hidden, true);
  assert.equal(h.element("profile-draft-details").textContent, "");
});

for (const stalledPart of ["transport", "body"]) test(
  "a stalled profile GET unlocks recovery after the bounded " + stalledPart + " deadline",
  async () => {
    const deadlines = controlledDeadlines();
    let first = true, release;
    const pending = new Promise(resolve => { release = resolve; });
    const h = harness({ requestAbortSignal: deadlines.signal, handle(endpoint, options) {
      if (endpoint === "business-profile" && !options.method && first) {
        first = false;
        return stalledPart === "transport" ? pending : { ok: true, status: 200, json: () => pending };
      }
    }});
    await flush();
    const budget = deadlines.calls.find(call => call.ms === 8_000);
    assert.ok(budget, "GET has no bounded profile deadline");
    assert.equal(h.element("profile-retry").disabled, true);
    budget.controller.abort(new Error("Profile GET timed out"));
    await flush();
    assertScrubbed(h);
    assert.equal(h.element("profile-retry").hidden, false);
    assert.equal(h.element("profile-retry").disabled, false);
    await h.element("business-profile-form").emit("submit");
    assert.equal(h.requests.filter(request => request.method === "POST").length, 0);
    h.element("profile-retry").emit("click");
    await flush();
    assert.equal(h.element("business-profile-form").hidden, false);
    assert.equal(h.element("organization-name").value, "Private A");
    const old = { accountId: "A", revision: 0, profile: { organizationName: "Late", businessDetails: "Late" } };
    release(stalledPart === "transport" ? response(200, old) : old);
    await flush();
    assert.equal(h.element("organization-name").value, "Private A");
  }
);

for (const stalledPart of ["transport", "body"]) test(
  "a stalled POST " + stalledPart + " is ambiguous and requires a fresh revision",
  async () => {
    const deadlines = controlledDeadlines();
    let first = true, release;
    const pending = new Promise(resolve => { release = resolve; });
    const h = harness({ requestAbortSignal: deadlines.signal, handle(endpoint, options, state) {
      if (endpoint === "business-profile" && options.method === "POST" && first) {
        first = false;
        const input = JSON.parse(options.body);
        // Simulate a committed write whose browser receipt never arrives.
        state.profile = { organizationName: input.organizationName, businessDetails: input.businessDetails };
        state.revision++;
        return stalledPart === "transport" ? pending : { ok: true, status: 200, json: () => pending };
      }
    }});
    await flush();
    const before = deadlines.calls.length;
    h.element("business-details").value = "Stored but response stalled";
    const save = h.element("business-profile-form").emit("submit");
    await flush();
    const budget = deadlines.calls.slice(before).find(call => call.ms === 8_000);
    assert.ok(budget, "POST has no bounded profile deadline");
    assert.equal(h.element("business-details").disabled, true);
    budget.controller.abort(new Error("Profile POST timed out"));
    await save;
    assertScrubbed(h);
    assert.equal(h.element("profile-retry").hidden, false);
    await h.element("business-profile-form").emit("submit");
    assert.equal(h.requests.filter(request => request.method === "POST").length, 1);
    h.element("profile-retry").emit("click");
    await flush();
    assert.equal(h.element("business-details").value, "Stored but response stalled");
    h.element("business-details").value = "New revision";
    await h.element("business-profile-form").emit("submit");
    assert.equal(h.requests.filter(request => request.method === "POST").at(-1).body.expectedRevision, 2);
    const old = { revision: 2, profile: { organizationName: "Private A", businessDetails: "Stored but response stalled" }, state: "saved" };
    release(stalledPart === "transport" ? response(200, old) : old);
    await flush();
    assert.equal(h.element("business-details").value, "New revision");
  }
);

test("uncertain durability feedback distinguishes visible values from durable storage", async () => {
  const h = harness({ handle(endpoint, options, state) {
    if (endpoint === "business-profile" && options.method === "POST") {
      const input = JSON.parse(options.body);
      state.profile = { organizationName: input.organizationName, businessDetails: input.businessDetails };
      state.revision++;
      return response(200, { revision: state.revision, profile: state.profile, state: "durabilityUnconfirmed" });
    }
  }});
  await flush();
  await h.element("business-profile-form").emit("submit");
  const feedback = h.element("profile-status").textContent;
  assert.match(feedback, /durable storage could not be confirmed/i);
  assert.doesNotMatch(feedback, /Reload to verify/i);
  assert.match(feedback, /fresh read.*visible value, not durable storage/i);
});

test("ordinary unsaved edits survive a transient session failure only through fresh same-member draft review", async () => {
  const h = harness();
  await flush();
  h.element("organization-name").value = "Unsaved organization";
  h.element("business-details").value = "Unsaved ordinary edit";
  h.state.sessionStatus = 503;
  h.intervals[0].callback();
  await flush();
  assertScrubbed(h);
  h.state.sessionStatus = 200;
  h.intervals[0].callback();
  await flush();
  assertScrubbed(h);
  h.element("profile-retry").emit("click");
  await flush();
  assert.equal(h.element("business-details").value, "Private details");
  assert.equal(h.element("profile-draft-review").hidden, false);
  assert.equal(h.element("profile-draft-name").textContent, "Unsaved organization");
  assert.equal(h.element("profile-draft-details").textContent, "Unsaved ordinary edit");
  assert.equal(h.requests.filter(request => request.method === "POST").length, 0);
  h.element("profile-use-draft").emit("click");
  assert.equal(h.element("business-details").value, "Unsaved ordinary edit");
  assert.equal(h.requests.filter(request => request.method === "POST").length, 0);
  h.state.sessionStatus = 503;
  h.intervals[0].callback();
  await flush();
  assertScrubbed(h);
  h.state.sessionStatus = 200;
  h.state.user = "B";
  h.element("profile-retry").emit("click");
  await flush();
  assertScrubbed(h);
  assert.deepEqual(h.navigation, ["reload"]);
  h.element("profile-use-draft").emit("click");
  assertScrubbed(h);
  assert.equal(h.requests.filter(request => request.method === "POST").length, 0);
});
