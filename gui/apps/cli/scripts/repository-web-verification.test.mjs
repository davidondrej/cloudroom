import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const launcher = fileURLToPath(new URL("../bin/bapx-cli", import.meta.url));
const revision = "a".repeat(40);
const previewPath = "/brand/guided-workspace/workspace-preview.html";
const previewAsset = "/brand/guided-workspace/assets/workspace-preview-hJ6_6Z1A.js";
const mailboxEligibility = "One claimable 500 MB mailbox per eligible paid hosted website with a unique verified custom domain. Aliases or additional domains on the same website do not create another included mailbox. Mail storage is separate from shared workspace storage.";
const homePlans = `<div data-price-route="all" class="credential-bapx-pricing">
    <p>Your API provider may charge separately.</p>
    <div><strong>bapX Smart</strong><span>₹500/month</span><small>Coming soon. 1 site, 3 people, 5 GB shared workspace and up to 1 claimable 500 MB mailbox (0.5 GB total mail storage).</small></div>
    <div><strong>bapX Pro</strong><span>₹2,000/month</span><small>Coming soon. 10 sites, 5 people, 25 GB shared workspace and up to 10 claimable 500 MB mailboxes (5 GB total mail storage).</small></div>
    <div><strong>bapX Max</strong><span>₹5,000/month</span><small>Coming soon. 25 sites, 10 people, 62.5 GB shared workspace and up to 25 claimable 500 MB mailboxes (12.5 GB total mail storage).</small></div>
    <p>Paid checkout is not open. ${mailboxEligibility}</p></div><div data-price-route="codex" hidden></div>`;
const pricing = `5 February 2027 (IST). Paid checkout is not open yet. There is no free bapX hosting plan or trial. Use your own authorized, supported agent plan or API key. Your AI provider’s own charges remain separate; no separate bapX AI-credit subscription or additional generation-service subscription is required for the planned launch. Rendering and compute allowances remain pending before paid checkout opens. Additional shared workspace storage costs ₹39/month per GB. Each additional 1 GB mailbox costs ₹49/month and has its own login. Each extra GB added to an existing mailbox costs ₹49/month. Hosted-site email remains planned. ${mailboxEligibility}
    <section class="download-grid" aria-label="bapX plans">
    <article class="download-card"><h2>Smart</h2><p>Coming soon</p><p>₹500/month</p><p>1 website · 3 people</p><p>5 GB shared workspace</p><p>Up to 1 claimable 500 MB mailbox (0.5 GB total mail storage)</p></article>
    <article class="download-card"><h2>Pro</h2><p>Coming soon</p><p>₹2,000/month</p><p>10 websites · 5 people</p><p>25 GB shared workspace, including 5 GB bonus</p><p>Up to 10 claimable 500 MB mailboxes (5 GB total mail storage)</p></article>
    <article class="download-card"><h2>Max</h2><p>Coming soon</p><p>₹5,000/month</p><p>25 websites · 10 people</p><p>62.5 GB shared workspace, including a 25% bonus</p><p>Up to 25 claimable 500 MB mailboxes (12.5 GB total mail storage)</p></article>
    </section><a href="https://app.bapx.in/">Open web app</a>`;
const signup = `5 February 2027 (IST). Creating an account does not include hosting or start billing.
    <form id="account-form" hidden></form><form id="open-signup-request" hidden></form><form id="open-signup-finish" hidden></form>`;
const homepage = `<h1 id="headline" class="hero">bapX</h1><div id="how-it-works"></div><div id="workflow"></div><iframe data-workspace-fixture sandbox="allow-scripts" src="${previewPath}?review=play-tour-v23"></iframe><div id="agent-access"></div><h2 id="faq">FAQ</h2><a href="https://app.bapx.in/">Open web app</a>5 February 2027 (IST). ${homePlans}`;
const previewMarkup = '<script src="./ephemeral-storage.js"></script>';
const previewHeaders = { "Content-Security-Policy": "sandbox allow-scripts; connect-src 'none'", "X-Frame-Options": "SAMEORIGIN" };
const routes = new Map();
for (const host of ["admin.bapx.in", "app.bapx.in", "bapx.in", "docs.bapx.in", "mediahub.bapx.in", "www.bapx.in"]) {
  routes.set(`${host}/healthz`, [200, JSON.stringify({ ready: true, service: "bapx-web", revision })]);
}
routes.set("app.bapx.in/?next=https://example.invalid/", [307, "", { Location: "https://bapx.in/account/" }]);
for (const path of ["/api/auth/session", "/api/admin/session", "/v1/sessions"]) {
  routes.set(`app.bapx.in${path}`, [404, "Not found"]);
}
for (const host of ["bapx.in", "www.bapx.in"]) {
  routes.set(`${host}/`, [200, homepage]);
  routes.set(`${host}/download/`, [200, '<meta http-equiv="refresh" content="0;url=https://app.bapx.in/"><a href="https://app.bapx.in/">Open bapX on the web</a>']);
  routes.set(`${host}/pricing/`, [200, pricing]);
}
routes.set(`bapx.in${previewPath}?review=play-tour-v23`, [200, previewMarkup, previewHeaders]);
routes.set(`bapx.in${previewAsset}`, [200, "console.log('preview');", { "Access-Control-Allow-Origin": "*" }]);
for (const icon of ["codex", "claude-code", "cursor", "hermes", "opencode", "pi"]) {
  routes.set(`bapx.in/brand/agents/${icon}.svg`, [200, "<svg></svg>"]);
}
routes.set("docs.bapx.in/", [200, 'bapX Agents documentation <a href="/release-notes/">release changelog</a>']);
routes.set("docs.bapx.in/build-from-source/", [200, "Source guide"]);
routes.set("docs.bapx.in/desktop-packaging/", [200, "<table>"]);
routes.set("docs.bapx.in/private-core/", [200, '<h2 id="1-install-tools-and-build">Install</h2><pre tabindex="0"><code>cargo</code></pre>']);
routes.set("docs.bapx.in/guide-search.js", [200, 'document.querySelector("#guide-search")']);
routes.set("docs.bapx.in/guide-index.json", [200, '[{"url":"/cloud-hosting/#connect-a-custom-domain","guide":"Cloud hosting help","title":"Connect a custom domain","text":"DNS"}]']);
const cloudGuide = `<h2 id="inspect-a-hosted-website">Inspect a hosted website</h2><a href="https://app.bapx.in/">App</a> ${mailboxEligibility} Up to 1 × 500 MB (0.5 GB total). Up to 10 × 500 MB (5 GB total). Up to 25 × 500 MB (12.5 GB total). Extra shared workspace storage is ₹39 per GB per month. Each additional 1 GB mailbox costs ₹49 per month and has its own login. Each extra GB added to an existing mailbox costs ₹49 per month. Provisioning and public send/receive are not live.`;
routes.set("docs.bapx.in/cloud-hosting/", [200, cloudGuide]);
routes.set("docs.bapx.in/project-skills/", [200, '<h2 id="install-an-agency-skill-in-native-agents">Install</h2>']);
routes.set("docs.bapx.in/release-notes/", [200, `<h2>Verified web deployments</h2><li>Served SHA <code>${revision}</code></li><h2>Pending</h2>`]);
routes.set("docs.bapx.in/docs.css", [200, "body {}"]);
routes.set("mediahub.bapx.in/clients/nebo-lifestyle-clinic/", [200, "Nebo Lifestyle Clinic"]);
routes.set("admin.bapx.in/", [200, '<h1 id="login-title">Sign in</h1>']);
for (const path of ["/sign-in/", "/account/"]) routes.set(`bapx.in${path}`, [200, "Account"]);
routes.set("bapx.in/signup/", [200, signup]);
routes.set("bapx.in/api/auth/signup/availability", [200, '{"emailCodeSignup":false}']);
for (const path of ["bapx.in/api/auth/session", "bapx.in/api/admin/session", "admin.bapx.in/api/admin/session"]) {
  routes.set(path, [401, "Sign in"]);
}
routes.set("docs.bapx.in/api/auth/session", [404, "Not found"]);
routes.set("bapx.in/mcp", [401, "", { "Cache-Control": "no-store" }]);
routes.set("bapx.in/admin/", [404, "Not found"]);
routes.set("bapx.in/favicon.svg", [308, "", { Location: "/brand/favicon.svg" }]);
for (const [path, name] of [
  ["bapx.in/brand/favicon.svg", "favicon.svg"],
  ["admin.bapx.in/favicon.ico", "favicon.ico"],
  ["admin.bapx.in/favicon-96x96.png", "favicon-96x96.png"],
  ["admin.bapx.in/brand/bapx-logo-main.svg", "bapx-logo-main.svg"],
]) routes.set(path, [200, readFileSync(new URL(`../../www/public/brand/${name}`, import.meta.url))]);

test("checkout CLI verifies a loopback image and fails on release drift", async (t) => {
  const requested = new Set();
  const responses = new Map(routes);
  const server = createServer((request, response) => {
    const path = `${request.headers.host}${request.url}`;
    requested.add(path);
    if (path === "bapx.in/mcp" && request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    if (path === `bapx.in${previewAsset}` && request.headers.origin !== "null") {
      response.writeHead(400).end("Expected preview iframe origin");
      return;
    }
    const [status, body, headers] = responses.get(path) ?? [500, "Unexpected route"];
    response.writeHead(status, headers).end(body);
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const invoke = (...args) => run(launcher, ["repo", "verify", "web", "--revision", revision, ...args], { timeout: 10000 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { stdout } = await invoke("--origin", origin);
  assert.match(stdout, /Public web smoke checks passed/);
  assert.deepEqual(requested, new Set(responses.keys()));

  for (const [label, path, result, message] of [
    ["wrong revision", "www.bapx.in/healthz", [200, JSON.stringify({ ready: true, service: "bapx-web", revision: "b".repeat(40) })], /www\.bapx\.in\/healthz: expected ready bapx-web/],
    ["escaping App redirect", "app.bapx.in/?next=https://example.invalid/", [307, "", { Location: "https://example.invalid/" }], /expected redirect to the bapX account/],
    ["App exposes a native session route", "app.bapx.in/v1/sessions", [200, "Opened"], /expected HTTP 404, received 200/],
    ["missing guide search script", "docs.bapx.in/guide-search.js", [200, "/* empty */"], /guide-search\.js: missing/],
    ["missing index section", "docs.bapx.in/guide-index.json", [200, "[]"], /guide-index\.json: missing/],
    ["invalid index structure", "docs.bapx.in/guide-index.json", [200, '{"url":"/cloud-hosting/#connect-a-custom-domain"}'], /invalid search sections/],
    ["missing guide heading", "docs.bapx.in/cloud-hosting/", [200, '<a href="https://app.bapx.in/">App</a>'], /cloud-hosting\/: missing id=/],
    ["missing guide account link", "docs.bapx.in/cloud-hosting/", [200, '<h2 id="inspect-a-hosted-website">Inspect</h2>'], /cloud-hosting\/: missing href=/],
    ["incomplete landing", "bapx.in/", [200, '<h1 id="headline">bapX</h1>'], /missing id="how-it-works"/],
    ["missing sandbox", "www.bapx.in/", [200, homepage.replace(' sandbox="allow-scripts"', "")], /missing sandbox/],
    ["missing preview version", "bapx.in/", [200, homepage.replace("?review=play-tour-v23", "")], /missing .*play-tour-v23/],
    ["legacy local demo", "www.bapx.in/", [200, homepage + '<div data-landing-tour></div>'], /unexpected local workspace fixture/],
    ["loopback fixture leak", "bapx.in/", [200, homepage + '<a href="http://127.0.0.1:18819/">Fixture</a>'], /unexpected local workspace fixture/],
    ["missing preview isolation", `bapx.in${previewPath}?review=play-tour-v23`, [200, previewMarkup], /missing preview sandbox policy/],
    ["missing frame protection", `bapx.in${previewPath}?review=play-tour-v23`, [200, previewMarkup, { ...previewHeaders, "X-Frame-Options": "DENY" }], /expected SAMEORIGIN/],
    ["missing storage shim", `bapx.in${previewPath}?review=play-tour-v23`, [200, "preview", previewHeaders], /missing .*ephemeral-storage/],
    ["missing preview asset", `bapx.in${previewAsset}`, [404, ""], /expected HTTP 200, received 404/],
    ["missing preview CORS", `bapx.in${previewAsset}`, [200, "preview"], /expected Access-Control-Allow-Origin/],
    ["installer page still advertised", "bapx.in/", [200, homepage + '<a href="/download/">Download</a>'], /native installers must not be promoted/],
    ["missing legacy web handoff", "bapx.in/download/", [200, "Open bapX on the web"], /missing content="0;url=/],
    ["paid Pricing status missing", "bapx.in/pricing/", [200, pricing.replace("Coming soon", "Available now")], /Smart missing Coming soon/],
    ["legacy free plan advertised on landing", "www.bapx.in/", [200, homepage + '<p>bapX Free</p>'], /obsolete Free plan/],
    ["legacy Free Pricing card", "www.bapx.in/pricing/", [200, pricing.replace('<h2>Smart</h2>', '<h2>Free</h2>')], /expected only Smart, Pro and Max/],
    ["extra Pricing plan", "bapx.in/pricing/", [200, pricing.replace("</section>", '<article class="download-card"><h2>Trial</h2></article></section>')], /expected only Smart, Pro and Max/],
    ["incorrect Pricing copy", "www.bapx.in/pricing/", [200, pricing.replace("₹500/month", "₹700/month")], /Smart missing ₹500\/month/],
    ["incorrect Smart mailbox allowance", "www.bapx.in/", [200, homepage.replace("up to 1 claimable 500 MB mailbox (0.5 GB total mail storage)", "1 planned 1 GB business mailbox")], /obsolete mailbox allowance or price/],
    ["incorrect Pro mailbox allowance", "www.bapx.in/pricing/", [200, pricing.replace("Up to 10 claimable 500 MB mailboxes (5 GB total mail storage)", "Included mailbox allowance pending")], /obsolete mailbox allowance or price/],
    ["obsolete mailbox claim alongside current Pricing", "bapx.in/pricing/", [200, pricing + "<p>1 mailbox with 1 GB</p>"], /obsolete mailbox allowance or price/],
    ["obsolete mailbox claim alongside current homepage", "www.bapx.in/", [200, homepage + "<p>5 mailboxes with 1 GB each</p>"], /obsolete mailbox allowance or price/],
    ["obsolete mailbox claim alongside current guide", "docs.bapx.in/cloud-hosting/", [200, cloudGuide + " one business mailbox with one GB"], /obsolete mailbox allowance or price/],
    ["incorrect Max mailbox total", "www.bapx.in/pricing/", [200, pricing.replace("Up to 25 claimable 500 MB mailboxes (12.5 GB total mail storage)", "Up to 25 claimable 500 MB mailboxes (25 GB total mail storage)")], /Max missing Up to 25 claimable 500 MB mailboxes/],
    ["missing unique verified custom domain", "bapx.in/", [200, homepage.replace("unique verified custom domain", "domain")], /missing One claimable 500 MB mailbox/],
    ["incorrect workspace add-on", "www.bapx.in/pricing/", [200, pricing.replace("Additional shared workspace storage costs ₹39/month per GB", "Additional shared workspace storage costs ₹100/month per GB")], /missing Additional shared workspace storage costs ₹39/],
    ["incorrect guide workspace add-on", "docs.bapx.in/cloud-hosting/", [200, cloudGuide.replace("Extra shared workspace storage is ₹39 per GB per month", "Extra shared workspace storage is ₹100 per GB per month")], /missing .*Extra shared workspace storage/],
    ["incorrect mailbox add-on", "www.bapx.in/pricing/", [200, pricing.replace("Each additional 1 GB mailbox costs ₹49/month", "Each additional 1 GB mailbox costs ₹100/month")], /missing Each additional 1 GB mailbox costs ₹49/],
    ["missing mailbox expansion price", "bapx.in/pricing/", [200, pricing.replace("Each extra GB added to an existing mailbox costs ₹49/month", "Expansion price pending")], /missing Each extra GB added to an existing mailbox costs ₹49/],
    ["incorrect guide mailbox total", "docs.bapx.in/cloud-hosting/", [200, cloudGuide.replace("Up to 10 × 500 MB (5 GB total)", "Up to 10 × 1 GB (10 GB total)")], /missing Up to 10 × 500 MB/],
    ["missing authorized provider marker", "bapx.in/pricing/", [200, pricing.replace("Use your own authorized, supported agent plan or API key", "Use your own supported agent plan or API key")], /missing Use your own authorized/],
    ["obsolete separate rendering charge copy", "bapx.in/pricing/", [200, pricing.replace("Rendering and compute allowances remain pending before paid checkout opens", "Rendering charges, where applicable, are separate")], /missing Rendering and compute allowances remain pending/],
    ["required extra subscription copy", "bapx.in/pricing/", [200, pricing.replace("no separate bapX AI-credit subscription or additional generation-service subscription is required for the planned launch", "A separate bapX AI-credit subscription is required")], /missing no separate bapX AI-credit subscription/],
    ["missing existing provider billing marker", "bapx.in/pricing/", [200, pricing.replace("Your AI provider’s own charges remain separate", "Provider charges not stated")], /missing Your AI provider/],
    ["checkout opening copy", "bapx.in/pricing/", [200, pricing.replace("Paid checkout is not open yet", "Paid checkout is now open")], /missing Paid checkout is not open yet/],
    ["wrong launch date", "www.bapx.in/", [200, homepage.replace("5 February 2027 (IST)", "1 January 2027 (IST)")], /missing 5 February 2027/],
    ["legacy free account label", "bapx.in/signup/", [200, signup + '<button>Create free account</button>'], /obsolete Free plan/],
    ["unhidden signup form", "bapx.in/signup/", [200, signup.replace('id="open-signup-request" hidden', 'id="open-signup-request"')], /missing .*open-signup-request/],
    ["unexpected public signup activation", "bapx.in/api/auth/signup/availability", [200, '{"emailCodeSignup":true}'], /expected invitation-only signup/],
    ["anonymous MCP access", "bapx.in/mcp", [200, "Opened"], /expected HTTP 401, received 200/],
    ["cacheable MCP denial", "bapx.in/mcp", [401, ""], /expected an empty, uncacheable response/],
    ["anonymous Admin access", "bapx.in/api/admin/session", [200, "Opened"], /expected HTTP 401, received 200/],
    ["escaping favicon redirect", "bapx.in/favicon.svg", [308, "", { Location: "https://docs.bapx.in/brand/favicon.svg" }], /expected a permanent redirect/],
    ["wrong favicon bytes", "admin.bapx.in/favicon.ico", [200, "changed"], /asset differs from favicon.ico/],
  ]) {
    await t.test(label, async () => {
      responses.set(path, result);
      try {
        await assert.rejects(invoke("--origin", origin), (error) => {
          assert.equal(error.code, 1);
          assert.match(error.stderr, message);
          return true;
        });
      } finally {
        responses.set(path, routes.get(path));
      }
    });
  }
  await assert.rejects(invoke("--origin", "https://bapx.in"), /must be a loopback HTTP origin/);
  await assert.rejects(invoke("--live", "--origin", origin), /Usage: bapx-cli repo verify web/);
});

test("mirrored credential routes keep input and output pulses in their semantic direction", () => {
  const landing = readFileSync(new URL("../../www/src/recovered-homepage.html", import.meta.url), "utf8");
  // The left paths start at the lane and end at bapX. The right paths start
  // at bapX and end at the lane. An input always follows its path forward.
  for (const side of ["left", "right"]) {
    const svg = landing.match(new RegExp(`<svg class="credential-connector" data-connector-side="${side}"[^>]*>([\\s\\S]*?)</svg>`))?.[1];
    assert.ok(svg, side);
    const routes = svg.split(/(?=<path id="credential-path-)/);
    for (const route of ["kimi", "pi"]) {
      const id = `credential-path-${side}-${route}`;
      const content = routes.find((markup) => markup.startsWith(`<path id="${id}"`));
      assert.ok(content, id);
      const pulses = [...content.matchAll(/<circle\b[^>]*data-exchange="(input|output)"[^>]*>[\s\S]*?<animateMotion\b[^>]*keyPoints="([^"]+)"[^>]*><mpath href="#([^"]+)"/g)];
      assert.equal(pulses.length, 4, id);
      assert.deepEqual(pulses.map(([, role]) => role), ["input", "output", "input", "output"], id);
      for (const [, role, direction, pathId] of pulses) {
        assert.equal(pathId, id);
        assert.equal(direction, role === "input" ? "0;1;1" : "1;0;0", `${id} ${role}`);
      }
    }
  }
});
