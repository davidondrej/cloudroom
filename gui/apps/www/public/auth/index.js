const byId = (id) => document.getElementById(id);
const page = document.body.dataset.accountPage;
const status = byId("account-status");

function message(text, error = false) {
  status.textContent = text;
  status.classList.toggle("account-error", error);
}

async function request(path, data) {
  const options = { credentials: "same-origin", cache: "no-store", redirect: "error" };
  if (data !== undefined) {
    options.method = "POST";
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(data);
  }
  const response = await fetch(`/api/auth/${path}`, options);
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(typeof payload?.message === "string" ? payload.message : "Your bapX account is temporarily unavailable. Try again.");
    error.status = response.status;
    throw error;
  }
  return payload;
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
    message("");
    try {
      pending = await receiptFor(destination);
      finish.reset();
      showCode();
    } catch {
      message("Could not start signup. Try again shortly.", true);
      email.focus();
    } finally {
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
    try {
      if (await showOpenSignup()) return;
      message("Signup currently requires an invitation. Open your invitation link to create your account.");
    } catch {
      message("Could not check signup availability. Refresh to try again.", true);
    }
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

async function showAccount() {
  message("Checking your session…");
  const adminButton = byId("show-admin");
  byId("show-account").addEventListener("click", () => displayManagement(false));
  adminButton.addEventListener("click", async () => {
    adminButton.disabled = true;
    try {
      const account = await request("session");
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
    displayIdentity(await request("session"));
    message("");
  } catch (error) {
    if (error.status === 401) location.replace("/sign-in/");
    else message("Could not load your account. Refresh to try again.", true);
  }
  byId("account-sign-out").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await request("sign-out", {});
      location.replace("/sign-in/");
    } catch (error) {
      if (error.status === 401) location.replace("/sign-in/");
      else message("Could not sign out. Try again.", true);
      button.disabled = false;
    }
  });
}

if (page === "account") void showAccount();
else void showForm();
