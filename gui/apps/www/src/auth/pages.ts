import { brandLockup, brandStylesheet, faviconLinks } from "../brand.ts";
import { adminWorkspace } from "../admin/pages.ts";

const origin = "https://bapx.in";
export const signupUrl = `${origin}/signup/`;
export const signInUrl = `${origin}/sign-in/`;

function accountPage(route: "sign-in" | "signup" | "account", title: string, content: string) {
  const signedInPage = route === "account";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta name="referrer" content="no-referrer">
  <title>${title} | bapX</title>
  <link rel="canonical" href="${origin}/${route}/">
  ${brandStylesheet}
  ${faviconLinks}
  <link rel="stylesheet" href="/site.css">
  <link rel="stylesheet" href="/auth/index.css">${signedInPage ? `
  <link rel="stylesheet" href="/auth/management.css">
  <script type="module" src="/admin/index.js"></script>` : ""}
  <script type="module" src="/auth/index.js"></script>
</head>
<body data-account-page="${route}">
  <a class="skip" href="#main">Skip to content</a>
  <header class="shell site-header">
    ${brandLockup("brand", 120)}${signedInPage ? `
    <nav class="account-menu" id="account-navigation" aria-label="Account navigation" hidden>
      <button type="button" id="show-account" aria-controls="account-view" aria-pressed="true">Account</button>
      <button type="button" id="show-admin" aria-controls="admin-workspace" aria-pressed="false" hidden>Admin</button>
      <a href="https://docs.bapx.in/#guide-search">Search bapX help</a>
    </nav>` : `
    <nav aria-label="Account navigation">
      ${route === "sign-in" ? '<a href="/signup/">Create account</a>' : '<a href="/sign-in/">Sign in</a>'}
    </nav>`}
  </header>
  <main id="main">
    <div class="account-layout" id="account-view">
      <section class="account-card" aria-labelledby="account-heading">
        <h1 id="account-heading">${title}</h1>
        ${content}
        <p id="account-status" class="account-status" role="status"></p>
        <noscript><p>Enable JavaScript to use your bapX account.</p></noscript>
      </section>
    </div>
    ${signedInPage ? adminWorkspace(true) : ""}
  </main>
  <footer class="shell site-footer"><nav aria-label="Footer">
    <a href="https://docs.bapx.in/">Docs</a>
    <a href="/privacy/">Privacy</a>
  </nav></footer>
</body>
</html>`;
}

export function accountPages(): Record<string, string> {
  return {
    "sign-in/index.html": accountPage("sign-in", "Sign in to bapX", `
      <form class="account-form" id="account-form" method="post" action="/api/auth/sign-in">
        <label for="identifier">Email or username</label>
        <input id="identifier" name="identifier" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="254" required>
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" required>
        <button class="button button-primary" type="submit" disabled>Sign in</button>
      </form>`),
    "signup/index.html": accountPage("signup", "Create your bapX account", `
      <aside class="launch-notice" aria-label="Before you sign up">
        <strong>Public launch planned for 5 February 2027 (IST)</strong>
        <span>Pre-launch test accounts are temporary. Save a copy of anything you want to keep; wait until launch to create a permanent account.</span>
      </aside>
      <p class="account-help">Creating an account does not include hosting or start billing.</p>
      <form class="account-form" id="account-form" method="post" action="/api/auth/signup" hidden>
        <p class="account-help" id="password-help">Choose a password with at least 15 characters.</p>
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="new-password" aria-describedby="password-help" maxlength="256" required>
        <label for="confirm-password">Confirm password</label>
        <input id="confirm-password" type="password" autocomplete="new-password" maxlength="256" required>
        <button class="button button-primary" type="submit" disabled>Create account</button>
      </form>
      <div id="signup-paused" hidden>
        <p class="account-help">Already have a bapX account? <a href="/sign-in/">Sign in</a></p>
        <button class="button button-secondary" id="signup-retry" type="button" disabled>Check availability again</button>
      </div>
      <form class="account-form" id="open-signup-request" method="post" action="/api/auth/signup/code/request" hidden>
        <p class="account-help">Step 1 of 2 · Verify your email address to create a bapX account.</p>
        <label for="signup-email">Email address</label>
        <input id="signup-email" name="email" type="email" autocomplete="email" autocapitalize="none" maxlength="254" required>
        <button class="button button-primary" type="submit" disabled>Request a code</button>
      </form>
      <form class="account-form" id="open-signup-finish" method="post" action="/api/auth/signup/code/finish" hidden>
        <p class="account-help" id="signup-destination"></p>
        <label for="signup-code">Verification code</label>
        <input id="signup-code" aria-describedby="signup-destination" name="code" type="text" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required>
        <p class="account-help" id="signup-password-help">Use 15 to 128 characters.</p>
        <label for="signup-password">Password</label>
        <input id="signup-password" name="password" type="password" autocomplete="new-password" aria-describedby="signup-password-help" maxlength="256" required>
        <label for="signup-confirm">Confirm password</label>
        <input id="signup-confirm" type="password" autocomplete="new-password" maxlength="256" required>
        <button class="button button-primary" type="submit" disabled>Create account</button>
        <p class="account-help" id="signup-retry-help">Wait at least one minute before requesting again. If you already have a code, use it. Another message may not be sent while a code is still valid, up to ten minutes.</p>
        <button class="button button-secondary" id="signup-resend-code" type="button" aria-describedby="signup-retry-help" disabled>Request a code again</button>
        <button class="button button-secondary" id="signup-change-email" type="button">Change email</button>
      </form>`),
    "account/index.html": accountPage("account", "Your bapX account", `
      <div class="account-details" id="account-details" hidden>
        <dl>
          <dt>Signed in as</dt>
          <dd id="account-identifier"></dd>
        </dl>
        <section id="business-profile" aria-labelledby="profile-heading" hidden>
          <h2 id="profile-heading">Set up your business profile</h2>
          <form id="business-profile-form" class="account-form" method="post" action="/api/auth/business-profile" hidden>
            <label for="organization-name">Organization name</label>
            <input id="organization-name" name="organizationName" autocomplete="organization" required>
            <label for="business-details">What does your business do?</label>
            <textarea id="business-details" name="businessDetails" rows="3" required></textarea>
            <button class="button button-primary" type="submit">Save business profile</button>
          </form>
          <p class="account-status" id="profile-status" role="status"></p>
          <button class="button button-secondary" id="profile-retry" type="button" hidden>Retry loading profile</button>
          <section id="profile-draft-review" aria-label="Previous unsaved draft" hidden>
            <h3>Previous draft</h3>
            <p class="account-help">Compare this draft with the latest saved profile above. Restoring it does not save changes.</p>
            <dl>
              <dt>Organization name</dt><dd id="profile-draft-name"></dd>
              <dt>Business description</dt><dd id="profile-draft-details"></dd>
            </dl>
            <button class="button button-secondary" id="profile-use-draft" type="button">Restore previous draft</button>
            <button class="button button-secondary" id="profile-dismiss-draft" type="button">Dismiss draft</button>
          </section>
        </section>
        <a href="https://docs.bapx.in/private-core/">Set up bapX Agents</a>
        <button class="button button-secondary" id="account-sign-out" type="button">Sign out</button>
      </div>`),
  };
}
