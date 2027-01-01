const byId = (id) => document.getElementById(id);
const unifiedAdmin = byId("admin-workspace").hasAttribute("data-account-admin");
const statuses = {
  new: "New",
  contacted: "Contacted",
  qualified: "Qualified",
  closed: "Closed",
};
const dateFormatter = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeZone: "Asia/Kolkata" });
const timestamp = (value) => value ? new Date(value).getTime() : 0;
const formatDate = (value) => {
  const date = timestamp(value);
  return Number.isFinite(date) && date > 0 ? dateFormatter.format(date) : "—";
};
let operator = null;
let view = "inbox";
let records = null;
let selectedId = null;
let currentCopy = null;
let copyMode = "draft";
let copyOperation = null;
let copyConflict = false;
let sessionVersion = 0;
let overviewRequest = 0;
let websiteRequest = 0;
let dnsRequest = 0;
let billingRequest = 0;

function notice(id, message, error = false) {
  const element = byId(id);
  element.textContent = message;
  element.classList.toggle("error", error);
}

async function request(path, data, scope = "admin", isCurrent = () => true) {
  const opts = { cache: "no-store", credentials: "same-origin", redirect: "error" };
  if (data !== undefined) {
    opts.method = "POST";
    opts.headers = { "Content-Type": "application/json" };
    opts.body = JSON.stringify(data);
  }
  let response;
  try {
    response = await fetch(`/api/${scope}/${path}`, opts);
  } catch {
    throw new Error("Could not reach Admin. Try again.");
  }
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    if (isCurrent()) {
      if (response.status === 401 && operator) {
        showLogin("Your session expired. Sign in again.");
      }
      if (response.status === 403 && operator && unifiedAdmin && path !== "sign-out") {
        clearWorkspace();
        dispatchEvent(new Event("bapx:admin-access-denied"));
      }
    }
    const error = new Error(payload?.message || "Admin is temporarily unavailable.");
    error.status = response.status;
    throw error;
  }
  return payload;
}

function clearWorkspace() {
  operator = null;
  sessionVersion++;
  records = null;
  selectedId = null;
  currentCopy = null;
  copyMode = "draft";
  copyOperation = null;
  copyConflict = false;
  byId("inbox").hidden = true;
  byId("copy").hidden = true;
  byId("invitations").hidden = true;
  if (unifiedAdmin) {
    byId("websites").hidden = true;
    byId("domains").hidden = true;
    byId("billing").hidden = true;
    byId("billing-settings").hidden = true;
    notice("billing-status", "");
    byId("billing-test").textContent = "";
    byId("billing-checked").textContent = "";
    byId("dns-name").replaceChildren();
    byId("dns-type").replaceChildren();
    byId("dns-records").replaceChildren();
    byId("dns-answer").hidden = true;
    notice("dns-status", "");
    byId("website-release").hidden = true;
    byId("website-hostname").textContent = "";
    byId("website-revision").textContent = "";
  }
  byId("side-menu").hidden = true;
  byId("operator-bar").hidden = true;
  byId("operator-name").textContent = "";
  byId("initial-status").hidden = true;
  byId("global-notice").hidden = true;
  byId("inquiry-list").replaceChildren();
  byId("detail-fields").replaceChildren();
  byId("update-inquiry").reset();
  byId("search").value = "";
  byId("filter").value = "";
  byId("detail-reference").textContent = "";
  byId("detail-brief").textContent = "";
  byId("publish-copy").reset();
  if (!unifiedAdmin) {
    byId("login").hidden = true;
    byId("password").value = "";
  }
  byId("invite-form").reset();
  byId("invite-link").value = "";
  byId("invite-result").hidden = true;
  notice("invite-notice", "");
  renderAccountOverview();
  notice("account-overview-notice", "");
  byId("reload-account-overview").disabled = false;
  notice("copy-notice", "");
  renderCopy();
}

function showLogin(message = "") {
  clearWorkspace();
  if (unifiedAdmin) {
    location.replace("/sign-in/");
    return;
  }
  byId("login").hidden = false;
  notice("login-notice", message, Boolean(message));
}

function showWorkspace(username) {
  operator = username;
  sessionVersion++;
  byId("initial-status").hidden = true;
  if (!unifiedAdmin) byId("login").hidden = true;
  byId("side-menu").hidden = false;
  byId("nav-invitations").hidden = !unifiedAdmin;
  byId("operator-bar").hidden = false;
  byId("operator-name").textContent = username;
  notice("detail-notice", "");
  void openView("inbox");
}

function openView(next) {
  view = next;
  if (!operator) return;
  for (const name of ["inbox", "copy", "invitations", ...(unifiedAdmin ? ["websites", "domains", "billing"] : [])]) {
    byId(name).hidden = view !== name;
    const button = byId(`nav-${name}`);
    if (view === name) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (view === "inbox") {
    renderInbox();
    renderDetail();
    if (!records) void loadInbox();
  } else if (view === "copy" && !currentCopy) {
    void loadCopy();
  } else if (view === "websites") {
    void loadWebsites();
  } else if (view === "billing") {
    void loadBilling();
  } else if (view === "domains") {
    void loadDnsRecords();
  } else if (view === "invitations") {
    void loadAccountOverview();
  }
}

async function loadBilling(verify = false) {
  const version = sessionVersion;
  const sequence = ++billingRequest;
  const current = () => version === sessionVersion && sequence === billingRequest && view === "billing";
  const states = {
    missing: "Test credentials have not been configured.",
    invalid: "Test configuration rejected. Check the private server configuration.",
    unchecked: "Test configuration loaded. Verification pending.",
    verified: "Account and monthly prices verified at the last check.",
    failed: "Verification failed. Check account access and price settings."
  };
  byId("billing-settings").hidden = true;
  byId("reload-billing").disabled = true;
  notice("billing-status", verify ? "Verifying Stripe test prices…" : "Reading billing status…");
  try {
    const data = await request("billing", verify ? {} : undefined, "admin", current);
    if (!current()) return;
    if (!Object.hasOwn(states, data.test) || data.live !== false || data.checkout !== false) {
      throw new Error("Unexpected billing status. Refresh to try again.");
    }
    byId("billing-test").textContent = states[data.test];
    byId("billing-checked").textContent = data.lastCheck
      ? "Last check: " + new Date(data.lastCheck * 1000).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST"
      : "No checks since startup.";
    byId("verify-billing").disabled = ["missing", "invalid"].includes(data.test);
    byId("billing-settings").hidden = false;
    notice("billing-status", "");
  } catch (error) {
    if (current()) notice("billing-status", error.message, true);
  } finally {
    if (current()) byId("reload-billing").disabled = false;
  }
}

async function loadWebsites() {
  const version = sessionVersion;
  const sequence = ++websiteRequest;
  const current = () => version === sessionVersion && sequence === websiteRequest && view === "websites";
  byId("website-release").hidden = true;
  notice("websites-status", "Checking the selected release…");
  try {
    const result = await request("websites", undefined, "admin", current);
    if (!current()) return;
    byId("website-hostname").textContent = result.hostname;
    byId("website-revision").textContent = result.revision ?? "No release published";
    const publishedSite = byId("open-published-site");
    publishedSite.hidden = !result.revision || result.hostname !== publishedSite.hostname;
    byId("website-release").hidden = false;
    notice("websites-status", result.grantConfirmed === false ? "This historical release predates per-release ownership records." : "");
  } catch (error) {
    if (current()) notice("websites-status", error.message, true);
  }
}

async function loadDnsRecords() {
  const version = sessionVersion;
  const sequence = ++dnsRequest;
  const current = () => version === sessionVersion && sequence === dnsRequest && view === "domains";
  const name = byId("dns-name");
  const type = byId("dns-type");
  const rows = byId("dns-records");
  byId("dns-answer").hidden = true;
  rows.replaceChildren();
  notice("dns-status", "Checking DNS records…");
  try {
    if (!name.options.length) {
      const catalog = await request("domains", undefined, "admin", current);
      if (!current()) return;
      name.replaceChildren(...catalog.names.map(value => new Option(value, value)));
      type.replaceChildren(...catalog.types.map(value => new Option(value, value)));
    }
    const path = `domains/${encodeURIComponent(name.value)}/${encodeURIComponent(type.value)}`;
    const result = await request(path, undefined, "admin", current);
    if (!current()) return;
    for (const record of result.records) {
      const row = rows.insertRow();
      for (const value of [record.name, record.value, record.ttl]) row.insertCell().textContent = value;
    }
    byId("dns-answer").hidden = !rows.children.length;
    if (result.status === "not_found") {
      notice("dns-status", `The resolver could not find the name ${result.name}.`);
    } else if (result.status === "no_data") {
      notice("dns-status", `The resolver returned no ${result.type} records for ${result.name}.`);
    } else if (result.answerScope === "direct") {
      notice("dns-status", `${result.name} · ${result.type} · Exact record owner in resolver response; not ownership or mail delivery verification`);
    } else if (result.answerScope === "indirect") {
      notice("dns-status", `${result.name} · ${result.type} · Alias or other record owner; not a direct record`);
    } else {
      notice("dns-status", `${result.name} · ${result.type} · Resolver response; owner not assessed`);
    }
  } catch (error) {
    if (current()) notice("dns-status", error.message, true);
  }
}

function renderAccountOverview(result) {
  byId("registered-member-count").textContent = result?.registeredMembers ?? "—";
  byId("pending-invitation-count").textContent = result?.pendingInvitations ?? "—";
}

async function loadAccountOverview() {
  if (!unifiedAdmin || !operator) return;
  const version = sessionVersion;
  const sequence = ++overviewRequest;
  const current = () => version === sessionVersion && sequence === overviewRequest;
  const button = byId("reload-account-overview");
  button.disabled = true;
  renderAccountOverview();
  notice("account-overview-notice", "Loading account counts…");
  try {
    const result = await request("account-overview", undefined, "auth", current);
    if (!current()) return;
    if (![result?.registeredMembers, result?.pendingInvitations]
      .every((count) => Number.isSafeInteger(count) && count >= 0)) {
      throw new Error("Account counts are unavailable.");
    }
    renderAccountOverview(result);
    notice("account-overview-notice", "Account counts updated.");
  } catch (error) {
    if (current()) notice("account-overview-notice", error.message, true);
  } finally {
    if (current()) button.disabled = false;
  }
}

function renderInbox() {
  const counts = records && {
    total: records.length,
    new: records.filter((record) => record.status === "new").length,
    contacted: records.filter((record) => record.status === "contacted").length,
    qualified: records.filter((record) => record.status === "qualified").length,
  };
  for (const name of ["total", "new", "contacted", "qualified"]) {
    byId(`metric-${name}`).textContent = counts?.[name] ?? "—";
  }
  const text = byId("search").value.trim().toLowerCase();
  const status = byId("filter").value;
  const visible = records?.filter((record) => {
    const fields = [record.name, record.organisation, record.service, record.email];
    return (!status || record.status === status) &&
      (!text || fields.some((field) => typeof field === "string" && field.toLowerCase().includes(text)));
  }) || [];
  const rows = document.createDocumentFragment();
  for (const record of visible) rows.append(inquiryRow(record));
  byId("inquiry-list").replaceChildren(rows);
  byId("list-count").textContent = records ? `${visible.length} shown` : "";
  const empty = byId("empty-list");
  empty.hidden = visible.length > 0;
  empty.textContent = records
    ? records.length ? "No inquiries match these filters." : "No project briefs have arrived."
    : "";
  empty.hidden ||= !empty.textContent;
}

function inquiryRow(record) {
  const row = document.createElement("tr");
  row.classList.toggle("selected", record.id === selectedId);
  const clientCell = row.insertCell();
  const client = document.createElement("button");
  client.type = "button";
  client.className = "client";
  client.textContent = record.name || record.organisation || "Project brief";
  client.setAttribute("aria-controls", "inquiry-detail");
  client.setAttribute("aria-pressed", String(record.id === selectedId));
  client.addEventListener("click", () => {
    selectedId = record.id;
    notice("detail-notice", "");
    renderInbox();
    renderDetail();
    byId("detail-title").focus();
  });
  clientCell.append(client);
  if (record.organisation) {
    const company = document.createElement("span");
    company.className = "company";
    company.textContent = record.organisation;
    clientCell.append(company);
  }
  const badge = document.createElement("span");
  const dot = document.createElement("span");
  const state = Object.hasOwn(statuses, record.status) ? record.status : "unknown";
  badge.className = "badge";
  dot.className = `status-dot ${state}`;
  badge.append(dot, statuses[state] || "Unknown");
  row.insertCell().append(badge);
  const received = document.createElement("time");
  received.textContent = formatDate(record.createdAt);
  const date = timestamp(record.createdAt);
  if (Number.isFinite(date) && date > 0) received.dateTime = new Date(date).toISOString();
  row.insertCell().append(received);
  return row;
}

function selected() {
  return records?.find((record) => record.id === selectedId);
}

function renderDetail() {
  const record = selected();
  byId("empty-detail").hidden = Boolean(record);
  byId("detail-body").hidden = !record;
  if (!record) return;
  byId("detail-reference").textContent = record.id;
  byId("detail-brief").textContent = record.brief;
  byId("update-status").value = Object.hasOwn(statuses, record.status) ? record.status : "";
  byId("notes").value = record.notes || "";
  const fields = byId("detail-fields");
  fields.replaceChildren();
  for (const [label, value] of [
    ["Contact", record.name],
    ["Organisation", record.organisation],
    ["Email", record.email],
    ["Phone", record.phone],
    ["Service", record.service],
    ["Budget", record.budget],
    ["Timeline", record.timeline],
    ["Received", formatDate(record.createdAt)],
  ]) {
    if (!value) continue;
    const cell = document.createElement("div");
    const term = document.createElement("dt");
    const details = document.createElement("dd");
    term.textContent = label;
    details.textContent = value;
    if (label === "Email" && /^[^\s@]+@[^\s@]+$/.test(value)) {
      const email = document.createElement("a");
      email.href = `mailto:${encodeURIComponent(value).replace("%40", "@")}`;
      email.textContent = value;
      details.replaceChildren(email);
    }
    cell.append(term, details);
    fields.append(cell);
  }
}

async function loadInbox() {
  const version = sessionVersion;
  const button = byId("reload-inbox");
  button.disabled = true;
  notice("inbox-notice", "Loading inquiries…");
  try {
    const result = await request("inquiries");
    if (version !== sessionVersion) return;
    records = result.sort((a, b) => timestamp(b.createdAt) - timestamp(a.createdAt));
    if (!selected()) selectedId = null;
    renderInbox();
    renderDetail();
    notice("inbox-notice", "");
    notice("detail-notice", "");
  } catch (error) {
    if (version === sessionVersion) notice("inbox-notice", error.message, true);
  } finally {
    button.disabled = false;
  }
}

function draftCopy() {
  return {
    headline: byId("headline").value.trim(),
    briefIntro: byId("brief-intro").value.trim(),
  };
}

function hasCopyChanges(draft) {
  return currentCopy && (draft.headline !== currentCopy.headline || draft.briefIntro !== currentCopy.briefIntro);
}

function renderCopy() {
  const draft = draftCopy();
  const changed = hasCopyChanges(draft);
  const busy = Boolean(copyOperation);
  const canEdit = currentCopy && !busy;
  const preview = copyMode === "published" ? currentCopy : draft;
  byId("headline").disabled = !canEdit;
  byId("brief-intro").disabled = !canEdit;
  byId("reload-copy").disabled = busy;
  byId("reset-copy").disabled = !canEdit || !changed || copyConflict;
  byId("publish").disabled = !canEdit || !changed || !draft.headline || !draft.briefIntro || copyConflict;
  byId("publish-copy").setAttribute("aria-busy", String(busy));

  for (const mode of ["draft", "published"]) {
    const button = byId(`copy-mode-${mode}`);
    button.disabled = !currentCopy;
    button.setAttribute("aria-pressed", String(copyMode === mode));
  }
  byId("preview-page").hidden = !currentCopy;
  byId("preview-empty").hidden = Boolean(currentCopy);
  byId("preview-headline").textContent = preview?.headline || "Headline is empty";
  byId("preview-intro").textContent = preview?.briefIntro || "Introduction is empty";

  const state = copyOperation || (copyConflict ? "conflict" : currentCopy ? (changed ? "draft" : "published") : "unavailable");
  const label = {
    loading: "Loading…",
    publishing: "Publishing…",
    conflict: "Refresh required",
    draft: "Unsaved changes",
    published: "Published",
    unavailable: "Copy unavailable",
  }[state];
  const status = byId("copy-state");
  status.dataset.state = state;
  if (status.textContent !== label) status.textContent = label;
}

function fillCopy(copy) {
  byId("headline").value = copy.headline;
  byId("brief-intro").value = copy.briefIntro;
}

async function loadCopy() {
  if (!operator || copyOperation) return;
  const version = sessionVersion;
  const previous = currentCopy;
  const draft = draftCopy();
  copyOperation = "loading";
  notice("copy-notice", "");
  renderCopy();
  try {
    const result = await request("mediahub");
    if (version !== sessionVersion) return;
    currentCopy = result;
    copyConflict = false;
    fillCopy({
      headline: previous && draft.headline !== previous.headline ? draft.headline : result.headline,
      briefIntro: previous && draft.briefIntro !== previous.briefIntro ? draft.briefIntro : result.briefIntro,
    });
    if (hasCopyChanges(draftCopy())) {
      notice("copy-notice", "Published copy refreshed. Your edits are still here.");
    }
  } catch (error) {
    if (version === sessionVersion) notice("copy-notice", error.message, true);
  } finally {
    if (version === sessionVersion) {
      copyOperation = null;
      renderCopy();
    }
  }
}

if (unifiedAdmin) {
  byId("nav-billing").addEventListener("click", () => openView("billing"));
  byId("reload-billing").addEventListener("click", () => loadBilling());
  byId("verify-billing").addEventListener("click", () => loadBilling(true));
  byId("nav-domains").addEventListener("click", () => openView("domains"));
  for (const id of ["dns-name", "dns-type"]) byId(id).addEventListener("change", loadDnsRecords);
  byId("check-dns").addEventListener("click", loadDnsRecords);
  byId("nav-websites").addEventListener("click", () => openView("websites"));
  byId("reload-websites").addEventListener("click", loadWebsites);
}
byId("nav-inbox").addEventListener("click", () => openView("inbox"));
byId("nav-copy").addEventListener("click", () => openView("copy"));
byId("nav-invitations").addEventListener("click", () => {
  if (unifiedAdmin) openView("invitations");
});
byId("reload-inbox").addEventListener("click", loadInbox);
byId("reload-copy").addEventListener("click", loadCopy);
byId("reload-account-overview").addEventListener("click", loadAccountOverview);
byId("search").addEventListener("input", renderInbox);
byId("filter").addEventListener("change", renderInbox);
byId("publish-copy").addEventListener("input", () => {
  copyMode = "draft";
  renderCopy();
});
for (const mode of ["draft", "published"]) {
  byId(`copy-mode-${mode}`).addEventListener("click", () => {
    copyMode = mode;
    renderCopy();
  });
}
byId("reset-copy").addEventListener("click", () => {
  fillCopy(currentCopy);
  renderCopy();
  notice("copy-notice", "Edits reset to the published copy.");
  byId("headline").focus();
});

byId("login-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = byId("submit-login");
  button.disabled = true;
  notice("login-notice", "");
  try {
    const { username } = await request("login", {
      username: byId("username").value.trim(),
      password: byId("password").value,
    });
    byId("login-form").reset();
    showWorkspace(username);
  } catch (error) {
    notice("login-notice", error.message, true);
  } finally {
    byId("password").value = "";
    button.disabled = false;
  }
});

byId("sign-out").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  const message = byId("global-notice");
  message.hidden = true;
  try {
    if (unifiedAdmin) await request("sign-out", {}, "auth");
    else await request("logout", {});
    showLogin();
    if (!unifiedAdmin) byId("username").focus();
  } catch (error) {
    message.hidden = false;
    notice("global-notice", error.message, true);
  } finally {
    button.disabled = false;
  }
});

byId("invite-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!unifiedAdmin || !operator) return;
  const version = sessionVersion;
  const button = byId("create-invite");
  const output = byId("invite-link");
  output.value = "";
  byId("invite-result").hidden = true;
  button.disabled = true;
  notice("invite-notice", "");
  try {
    const result = await request("invitations", { email: byId("invite-email").value.trim() }, "auth");
    if (version !== sessionVersion) return;
    if (!/^[a-f0-9]{64}$/.test(result?.invite)) throw new Error("The invitation response was invalid.");
    const url = new URL("/signup/", "https://bapx.in");
    url.hash = `invite=${result.invite}`;
    output.value = url.href;
    byId("invite-result").hidden = false;
    notice("invite-notice", "Invitation created.");
    void loadAccountOverview();
  } catch (error) {
    if (version === sessionVersion) notice("invite-notice", error.message, true);
  } finally {
    button.disabled = false;
  }
});

byId("copy-invite").addEventListener("click", async () => {
  const output = byId("invite-link");
  if (!unifiedAdmin || !operator || !output.value) return;
  try {
    await navigator.clipboard.writeText(output.value);
    notice("invite-notice", "Signup link copied.");
  } catch {
    output.select();
    notice("invite-notice", "Select and copy the signup link.");
  }
});

byId("update-inquiry").addEventListener("submit", async (event) => {
  event.preventDefault();
  const record = selected();
  if (!record) return;
  const version = sessionVersion;
  const button = byId("save-inquiry");
  button.disabled = true;
  notice("detail-notice", "");
  try {
    const updated = await request(`inquiries/${encodeURIComponent(record.id)}`, {
      updatedAt: record.updatedAt ?? null,
      status: byId("update-status").value,
      notes: byId("notes").value,
    });
    if (version !== sessionVersion) return;
    records = records.map((item) => item.id === updated.id ? updated : item);
    renderInbox();
    if (selectedId === record.id) {
      renderDetail();
      notice("detail-notice", "Changes saved.");
    }
  } catch (error) {
    if (version === sessionVersion && selectedId === record.id) {
      notice("detail-notice", error.message, true);
    }
  } finally {
    button.disabled = false;
  }
});

byId("publish-copy").addEventListener("submit", async (event) => {
  event.preventDefault();
  const draft = draftCopy();
  if (!hasCopyChanges(draft) || !draft.headline || !draft.briefIntro || copyOperation || copyConflict) return;
  const version = sessionVersion;
  let returnFocus = "publish";
  copyOperation = "publishing";
  notice("copy-notice", "");
  renderCopy();
  try {
    const published = await request("mediahub", {
      updatedAt: currentCopy.updatedAt,
      ...draft,
    });
    if (version !== sessionVersion) return;
    currentCopy = published;
    fillCopy(published);
    copyMode = "published";
    returnFocus = "copy-mode-published";
    notice("copy-notice", "Published to mediahub.bapx.in.");
  } catch (error) {
    if (version === sessionVersion) {
      copyConflict = error.status === 409;
      if (copyConflict) returnFocus = "reload-copy";
      const message = copyConflict
        ? "Someone published a newer version. Refresh the published copy to compare it with your edits."
        : error.message;
      notice("copy-notice", message, true);
    }
  } finally {
    if (version === sessionVersion) {
      copyOperation = null;
      renderCopy();
      if (view === "copy" && document.activeElement === document.body) byId(returnFocus).focus();
    }
  }
});

if (unifiedAdmin) {
  addEventListener("bapx:open-admin", (event) => {
    const identifier = event.detail;
    if (operator !== identifier) {
      if (operator) clearWorkspace();
      showWorkspace(identifier);
    }
  });
} else {
  request("session")
    .then(({ username }) => showWorkspace(username))
    .catch((error) => showLogin(error.message === "Sign in to continue." ? "" : error.message));
}
