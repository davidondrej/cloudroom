// Run through admin-staging.mjs, which supplies a loopback-only browser and store.
const { default: assert } = await import("node:assert/strict");
const { readFileSync } = await import("node:fs");
const { randomBytes } = await import("node:crypto");
const { join } = await import("node:path");

const stage = process.env.BAPX_ADMIN_STAGING_DIR;
const revision = process.env.BAPX_ADMIN_STAGING_REVISION;
const operator = process.env.BAPX_ADMIN_STAGING_OPERATOR;
const proof = readFileSync(join(stage, "proof"), "utf8").trim();
const operatorPassword = readFileSync(join(stage, "operator"), "utf8").trim();
const memberPassword = randomBytes(24).toString("hex");
const runId = randomBytes(4).toString("hex");
const member = ("admin-qa-" + runId) + "@example.test";
const client = "Synthetic client " + runId;
const note = "Disposable operator note " + runId;
const headline = "Disposable MediaHub headline " + runId;
const apex = "https://bapx.in";
const legacy = "https://admin.bapx.in";
const mediahub = "https://mediahub.bapx.in";
const app = "https://app.bapx.in";
const docs = "https://docs.bapx.in";
const widths = {
  desktop: { width: 1440, height: 1000 },
  phone: { width: 390, height: 844 },
};
const viewport = widths[process.env.BAPX_ADMIN_STAGING_VIEWPORT];

async function open(url) {
  const tab = await browser.openOrReuseTab("about:blank", { wait: false });
  await browser.switchTab(tab.targetId);
  await cdp("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: false });
  await page.goto(url);
}

async function proveStage(origin) {
  await open(origin + "/healthz");
  const proofResult = await page.evaluate(async () => {
    const response = await fetch("/healthz", { cache: "no-store" });
    const health = await response.json();
    return { origin: location.origin, proof: response.headers.get("x-bapx-admin-staging"), revision: health.revision };
  });
  assert.ok(proofResult.origin === origin && proofResult.proof === proof && proofResult.revision === revision,
    "Browser did not reach the disposable staging revision at " + origin);
}

async function text(selector, value) {
  const matched = await page.waitForFunction(({ selector, value }) =>
    document.querySelector(selector)?.textContent.trim() === value, { selector, value }, { timeout: 8000 });
  assert.ok(matched, selector + " did not report " + value);
}

async function api(path, expectedStatus, body) {
  const result = await page.evaluate(async ({ path, body }) => {
    const init = body === undefined ? {} : {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    };
    const response = await fetch(path, { ...init, cache: "no-store", redirect: "error" });
    return { status: response.status, body: await response.json() };
  }, { path, body });
  assert.equal(result.status, expectedStatus, path);
  return result.body;
}

async function expectUrl(url) {
  await page.waitForURL(url);
  assert.equal(await page.evaluate(() => location.href), url);
}

async function signIn(identity, password, legacyLogin = false) {
  await page.locator(legacyLogin ? "#username" : "#identifier").fill(identity);
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

await taskSpaces.useOrCreate("Admin staging operator");
for (const origin of [apex, legacy, mediahub, app, docs]) await proveStage(origin);
assert.deepEqual(await page.evaluate(() => ({ width: innerWidth, height: innerHeight })), viewport);

for (const site of [apex, docs, mediahub]) {
  await open(site + "/");
  const visibleSignup = () => [...document.querySelectorAll('header a[href="https://bapx.in/signup/"]')]
    .some(link => link.checkVisibility() && (!link.closest("details") || link.closest("details").open));
  if (!await page.evaluate(visibleSignup)) await page.locator("header details summary").click();
  assert.ok(await page.evaluate(visibleSignup));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole("link", { name: "Create account", exact: true }).click();
  await expectUrl(apex + "/signup/");
}

await open(app + "/");
await expectUrl(apex + "/sign-in/");
await page.getByRole("link", { name: "Create account", exact: true }).click();
await expectUrl(apex + "/signup/");
await text("#account-status", "Signup currently requires an invitation. Open your invitation link to create your account.");
await page.getByRole("link", { name: "Sign in", exact: true }).click();
await expectUrl(apex + "/sign-in/");

assert.equal(await page.getByRole("button", { name: "Admin", exact: true }).count(), 0);
for (const route of ["session", "inquiries", "mediahub", "websites", "billing"]) await api("/api/admin/" + route, 401);
await api("/api/admin/billing", 401, {});
await api("/api/auth/account-overview", 401);
await api("/api/auth/business-profile", 401);
await signIn(operator, operatorPassword);
await expectUrl(apex + "/account/");
await text("#account-identifier", operator);
await api("/api/auth/business-profile", 403);
await page.getByRole("button", { name: "Admin", exact: true }).click();
await page.getByRole("heading", { name: "Project inquiries", exact: true }).waitFor({ state: "visible" });
assert.equal(await page.evaluate(() => location.href), apex + "/account/");
await api("/api/admin/session", 200);
await page.locator("#nav-billing").click();
if (process.env.BAPX_ADMIN_QA_OFFLINE_BILLING === "1") {
  const state = await api("/api/admin/billing", 200);
  assert.ok(["unchecked", "failed"].includes(state.test));
  if (state.test === "unchecked") {
    await text("#billing-test", "Test configuration loaded. Verification pending.");
    await page.locator("#verify-billing").click();
    await page.waitForFunction(() => document.querySelector("#billing-test").textContent.startsWith("Verification failed."), undefined, { timeout: 16000 });
    await api("/api/admin/billing", 429, {});
  }
  await text("#billing-test", "Verification failed. Check account access and price settings.");
  const failed = await api("/api/admin/billing", 200);
  assert.ok(Number.isInteger(failed.lastCheck));
  assert.deepEqual(failed, { test: "failed", live: false, checkout: false, lastCheck: failed.lastCheck });
} else {
  await text("#billing-test", "Test credentials have not been configured.");
  assert.ok(await page.evaluate(() => document.querySelector("#verify-billing").disabled));
  assert.deepEqual(await api("/api/admin/billing", 200), { test: "missing", live: false, checkout: false, lastCheck: null });
  await api("/api/admin/billing", 409, {});
}
assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
await page.locator("#reload-billing").click();
await page.locator("#billing-settings").waitFor({ state: "visible" });
await page.getByRole("button", { name: "Websites", exact: true }).click();
await text("#website-revision", "No release published");
const publishedSiteLink = page.locator("#open-published-site");
assert.equal(await publishedSiteLink.count(), 1);
assert.equal(await publishedSiteLink.isVisible(), false);

await open(mediahub + "/#brief");
await page.locator("#brief-name").fill(client);
await page.locator("#brief-email").fill("client@example.test");
await page.locator("#brief-organisation").fill("Disposable staging organisation");
await page.locator("#brief-service").selectOption("Websites and commerce");
await page.locator("#brief-budget").selectOption("Need help scoping");
await page.locator("#brief-timeline").selectOption("Exploring options");
await page.locator("#brief-brief").fill("Synthetic project brief used solely for the Admin staging journey.");
await page.locator("#brief-consent").check();
assert.ok(await page.waitForFunction(() =>
  Date.now() - Number(document.querySelector('[name="startedAt"]').value) >= 2100, { timeout: 5000 }));
await page.getByRole("button", { name: "Submit project brief", exact: true }).click();
await page.getByRole("heading", { name: "Project brief submitted.", exact: true }).waitFor({ state: "visible" });

await open(apex + "/account/");
await page.getByRole("button", { name: "Admin", exact: true }).click();
await page.getByRole("button", { name: client, exact: true }).click();
await page.locator("#update-status").selectOption("qualified");
await page.locator("#notes").fill(note);
await page.getByRole("button", { name: "Save changes", exact: true }).click();
await text("#detail-notice", "Changes saved.");
const record = (await api("/api/admin/inquiries", 200)).find(({ name }) => name === client);
assert.ok(record && record.status === "qualified" && record.notes === note, "Synthetic inquiry update did not persist");

await page.getByRole("button", { name: "Homepage", exact: true }).click();
await page.locator("#headline").fill(headline);
await text("#preview-headline", headline);
await page.getByRole("button", { name: "Publish to MediaHub", exact: true }).click();
await text("#copy-notice", "Published to mediahub.bapx.in.");
await page.getByRole("button", { name: "Accounts & invitations", exact: true }).click();
const before = await api("/api/auth/account-overview", 200);
await page.locator("#invite-email").fill(member);
await page.getByRole("button", { name: "Create invitation", exact: true }).click();
await text("#invite-notice", "Invitation created.");
await text("#pending-invitation-count", String(before.pendingInvitations + 1));
const invitation = new URL(await page.locator("#invite-link").inputValue());
assert.ok(invitation.origin === apex && invitation.pathname === "/signup/" &&
  /^#invite=[a-f0-9]{64}$/.test(invitation.hash), "Invalid disposable invitation");
await open(mediahub + "/");
await page.getByRole("heading", { name: headline, exact: true }).waitFor({ state: "visible" });

await open(legacy + "/");
await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor({ state: "visible" });
await api("/api/admin/session", 401);
await signIn(operator, operatorPassword, true);
await page.getByRole("button", { name: client, exact: true }).click();
assert.equal(await page.locator("#notes").inputValue(), note);
await api("/api/admin/session", 200);
await page.getByRole("button", { name: "Sign out", exact: true }).click();
await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor({ state: "visible" });

await taskSpaces.useOrCreate("Admin staging member");
await proveStage(apex);
await open(invitation.href);
await page.locator("#password").fill(memberPassword);
await page.locator("#confirm-password").fill(memberPassword);
await page.getByRole("button", { name: "Create account", exact: true }).click();
await expectUrl(apex + "/account/");
await text("#account-identifier", member);
await text("#profile-heading", "Set up your business profile");
const profile = await api("/api/auth/business-profile", 200);
assert.equal(profile.profile, null);
const organizationName = "Synthetic Studio " + runId;
const businessDetails = "Design and print for local shops.";
await page.locator("#organization-name").fill(organizationName);
await page.locator("#business-details").fill(businessDetails);
await page.evaluate(() => {
  const original = window.fetch;
  window.fetch = async (...args) => {
    const result = await original(...args);
    if (args[0] === "/api/auth/business-profile" && args[1]?.method === "POST") {
      window.fetch = original;
      await new Promise(resolve => { window.finishPendingSave = resolve; });
    }
    return result;
  };
});
await page.getByRole("button", { name: "Save business profile" }).click();
assert.ok(await page.waitForFunction(() => typeof window.finishPendingSave === "function"));
assert.ok(await page.evaluate(() => document.querySelector("#organization-name").disabled && document.querySelector("#business-details").disabled));
await page.evaluate(() => window.finishPendingSave());
await text("#profile-status", "Business profile saved.");
assert.ok(await page.evaluate(() => !document.querySelector("#organization-name").disabled && !document.querySelector("#business-details").disabled));
const savedProfile = await api("/api/auth/business-profile", 200);
assert.deepEqual(savedProfile.profile, { organizationName, businessDetails });
assert.equal(savedProfile.revision, 1);
await api("/api/auth/business-profile", 409, { accountId: profile.accountId, expectedRevision: null, organizationName, businessDetails: "Stale edit" });
const duplicate = await api("/api/auth/business-profile", 200, { accountId: profile.accountId, expectedRevision: null, organizationName, businessDetails });
assert.equal(duplicate.state, "unchanged");
assert.equal(duplicate.revision, savedProfile.revision);
await api("/api/auth/business-profile", 409, { accountId: "different-account", organizationName, businessDetails });
for (const fields of [
  { organizationName: " " },
  { businessDetails: "" },
  { organizationName: "x".repeat(101) },
  { businessDetails: "x".repeat(241) },
  { organizationName: "Broken\nname" },
  { businessDetails: "bad\0control" },
]) {
  await api("/api/auth/business-profile", 400, {
    accountId: profile.accountId, organizationName, businessDetails, ...fields,
  });
}
await api("/api/auth/business-profile", 422, { accountId: profile.accountId, organizationName, businessDetails, role: "operator" });
assert.deepEqual((await api("/api/auth/business-profile", 200)).profile, { organizationName, businessDetails });
assert.equal(await page.getByRole("button", { name: "Admin", exact: true }).count(), 0);
assert.equal(await page.locator("#admin-workspace").isVisible(), false);
assert.equal((await api("/api/auth/session", 200)).role, "member");
assert.ok(await page.locator("header nav[aria-label='Account navigation'] #show-account").isVisible());
assert.ok(await page.locator("header nav a[href='https://docs.bapx.in/#guide-search']").isVisible());

for (const route of ["session", "inquiries", "mediahub", "websites", "billing"]) await api("/api/admin/" + route, 403);
await api("/api/admin/billing", 403, {});
await api("/api/auth/account-overview", 403);
await api("/api/admin/inquiries/" + record.id, 403, { updatedAt: record.updatedAt, status: "closed", notes: "denied" });
await api("/api/admin/mediahub", 403, { headline: "denied", briefIntro: "denied", updatedAt: null });
await page.getByRole("button", { name: "Sign out", exact: true }).click();
await expectUrl(apex + "/sign-in/");
await api("/api/admin/inquiries", 401);
await open(invitation.href);
await page.locator("#password").fill(memberPassword);
await page.locator("#confirm-password").fill(memberPassword);
await page.getByRole("button", { name: "Create account", exact: true }).click();
await text("#account-status", "This invitation is invalid or expired.");
await api("/api/auth/session", 401);
await open(apex + "/sign-in/?returnTo=" + encodeURIComponent("https://unknown.example.test/"));
await signIn(member, memberPassword);
await expectUrl(apex + "/account/");
await text("#account-identifier", member);
assert.equal((await api("/api/auth/session", 200)).role, "member");
assert.ok(await page.locator("header nav[aria-label='Account navigation'] #show-account").isVisible());
assert.ok(await page.locator("header nav a[href='https://docs.bapx.in/#guide-search']").isVisible());

assert.equal(await page.getByRole("button", { name: "Admin", exact: true }).count(), 0);

await text("#profile-heading", "Your business profile");
assert.equal(await page.locator("#organization-name").inputValue(), organizationName);
assert.equal(await page.locator("#business-details").inputValue(), businessDetails);
await page.locator("#business-details").fill("Design, print and signage.");
await page.getByRole("button", { name: "Save business profile" }).click();
await text("#profile-status", "Business profile saved.");
assert.equal((await api("/api/auth/business-profile", 200)).profile.businessDetails, "Design, print and signage.");

// Supplementary characters count as Unicode scalars, not UTF-16 code units.
await page.locator("#organization-name").fill("😀".repeat(100));
await page.locator("#business-details").fill("🪷".repeat(240));
assert.equal(await page.locator("#organization-name").inputValue(), "😀".repeat(100));
assert.equal(await page.locator("#business-details").inputValue(), "🪷".repeat(240));
assert.ok(await page.evaluate(() => document.querySelector("#business-profile-form").checkValidity()));
await page.locator("#business-details").fill("🪷".repeat(241));
assert.equal(await page.evaluate(() => document.querySelector("#business-profile-form").checkValidity()), false);
await page.locator("#organization-name").fill(organizationName);
await page.locator("#business-details").fill("Design, print and signage.");

// After a genuine unchanged save, fail the subsequent session verification.
// The previously displayed profile must be scrubbed until a successful retry.
await page.evaluate(() => {
  const original = window.fetch.bind(window);
  let afterSave = false;
  window.fetch = async (...args) => {
    if (afterSave && args[0] === "/api/auth/session") {
      window.fetch = original;
      return new Response(JSON.stringify({ message: "Session unavailable." }), { status: 503 });
    }
    const response = await original(...args);
    if (args[0] === "/api/auth/business-profile" && args[1]?.method === "POST") afterSave = true;
    return response;
  };
});
await page.getByRole("button", { name: "Save business profile" }).click();
await text("#profile-status", "Could not reach bapX. Try again.");
assert.equal(await page.locator("#business-profile-form").isVisible(), false);
assert.equal(await page.locator("#organization-name").inputValue(), "");
assert.equal(await page.locator("#business-details").inputValue(), "");
await page.getByRole("button", { name: "Retry loading profile" }).click();
await page.locator("#organization-name").waitFor({ state: "visible" });
assert.equal(await page.locator("#organization-name").inputValue(), organizationName);
assert.equal(await page.locator("#business-details").inputValue(), "Design, print and signage.");


await cdp("Network.enable");
await cdp("Network.setCacheDisabled", { cacheDisabled: true });
await cdp("Network.setBlockedURLs", { urls: ["*guide-search.js*"] });
await page.getByRole("link", { name: "Search bapX help" }).click();
await expectUrl(docs + "/#guide-search");
assert.equal(await page.locator("#guide-search-fallback").isVisible(), true);
assert.equal(await page.locator("#guide-search-controls").isVisible(), false);
assert.equal(await page.getByRole("link", { name: "Cloud hosting help", exact: true }).first().isVisible(), true);
await cdp("Network.setBlockedURLs", { urls: [] });
await page.goto(docs + "/cloud-hosting/");
await page.goto(docs + "/#guide-search");
await expectUrl(docs + "/#guide-search");
const search = page.getByRole("searchbox", { name: "Search the guides" });
await search.waitFor({ state: "visible" });
const indexVersionMatches = await page.evaluate(async () => {
  const url = new URL(document.querySelector("#guide-search-controls").dataset.index, location.href);
  const data = await (await fetch(url)).arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const version = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  return url.origin === location.origin && url.pathname === "/guide-index.json" && url.searchParams.get("v") === version;
});
assert.ok(indexVersionMatches, "The landing page must reference its published search index version");
// Hold one index request until the browser aborts it. The next query should retry.
await page.evaluate(() => {
  const originalFetch = window.fetch;
  window.fetch = (resource, options) => {
    if (new URL(resource, location.href).pathname !== "/guide-index.json") return originalFetch(resource, options);
    window.fetch = originalFetch;
    return new Promise((_, reject) => options.signal?.addEventListener("abort",
      () => reject(options.signal.reason), { once: true }));
  };
});
await search.fill("delayed-index");
await text("#search-status", "Search is unavailable. Choose a guide from the documentation menu or edit your search to retry.");
await page.evaluate(() => {
  const originalFetch = window.fetch;
  window.fetch = (resource, options) => {
    if (new URL(resource, location.href).pathname !== "/guide-index.json") return originalFetch(resource, options);
    window.fetch = originalFetch;
    return Promise.resolve(new Response("{", { headers: { "Content-Type": "application/json" } }));
  };
});
await page.evaluate(() => {
  const field = document.querySelector("#guide-query");
  field.value = "invalid-index";
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
await text("#search-status", "Search is unavailable. Choose a guide from the documentation menu or edit your search to retry.");
await search.fill("no-such-guide-qa");
await text("#search-status", "No matching sections.");
await search.fill("CLOUDROOM_CODEX_MODEL");
const codeResult = page.getByRole("link", { name: "Private Core · 4. Configure the service", exact: true });
await codeResult.waitFor({ state: "visible" });
await codeResult.click();
await expectUrl(docs + "/private-core/#4-configure-the-service");
assert.ok((await page.locator(".docs-article").innerText()).includes("CLOUDROOM_CODEX_MODEL="));
await page.goto(docs + "/#guide-search");
await search.waitFor({ state: "visible" });
await search.fill("custom DNS");
const domainResult = page.getByRole("link", { name: "Cloud hosting help · Connect a custom domain", exact: true });
await domainResult.waitFor({ state: "visible" });
await domainResult.click();
await expectUrl(docs + "/cloud-hosting/#connect-a-custom-domain");
assert.ok(await page.getByRole("heading", { name: "Connect a custom domain" }).isVisible());
assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

// Hold an actual authenticated GET after the server responds, then sign out
// before the page receives it. The stale response must never fill the form.
await open(apex + "/healthz");
const intercept = await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const response = await originalFetch(...args);
    if (args[0] === "/api/auth/business-profile" && !args[1]?.method) {
      await new Promise(resolve => { window.resumeProfileRead = resolve; });
    }
    return response;
  };
` });
await page.goto(apex + "/account/");
assert.ok(await page.waitForFunction(() => typeof window.resumeProfileRead === "function"));
assert.equal(await page.locator("#organization-name").inputValue(), "");
const signedOut = await page.evaluate(async () => {
  const response = await fetch("/api/auth/sign-out", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
  window.resumeProfileRead();
  return response.status;
});
assert.equal(signedOut, 204);
await expectUrl(apex + "/sign-in/");
await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: intercept.identifier });

await taskSpaces.useOrCreate("Admin staging operator");
await open(apex + "/account/");
await page.getByRole("button", { name: "Admin", exact: true }).click();
await page.getByRole("button", { name: "Accounts & invitations", exact: true }).click();
await text("#registered-member-count", String(before.registeredMembers + 1));
await text("#pending-invitation-count", String(before.pendingInvitations));
const after = (await api("/api/admin/inquiries", 200)).find(({ id }) => id === record.id);
assert.ok(after && after.status === "qualified" && after.notes === note, "Denied inquiry edit changed the record");
assert.equal((await api("/api/admin/mediahub", 200)).headline, headline);
console.log("Admin staging passed " + revision + " at " + viewport.width + "×" + viewport.height);
