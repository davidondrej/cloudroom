const byId = (id) => document.getElementById(id);
const page = document.body.dataset.accountPage;
const status = byId("account-status");
const sessionChange = "bapx.session-change";
let sessionChannel;
try { sessionChannel = new BroadcastChannel(sessionChange); } catch {}

function message(text, error = false) {
  status.textContent = text;
  status.classList.toggle("account-error", error);
}

async function request(path, data) {
  const options = { credentials: "same-origin", cache: "no-store", redirect: "error" };
  if (path === "session") options.signal = AbortSignal.timeout(5_000);
  if (path === "signup/availability") options.signal = AbortSignal.timeout(10_000);
  // The server's profile worker deadline is 3 seconds. Also bound browser
  // transport and response-body delivery before exposing recovery controls.
  if (path === "business-profile") options.signal = AbortSignal.timeout(8_000);
  if (data !== undefined) {
    options.method = "POST";
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(data);
  }
  const perform = async () => {
    const response = await fetch(`/api/auth/${path}`, options);
    const payload = response.status === 204 ? null : await response.json().catch(error => {
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      return null;
    });
    if (!response.ok) {
      const error = new Error(typeof payload?.message === "string" ? payload.message : "Your bapX account is temporarily unavailable. Try again.");
      error.status = response.status;
      throw error;
    }
    if (path === "sign-in" || path === "signup" || path === "sign-out") {
      // Notify other bapX account windows without sharing credentials or identity.
      try { sessionChannel?.postMessage("changed"); } catch {}
      try { localStorage.setItem(sessionChange, crypto.randomUUID()); } catch {}
    }
    return payload;
  };
  const signal = options.signal;
  if (!signal) return perform();
  let onAbort;
  const expired = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("Request timed out."));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  // A deadline must also release the caller if a transport or body reader
  // doesn't promptly reject on abort. Late results cannot reach the caller.
  try {
    return await Promise.race([perform(), expired]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function readInvitation() {
  const invitations = new URLSearchParams(location.hash.slice(1)).getAll("invite");
  if (invitations.length) history.replaceState(null, "", location.pathname + location.search);
  return invitations.length === 1 && /^[a-f0-9]{64}$/.test(invitations[0]) ? invitations[0] : null;
}

async function showOpenSignup() {
  const availability = await request("signup/availability");
  if (availability?.emailCodeSignup !== true) return false;

  const start = byId("open-signup-request");
  const finish = byId("open-signup-finish");
  const email = byId("signup-email");
  const code = byId("signup-code");
  const password = byId("signup-password");
  const confirm = byId("signup-confirm");
  const change = byId("signup-change-email");
  const resend = byId("signup-resend-code");
  const startButton = start.querySelector('button[type="submit"]');
  const finishButton = finish.querySelector('button[type="submit"]');
  const retryDelay = 60_000;
  let pending;
  let working = false;
  let retryTimer;

  function syncResend() {
    clearTimeout(retryTimer);
    const delay = pending ? pending.retryAt - performance.now() : 0;
    resend.disabled = working || !pending || delay > 0;
    if (delay > 0) retryTimer = setTimeout(syncResend, Math.ceil(delay));
  }

  async function receiptFor(destination) {
    const receipt = await request("signup/code/request", { email: destination });
    if (!/^[a-f0-9]{32}$/.test(receipt?.flow ?? "")) throw new Error();
    return { email: destination, flow: receipt.flow, retryAt: performance.now() + retryDelay };
  }

  function showCode() {
    email.value = pending.email;
    byId("signup-destination").textContent = `Step 2 of 2 · Verify ${pending.email} and choose a password.`;
    start.hidden = true;
    finish.hidden = false;
    finishButton.disabled = false;
    syncResend();
    message("If this email can be used to sign up, check your inbox for a six-digit verification code.");
    code.focus();
  }

  start.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (startButton.disabled) return;
    const destination = email.value.trim();
    if (pending?.email.toLowerCase() === destination.toLowerCase()) {
      showCode();
      return;
    }
    startButton.disabled = true;
    email.readOnly = true;
    message("Requesting a verification code…");
    try {
      pending = await receiptFor(destination);
      finish.reset();
      showCode();
    } catch {
      message("Could not start signup. Try again shortly.", true);
      email.focus();
    } finally {
      email.readOnly = false;
      startButton.disabled = false;
    }
  });

  resend.addEventListener("click", async () => {
    if (resend.disabled || working || !pending) return;
    working = true;
    change.disabled = true;
    finishButton.disabled = true;
    pending.retryAt = performance.now() + retryDelay;
    syncResend();
    try {
      // A neutral reply does not say a new message was sent. Keeping a stable
      // flow lets a code from the earlier successful delivery still work.
      const next = await receiptFor(pending.email);
      if (next.flow !== pending.flow) code.value = "";
      pending = next;
      message("If you already have a code, use it. If this email can receive a new code, check your inbox.");
    } catch {
      message("Could not request a code again. You can still try a code you already received.", true);
    } finally {
      working = false;
      change.disabled = false;
      finishButton.disabled = false;
      syncResend();
      code.focus();
    }
  });

  change.addEventListener("click", () => {
    finish.reset();
    byId("signup-destination").textContent = "";
    finish.hidden = true;
    start.hidden = false;
    message("");
    email.focus();
  });

  finish.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (finishButton.disabled || working || !pending) return;
    if (!/^[0-9]{6}$/.test(code.value)) {
      message("Enter the six-digit verification code.", true);
      code.focus();
      return;
    }
    if (password.value !== confirm.value) {
      message("The passwords do not match.", true);
      confirm.focus();
      return;
    }
    const length = Array.from(password.value).length;
    if (length < 15 || length > 128) {
      message("Use a password with 15 to 128 characters.", true);
      password.focus();
      return;
    }
    working = true;
    finishButton.disabled = true;
    change.disabled = true;
    syncResend();
    message("");
    try {
      const account = await request("signup/code/finish", {
        email: pending.email, flow: pending.flow, code: code.value, password: password.value,
      });
      if (account?.role !== "member") throw new Error();
      finish.reset();
      start.reset();
      byId("signup-destination").textContent = "";
      pending = undefined;
      syncResend();
      location.replace("/sign-in/");
    } catch (error) {
      working = false;
      syncResend();
      message(error.status === 400 ? "This code is invalid or expired. Request a code again when the button is available." : "Could not finish signup. Try again shortly.", true);
      code.focus();
      finishButton.disabled = false;
      change.disabled = false;
    }
  });

  start.hidden = false;
  startButton.disabled = false;
  return true;
}

async function showForm() {
  const form = byId("account-form");
  const submit = form.querySelector("button");
  const password = byId("password");
  const signup = page === "signup";
  if (signup) {
    addEventListener("hashchange", () => {
      if (new URLSearchParams(location.hash.slice(1)).has("invite")) location.reload();
    });
  }
  const invite = signup ? readInvitation() : null;

  if (signup && !invite) {
    const paused = byId("signup-paused");
    const retry = byId("signup-retry");
    let checking = false;
    let opened = false;
    async function checkAvailability(event) {
      if (checking || opened) return;
      checking = true;
      retry.disabled = true;
      message("Checking signup availability…");
      try {
        if (await showOpenSignup()) {
          opened = true;
          paused.hidden = true;
          message("");
          if (event) byId("signup-email").focus();
          return;
        }
        message("Signup currently requires an invitation. Open your invitation link to create your account.");
      } catch {
        message("Could not check signup availability. Try again.", true);
      } finally {
        checking = false;
        if (!opened) {
          paused.hidden = false;
          retry.disabled = false;
        }
      }
    }
    retry.addEventListener("click", checkAvailability);
    await checkAvailability();
    return;
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const confirmation = byId("confirm-password");
    if (confirmation && password.value !== confirmation.value) {
      message("The passwords do not match.", true);
      confirmation.focus();
      return;
    }
    if (signup) {
      const length = Array.from(password.value).length;
      if (length < 15 || length > 128) {
        message("Use a password with 15 to 128 characters.", true);
        password.focus();
        return;
      }
    }
    submit.disabled = true;
    message("");
    try {
      const data = signup
        ? { invite, password: password.value }
        : { identifier: byId("identifier").value.trim(), password: password.value };
      await request(page, data);
      form.reset();
      location.replace("/account/");
    } catch (error) {
      message(error.status ? error.message : "Could not reach bapX. Try again.", true);
      password.focus();
      submit.disabled = false;
    }
  });

  if (!signup) {
    try {
      await request("session");
      location.replace("/account/");
      return;
    } catch (error) {
      if (error.status !== 401) message("Could not check your session. You can still try signing in.", true);
    }
  }
  form.hidden = false;
  submit.disabled = false;
}

function displayManagement(open) {
  byId("account-view").hidden = open;
  byId("admin-workspace").hidden = !open;
  byId("show-admin").setAttribute("aria-pressed", String(open));
  byId("show-account").setAttribute("aria-pressed", String(!open));
}

function displayIdentity(account) {
  byId("account-identifier").textContent = account.identifier;
  byId("show-admin").hidden = account.role !== "operator";
  byId("account-navigation").hidden = false;
  byId("account-details").hidden = false;
}

function showBusinessProfile(accountId, isInvalidated, invalidateAccount) {
  const section = byId("business-profile");
  const form = byId("business-profile-form");
  const heading = byId("profile-heading");
  const feedback = byId("profile-status");
  const name = byId("organization-name");
  const details = byId("business-details");
  const retry = byId("profile-retry");
  const draftReview = byId("profile-draft-review");
  const draftName = byId("profile-draft-name");
  const draftDetails = byId("profile-draft-details");
  const applyDraft = byId("profile-use-draft");
  const dismissDraft = byId("profile-dismiss-draft");
  const save = form.querySelector("button");
  // A locally held draft is shown only after a fresh same-member profile read.
  // It is never stored in browser persistence, sent elsewhere or auto-applied.
  let pendingDraft = null;
  let loadedValues = null;
  let revision = null;
  let loaded = false;
  let working = false;
  let generation = 0;
  let verification;
  let verificationVersion = 0;
  let obscured = document.hidden;
  let pageAway = false;

  function syncForm() {
    form.hidden = isInvalidated() || !loaded || obscured;
    retry.hidden = isInvalidated() || loaded || working;
    retry.disabled = working || isInvalidated();
    save.disabled = name.disabled = details.disabled = working || !loaded || isInvalidated();
    const showDraft = !form.hidden && !working && Boolean(pendingDraft);
    draftReview.hidden = !showDraft;
    applyDraft.disabled = dismissDraft.disabled = !showDraft;
    draftName.textContent = showDraft ? pendingDraft.organizationName : "";
    draftDetails.textContent = showDraft ? pendingDraft.businessDetails : "";
  }
  function clearProfile(preserveDraft = false) {
    // Clear, rather than just hide, values when identity cannot be established.
    generation++;
    if (!preserveDraft) pendingDraft = null;
    loadedValues = null;
    loaded = false;
    revision = null;
    name.value = details.value = "";
    heading.textContent = "Set up your business profile";
    syncForm();
  }
  function showError(error) {
    feedback.textContent = error.status ? error.message : "Could not reach bapX. Try again.";
    feedback.classList.toggle("account-error", true);
  }
  async function sameSession(fresh = false) {
    if (isInvalidated()) return false;
    // Only passive polling may share a read. A focus/restore or profile
    // response needs a session read sent after that event.
    if (verification && !fresh) return verification;
    const version = ++verificationVersion;
    verification = (async () => {
      try {
        const latest = await request("session");
        if (isInvalidated() || version !== verificationVersion) return false;
        if (latest?.id !== accountId || latest?.role !== "member") {
          invalidateAccount();
          return false;
        }
        byId("account-identifier").textContent = latest.identifier;
        return version;
      } catch (error) {
        if (isInvalidated() || version !== verificationVersion) return false;
        if (error.status === 401) {
          invalidateAccount(true);
          return false;
        }
        // Preserve the member's latest unsaved edits privately in memory,
        // then clear all visible fields until a fresh same-member profile read.
        captureUnsavedDraft();
        clearProfile(true);
        byId("account-identifier").textContent = "";
        showError(new Error("Could not reach bapX. Try again."));
        return false;
      } finally {
        if (version === verificationVersion) verification = undefined;
      }
    })();
    return verification;
  }
  function verifiedNow(version) {
    return version !== false && version === verificationVersion && !isInvalidated();
  }
  function revealVerified(version) {
    if (!verifiedNow(version) || document.hidden || pageAway) return false;
    obscured = false;
    return true;
  }
  function requireReloadAfterUnconfirmedSave(attempt, submitted = null, error = null) {
    if (isInvalidated() || generation !== attempt) return;
    pendingDraft = submitted;
    clearProfile(true);
    feedback.textContent = error?.status === 409
      ? "Your profile changed. Reload to review the latest version before saving."
      : "Could not confirm the save. Reload your profile before trying again.";
    feedback.classList.toggle("account-error", true);
  }
  function captureUnsavedDraft() {
    if (!loaded || !loadedValues || isInvalidated()) return;
    const draft = { organizationName: name.value.trim(), businessDetails: details.value.trim() };
    if (draft.organizationName !== loadedValues.organizationName || draft.businessDetails !== loadedValues.businessDetails) {
      pendingDraft = draft;
    }
  }
  function populate(profile) {
    name.value = profile?.organizationName ?? "";
    details.value = profile?.businessDetails ?? "";
    loadedValues = { organizationName: name.value, businessDetails: details.value };
    heading.textContent = profile ? "Your business profile" : "Set up your business profile";
    validateText();
  }
  function validateText() {
    // HTML maxlength counts UTF-16 code units; Rust validates Unicode scalar
    // values. Use the same scalar bounds, including supplementary characters.
    let valid = true;
    for (const [field, limit] of [[name, 100], [details, 240]]) {
      const over = Array.from(field.value.trim()).length > limit;
      field.setCustomValidity(over ? `Use at most ${limit} characters.` : "");
      valid = valid && !over;
    }
    return valid;
  }
  async function load() {
    if (working || isInvalidated()) return;
    working = true;
    clearProfile(true);
    const attempt = generation;
    feedback.textContent = "";
    feedback.classList.toggle("account-error", false);
    try {
      const current = await request("business-profile");
      if (isInvalidated() || generation !== attempt) return;
      if (current.accountId !== accountId) {
        invalidateAccount();
        return;
      }
      const verified = await sameSession(true);
      if (!verifiedNow(verified) || generation !== attempt) return;
      revision = current.revision;
      populate(current.profile);
      if (pendingDraft && current.profile?.organizationName === pendingDraft.organizationName
        && current.profile?.businessDetails === pendingDraft.businessDetails) pendingDraft = null;
      loaded = true;
      revealVerified(verified);
    } catch (error) {
      // A storage error does not establish that the account is still ours.
      const verified = await sameSession(true);
      if (verifiedNow(verified) && generation === attempt) showError(error);
    } finally {
      working = false;
      syncForm();
    }
  }

  section.hidden = false;
  retry.addEventListener("click", () => void load());
  applyDraft.addEventListener("click", () => {
    if (!pendingDraft || !loaded || working || obscured || isInvalidated()) return;
    name.value = pendingDraft.organizationName;
    details.value = pendingDraft.businessDetails;
    pendingDraft = null;
    validateText();
    feedback.textContent = "Previous draft restored. Review it before saving.";
    feedback.classList.toggle("account-error", false);
    syncForm();
  });
  dismissDraft.addEventListener("click", () => {
    if (!loaded || working || obscured || isInvalidated()) return;
    pendingDraft = null;
    syncForm();
  });
  name.addEventListener("input", validateText);
  details.addEventListener("input", validateText);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!loaded || working || isInvalidated() || obscured) return;
    if (!validateText()) {
      form.reportValidity();
      return;
    }
    working = true;
    syncForm();
    const attempt = generation;
    const submitted = { organizationName: name.value.trim(), businessDetails: details.value.trim() };
    feedback.textContent = "";
    try {
      const saved = await request("business-profile", {
        accountId, expectedRevision: revision, ...submitted,
      });
      obscure();
      const verified = await sameSession(true);
      if (!verifiedNow(verified) || generation !== attempt) {
        requireReloadAfterUnconfirmedSave(attempt);
        return;
      }
      revision = saved.revision;
      pendingDraft = null;
      populate(saved.profile);
      revealVerified(verified);
      const uncertain = saved.state === "durabilityUnconfirmed";
      feedback.classList.toggle("account-error", uncertain);
      if (uncertain) feedback.textContent = "Changes are visible, but durable storage could not be confirmed. A fresh read can confirm the visible value, not durable storage.";
      else feedback.textContent = saved.state === "unchanged" ? "Business profile is up to date." : "Business profile saved.";
    } catch (error) {
      obscure();
      const verified = await sameSession(true);
      if (verifiedNow(verified) && generation === attempt) {
        if (error.status === 409 || !Number.isInteger(error.status) || error.status >= 500) {
          // A conflict or ambiguous response may mean the revision changed.
          // Retain only this verified member's submitted draft, privately,
          // and require a fresh read before allowing another POST.
          requireReloadAfterUnconfirmedSave(attempt, submitted, error);
        } else {
          revealVerified(verified);
          showError(error);
        }
      } else {
        requireReloadAfterUnconfirmedSave(attempt);
      }
    } finally {
      working = false;
      syncForm();
    }
  });

  async function checkVisibleSession(fresh = false) {
    if (document.hidden || pageAway || isInvalidated()) return;
    const verified = await sameSession(fresh);
    if (revealVerified(verified)) syncForm();
  }
  function obscure() {
    // Invalidate any read started before this visibility boundary. Existing
    // waiters may complete, but cannot restore private values or visibility.
    verificationVersion++;
    verification = undefined;
    obscured = true;
    byId("account-identifier").textContent = "";
    syncForm();
  }
  // Storage notifications can be blocked. BroadcastChannel handles that case
  // immediately, and these checks also work if both channels are unavailable.
  addEventListener("focus", () => { obscure(); void checkVisibleSession(true); });
  document.addEventListener("visibilitychange", () => {
    obscure();
    if (!document.hidden) void checkVisibleSession(true);
  });
  addEventListener("pagehide", () => { pageAway = true; obscure(); });
  addEventListener("pageshow", (event) => {
    pageAway = false;
    if (event.persisted) { obscure(); void checkVisibleSession(true); }
  });
  setInterval(() => void checkVisibleSession(), 15_000);
  void load();
  return () => {
    // Invalidate outstanding profile results as well as the local draft.
    // If sign-out fails, the member must reload before another mutation.
    clearProfile();
  };
}

async function showAccount() {
  let invalidated = false;
  let discardPrivateDraft;
  function invalidateAccount(signIn = false) {
    if (invalidated) return;
    invalidated = true;
    discardPrivateDraft?.();
    byId("account-identifier").textContent = "";
    byId("organization-name").value = "";
    byId("business-details").value = "";
    byId("profile-heading").textContent = "Set up your business profile";
    byId("profile-draft-name").textContent = "";
    byId("profile-draft-details").textContent = "";
    byId("profile-draft-review").hidden = true;
    byId("business-profile").hidden = true;
    byId("business-profile-form").hidden = true;
    byId("account-details").hidden = true;
    byId("account-navigation").hidden = true;
    byId("admin-workspace").hidden = true;
    if (signIn) location.replace("/sign-in/");
    else location.reload();
  }
  addEventListener("storage", (event) => {
    if (event.key === sessionChange) invalidateAccount();
  });
  sessionChannel?.addEventListener("message", () => invalidateAccount());
  message("Checking your session…");
  const adminButton = byId("show-admin");
  byId("show-account").addEventListener("click", () => displayManagement(false));
  adminButton.addEventListener("click", async () => {
    adminButton.disabled = true;
    try {
      const account = await request("session");
      if (invalidated) return;
      displayIdentity(account);
      if (account.role !== "operator") {
        message("Your bapX account does not have operator access.", true);
        displayManagement(false);
        return;
      }
      displayManagement(true);
      dispatchEvent(new CustomEvent("bapx:open-admin", { detail: account.identifier }));
      byId("management").focus();
    } catch (error) {
      if (error.status === 401) location.replace("/sign-in/");
      else message("Could not check your Admin access. Try again.", true);
    } finally {
      adminButton.disabled = false;
    }
  });
  addEventListener("bapx:admin-access-denied", () => {
    displayManagement(false);
    byId("show-admin").hidden = true;
    message("Your bapX account does not have operator access.", true);
  });
  try {
    const account = await request("session");
    if (invalidated) return;
    displayIdentity(account);
    if (account.role === "member") discardPrivateDraft = showBusinessProfile(account.id, () => invalidated, invalidateAccount);
    message("");
  } catch (error) {
    if (invalidated) return;
    if (error.status === 401) location.replace("/sign-in/");
    else message("Could not load your account. Refresh to try again.", true);
  }
  byId("account-sign-out").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    // Signing out explicitly abandons the previous same-member draft.
    discardPrivateDraft?.();
    try {
      await request("sign-out", {});
      invalidateAccount(true);
    } catch (error) {
      if (error.status === 401) invalidateAccount(true);
      else message("Could not sign out. Try again.", true);
      button.disabled = false;
    }
  });
}

if (page === "account") void showAccount();
else void showForm();
