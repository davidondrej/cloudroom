import { brandLockup, brandStylesheet, faviconLinks } from "./brand.ts";
import { landingFaq, landingHero, runModes } from "./landing.ts";
import { sessionWalkthrough } from "./walkthrough.ts";
import { signInUrl, signupUrl } from "./auth/pages.ts";

const website = "https://bapx.in";
const webApp = "https://app.bapx.in/";
const docs = "https://docs.bapx.in";
const mediaHub = "https://mediahub.bapx.in/";
const source = "https://github.com/getwinharris/agency";
const contact = "bapxmediahub@gmail.com";

const landingLinks = [
  ["Product", `${website}/#how-it-works`],
  ["Open web app", webApp],
  ["Pricing", "/pricing/"],
  ["Docs", `${docs}/`],
  ["Media Hub", mediaHub],
  ["Sign in", signInUrl],
  ["Create account", signupUrl],
];

const projectPaths = [
  {
    id: "coding",
    label: "Run a coding agent",
    title: "Work in your repository",
    description: "Connect the desktop app to a private Linux Core. Run Codex on that machine and reopen the remote session when you reconnect.",
    action: "Set up a private Core",
    href: `${docs}/#private-core`,
  },
  {
    id: "websites",
    label: "Build a website",
    title: "Scope a website with MediaHub",
    description: "Tell us what the site needs to do, who it serves, and whether you need booking, commerce, or an editor.",
    action: "Start a website brief",
    href: `${mediaHub}?service=websites#brief`,
  },
  {
    id: "automation",
    label: "Automate a workflow",
    title: "Show us the task you repeat",
    description: "Share what starts the workflow, which tools it uses, and where a person needs to review the result.",
    action: "Start an automation brief",
    href: `${mediaHub}?service=automation#brief`,
  },
];

function projectGuide() {
  const choices = projectPaths.map(({ id, label }, index) => (
    `<button type="button" data-project-path="${id}" aria-controls="path-${id}" aria-pressed="${index === 0}">${label}</button>`
  )).join("");
  const panels = projectPaths.map(({ id, label, title, description, action, href }) => (
    `<article class="project-panel" id="path-${id}" data-project-panel="${id}">
      <h3><span class="project-panel-label">${label}</span>${title}</h3>
      <p>${description}</p>
      <a class="button button-secondary" href="${href}">${action} <span class="arrow" aria-hidden="true"></span></a>
    </article>`
  )).join("");

  return `<section class="project-guide" id="start" aria-labelledby="project-heading" data-project-guide>
    <h2 id="project-heading">Choose a starting point.</h2>
    <div class="project-layout">
      <div class="project-choices" role="group" aria-label="Project type" hidden>${choices}</div>
      <div class="project-panels">${panels}</div>
    </div>
  </section>`;
}

function brand(surface: "Agents" | "Docs") {
  return brandLockup("brand", 120, surface === "Docs" ? "Docs" : undefined);
}

function landingMenu() {
  const links = landingLinks.map(([label, href]) => `<a href="${href}">${label}</a>`).join("");
  return `<nav class="landing-desktop-nav" aria-label="Main">${links}</nav>
  <details class="landing-mobile-menu" data-landing-menu>
    <summary>Menu</summary>
    <nav aria-label="Main">${links}</nav>
  </details>`;
}

export function page({
  title, description, canonical, body, surface = "Agents", landing = false,
}: {
  title: string;
  description: string;
  canonical: string;
  body: string;
  surface?: "Agents" | "Docs";
  landing?: boolean;
}) {
  return `<!doctype html>
<html lang="en-IN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <meta name="description" content="${description}">${landing ? `
  <meta property="og:title" content="${title}">
  <meta property="og:site_name" content="bapX">
  <meta property="og:description" content="${description}">
  <meta name="twitter:title" content="${title}">` : ""}
  ${brandStylesheet}
  <meta name="theme-color" content="#0a090e">${landing ? `
  <link rel="stylesheet" href="/brand/landing-nav.css">
  <script src="/brand/landing-nav.js" defer></script>` : ""}
  <link rel="canonical" href="${canonical}">
  ${faviconLinks}
  <link rel="stylesheet" href="/site.css?v=${landing ? "agent-worktree-demo" : "violet-accent"}">${landing ? `
  <link rel="stylesheet" href="/brand/hero-worktrees.css?v=agent-worktrees">
  <link rel="stylesheet" href="/brand/agent-swap-motion.css?v=agent-worktrees">
  <link rel="stylesheet" href="/brand/disclosures-motion.css?v=agent-worktrees">` : ""}
${surface === "Docs" ? '  <link rel="stylesheet" href="/docs.css">\n' : ""}</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="shell site-header${landing ? " landing-header" : ""}">
  ${brand(surface)}
  ${landing ? landingMenu() : `<nav aria-label="Main">
    <a href="${website}/#how-it-works">How it works</a>
    <a href="${docs}/"${surface === "Docs" ? ' aria-current="page"' : ""}>Docs</a>
    <a href="${mediaHub}">MediaHub</a>
    <a href="${source}">GitHub <span class="arrow" aria-hidden="true"></span></a>
    <a href="${signInUrl}">Sign in</a><a href="${signupUrl}">Create account</a>
  </nav>`}
</header>
${body}
<footer class="shell site-footer">
  ${brand(surface)}
  <nav aria-label="Footer">
    <a href="${docs}/">Docs</a>
    <a href="${mediaHub}">MediaHub</a>
    <a href="${webApp}">Open web app</a>
    <a href="${website}/pricing/">Pricing</a>
    <a href="${website}/privacy/">Privacy</a>
    <a href="mailto:${contact}">Contact</a>
  </nav>
</footer>
</body>
</html>`;
}

export function publicPages() {
  return {
    "index.html": page({
      title: "bapX",
      description: "Run Codex and other native coding agents locally or on your private Linux Core with bapX.",
      canonical: `${website}/`,
      landing: true,
      body: `<main id="main" class="shell landing-main">
  ${landingHero(docs)}
  ${sessionWalkthrough()}
  ${runModes(docs)}
  ${projectGuide()}
  ${landingFaq(docs)}
</main>
<script src="/brand/session-demo.js?v=agent-worktree-demo" defer></script>
<script src="/brand/project-paths.js" defer></script>`,
    }),
    // Preserve old bookmarks without offering or advertising native installers.
    "download/index.html": `<!doctype html>
<html lang="en-IN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <meta http-equiv="refresh" content="0;url=${webApp}">
  <title>Open bapX on the web</title>
</head>
<body><main>
  <h1>Open bapX on the web</h1>
  <p>If the page does not open automatically, <a href="${webApp}">open the bapX web app</a>.</p>
</main></body>
</html>`,
    "pricing/index.html": page({
      title: "bapX pricing",
      description: "Storage-based pricing for planned bapX Cloud hosting.",
      canonical: `${website}/pricing/`,
      landing: true,
      body: `<link rel="stylesheet" href="/brand/downloads.css">
<main id="main" class="shell download-page">
  <header class="download-intro">
    <h1>bapX pricing</h1>
    <p>Compare monthly Cloud plans for hosting, workspace storage and business email. Public launch is planned for 5 February 2027 (IST). Allowances are proposed and checkout is closed.</p>
  </header>
  <section class="download-grid" aria-label="bapX plans">
    <article class="download-card">
      <h2>Smart</h2>
      <p class="download-pending"><span aria-hidden="true"></span>Coming soon</p>
      <p><strong>₹500/month</strong></p>
      <p>1 website · 3 people</p><p>5 GB shared workspace</p><p>Up to 1 claimable 500 MB mailbox (0.5 GB total mail storage)</p>
    </article>
    <article class="download-card">
      <h2>Pro</h2>
      <p class="download-pending"><span aria-hidden="true"></span>Coming soon</p>
      <p><strong>₹2,000/month</strong></p>
      <p>10 websites · 5 people</p><p>25 GB shared workspace, including 5 GB bonus</p><p>Up to 10 claimable 500 MB mailboxes (5 GB total mail storage)</p>
    </article>
    <article class="download-card">
      <h2>Max</h2>
      <p class="download-pending"><span aria-hidden="true"></span>Coming soon</p>
      <p><strong>₹5,000/month</strong></p>
      <p>25 websites · 10 people</p><p>62.5 GB shared workspace, including a 25% bonus</p><p>Up to 25 claimable 500 MB mailboxes (12.5 GB total mail storage)</p>
    </article>
  </section>
  <section class="download-next download-card">
    <div><h2>Workspace storage and add-ons</h2><p>Your shared workspace holds project and website files, media uploads, and saved exports. Rendering and compute allowances remain pending before paid checkout opens.</p><p>Additional shared workspace storage costs ₹39/month per GB. Each additional 1 GB mailbox costs ₹49/month and has its own login. Each extra GB added to an existing mailbox costs ₹49/month.</p>
    <p>Paid checkout is not open yet. Hosted-site email remains planned and is separate from account verification email. One claimable 500 MB mailbox per eligible paid hosted website with a unique verified custom domain. Aliases or additional domains on the same website do not create another included mailbox. Mail storage is separate from shared workspace storage. There is no free bapX hosting plan or trial.</p></div>
  </section>
  <section class="download-next download-card">
    <div><h2>Custom Enterprise</h2><p>Discuss a dedicated VM or deployment on your own server.</p></div>
    <div class="download-next-links"><a href="mailto:${contact}?subject=bapX%20Enterprise%20inquiry">Contact sales</a></div>
  </section>
  <p>Use your own authorized, supported agent plan or API key. Your AI provider’s own charges remain separate; no separate bapX AI-credit subscription or additional generation-service subscription is required for the planned launch. <a href="https://docs.bapx.in/release-notes/#pending">Check release and signup status</a>.</p>
  <div class="download-next-links"><a href="${webApp}">Open your web account</a></div>
</main>`,
    }),
    "privacy/index.html": page({
      title: "Privacy | bapX",
      description: "How bapX handles account information and MediaHub project briefs.",
      canonical: `${website}/privacy/`,
      body: `<main id="main" class="shell document">
  <h1>Privacy</h1>
  <section><h2>bapX accounts</h2><p>When you accept an invitation, we keep the invited email address and a password hash to operate your account. If you save a business profile, we also keep your organization name and description with your account. We use a secure browser cookie to keep you signed in. You can sign out from your account page.</p></section>
  <section><h2>Docs search</h2><p>Search terms stay in your browser. If guide search fails, the browser reports a failure category to bapX without sending the search text, account information or cookies.</p></section>
  <section><h2>MediaHub project briefs</h2><p>When you send a brief, we store the contact and project information you provide, your consent and limited source context such as campaign parameters, referrer and device category. We use it to review and respond to your engagement request. Your brief is only complete after the server validates and saves it.</p></section>
  <section><h2>Access and retention</h2><p>Only authorised bapX operators can access stored briefs. We keep them as long as needed to review or deliver the engagement and meet operational and legal obligations.</p></section>
  <section><h2>Your choices</h2><p>For access, correction or deletion requests, write to <a href="mailto:${contact}">${contact}</a>.</p></section>
</main>`,
    }),
  };
}
