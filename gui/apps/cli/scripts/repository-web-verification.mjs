import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";

const usage = `Usage: bapx-cli repo verify web --revision <full Git SHA> (--live | --origin <loopback HTTP origin>)`;

export const webHealthHosts = [
  "admin.bapx.in", "app.bapx.in", "bapx.in", "docs.bapx.in", "mediahub.bapx.in", "www.bapx.in",
];

const previewPath = "/brand/guided-workspace/workspace-preview.html?review=play-tour-v23";
const previewAsset = "/brand/guided-workspace/assets/workspace-preview-hJ6_6Z1A.js";
const landingMarkers = [
  '<h1 id="headline"', 'id="how-it-works"', 'id="workflow"', "data-workspace-fixture",
  'sandbox="allow-scripts"', previewPath, 'id="agent-access"', 'id="faq"',
];
const paidPlans = [
  ["Smart", "₹500/month", ["1 site, 3 people", "5 GB shared workspace", "up to 1 claimable 500 MB mailbox (0.5 GB total mail storage)"], ["1 website · 3 people", "5 GB shared workspace", "Up to 1 claimable 500 MB mailbox (0.5 GB total mail storage)"]],
  ["Pro", "₹2,000/month", ["10 sites, 5 people", "25 GB shared workspace", "up to 10 claimable 500 MB mailboxes (5 GB total mail storage)"], ["10 websites · 5 people", "25 GB shared workspace, including 5 GB bonus", "Up to 10 claimable 500 MB mailboxes (5 GB total mail storage)"]],
  ["Max", "₹5,000/month", ["25 sites, 10 people", "62.5 GB shared workspace", "up to 25 claimable 500 MB mailboxes (12.5 GB total mail storage)"], ["25 websites · 10 people", "62.5 GB shared workspace, including a 25% bonus", "Up to 25 claimable 500 MB mailboxes (12.5 GB total mail storage)"]],
];
const legacyFreeOffer = /₹\s*0\b|bapX Free|Solo, local only|Free solo local use|Create free account|Create a free bapX account/i;
const plannedLaunch = "5 February 2027 (IST)";
const obsoleteMailboxOffer = /Included mailbox allowance pending|\b(?:\d+|one) (?:business )?mailbox(?:es)? with (?:1|one)\s*GB\b|(?:\bplanned|include[sd]?|with) (?:one |1 )?1 GB (?:business )?mailbox|Each additional mailbox costs ₹100\/month|An extra mailbox is ₹100 per month/i;

function rejectObsoleteMailboxOffer(host, path, content) {
  if (obsoleteMailboxOffer.test(content.toString())) throw new Error(`${host}${path}: obsolete mailbox allowance or price.`);
}

function rejectLegacyFreeOffer(host, path, content) {
  if (legacyFreeOffer.test(content.toString())) {
    throw new Error(`${host}${path}: obsolete Free plan or account offer.`);
  }
}

function verifyPaidPlans(host, path, content, homepage) {
  rejectLegacyFreeOffer(host, path, content);
  rejectObsoleteMailboxOffer(host, path, content);
  const html = content.toString();
  const grid = homepage
    ? html.match(/<div data-price-route="all"[^>]*>([\s\S]*?)<\/div>\s*<div data-price-route="codex"/)?.[1]
    : html.match(/<section class="download-grid"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  const cards = grid ? [...grid.matchAll(homepage
    ? /<div><strong>bapX ([^<]+)<\/strong>([\s\S]*?)<\/div>/g
    : /<article class="download-card">\s*<h2>([^<]+)<\/h2>([\s\S]*?)<\/article>/g)] : [];
  if (cards.length !== paidPlans.length || cards.some((card, i) => card[1] !== paidPlans[i][0])) {
    throw new Error(`${host}${path}: expected only Smart, Pro and Max plan cards.`);
  }
  for (const [i, [name, price, summary, details]] of paidPlans.entries()) {
    for (const marker of [price, "Coming soon", ...(homepage ? summary : details)]) {
      if (!cards[i][2].includes(marker)) throw new Error(`${host}${path}: ${name} missing ${marker}.`);
    }
  }
}

const mailboxEligibility = ["One claimable 500 MB mailbox per eligible paid hosted website with a unique verified custom domain", "Aliases or additional domains on the same website do not create another included mailbox", "Mail storage is separate from shared workspace storage"];
const guides = {
  "build-from-source": [],
  "desktop-packaging": ["<table>"],
  "private-core": ['id="1-install-tools-and-build"', '<pre tabindex="0"><code'],
  "cloud-hosting": ['id="inspect-a-hosted-website"', 'href="https://app.bapx.in/"', /One claimable 500 MB mailbox per eligible paid hosted website with a unique\s+verified custom domain/, /Aliases or additional domains on the same website do\s+not create another included mailbox/, /Mail storage is separate from shared\s+workspace storage/, "Up to 1 × 500 MB (0.5 GB total)", "Up to 10 × 500 MB (5 GB total)", "Up to 25 × 500 MB (12.5 GB total)", /Extra shared workspace storage\s+is ₹39 per GB per month/, /Each additional 1 GB mailbox costs ₹49 per month\s+and has its own login/, /Each extra GB added to an existing mailbox costs ₹49\s+per month/, "Provisioning and public send/receive are not live"],
  "project-skills": ['id="install-an-agency-skill-in-native-agents"'],
  "release-notes": [">Verified web deployments</h2>", ">Pending</h2>", />Served SHA <code>[a-f0-9]{40}<\/code><\/li>/],
};
export const webGuideSlugs = Object.keys(guides);

function localOrigin(value) {
  const url = URL.parse(value);
  if (!url || url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
      || url.href !== `${url.origin}/`) {
    throw new Error("--origin must be a loopback HTTP origin, such as http://127.0.0.1:8080.");
  }
  return url.origin;
}

function webRequest(origin, host, path, headers = {}, method = "GET") {
  const send = origin ? httpRequest : httpsRequest;
  const url = new URL(path, origin ?? `https://${host}`);
  return new Promise((resolve, reject) => {
    const request = send(url, { method, headers: { ...headers, Host: host }, signal: AbortSignal.timeout(6000) }, async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) });
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
    request.end();
  });
}

function requireStatus(response, host, path, status) {
  if (response.status !== status) {
    throw new Error(`${host}${path}: expected HTTP ${status}, received ${response.status}.`);
  }
}

async function health(origin, host, revision) {
  const path = "/healthz";
  let response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await webRequest(origin, host, path);
      if (!origin || attempt === 10 || ![408, 429, 500, 502, 503, 504].includes(response.status)) break;
    } catch (error) {
      if (!origin || attempt === 10 || !["ECONNREFUSED", "ECONNRESET"].includes(error.code)) throw error;
    }
    await setTimeout(1000);
  }
  requireStatus(response, host, path, 200);
  let result;
  try {
    result = JSON.parse(response.body.toString());
  } catch {
    throw new Error(`${host}${path}: expected a JSON health response.`);
  }
  if (result?.ready !== true || result.service !== "bapx-web" || result.revision !== revision) {
    throw new Error(`${host}${path}: expected ready bapx-web at ${revision}, observed revision ${JSON.stringify(result?.revision ?? null)}.`);
  }
  console.log(`${host} ${revision}`);
}

async function verifyWeb(origin, revision) {
  const checkPage = (response, host, path, markers = [], status = 200) => {
    requireStatus(response, host, path, status);
    const text = response.body.toString();
    for (const marker of markers) {
      if (!(marker instanceof RegExp ? marker.test(text) : text.includes(marker))) {
        throw new Error(`${host}${path}: missing ${marker}.`);
      }
    }
    return response.body;
  };
  const page = async (host, path, markers, status) =>
    checkPage(await webRequest(origin, host, path), host, path, markers, status);
  const asset = async (host, path, name) => {
    const actual = await page(host, path);
    const expected = await readFile(new URL(`../../www/public/brand/${name}`, import.meta.url));
    if (!actual.equals(expected)) throw new Error(`${host}${path}: asset differs from ${name} in this checkout.`);
  };

  for (const host of webHealthHosts) await health(origin, host, revision);
  const appHost = "app.bapx.in";
  const appPath = "/?next=https://example.invalid/";
  const appRedirect = await webRequest(origin, appHost, appPath);
  requireStatus(appRedirect, appHost, appPath, 307);
  if (appRedirect.headers.location !== "https://bapx.in/account/") {
    throw new Error(`${appHost}${appPath}: expected redirect to the bapX account.`);
  }
  for (const path of ["/api/auth/session", "/api/admin/session", "/v1/sessions"]) {
    await page(appHost, path, [], 404);
  }
  for (const host of ["bapx.in", "www.bapx.in"]) {
    const homepage = await page(host, "/", landingMarkers);
    if (/127\.0\.0\.1:18819|data-landing-tour/.test(homepage.toString())) {
      throw new Error(`${host}/: unexpected local workspace fixture.`);
    }
    verifyPaidPlans(host, "/", homepage, true);
    checkPage({ status: 200, body: homepage }, host, "/", [plannedLaunch, "Paid checkout is not open", "Your API provider may charge separately", ...mailboxEligibility]);
    const pricing = await page(host, "/pricing/", [plannedLaunch, "Paid checkout is not open yet", "There is no free bapX hosting plan or trial", "Use your own authorized, supported agent plan or API key", "Your AI provider’s own charges remain separate", "Rendering and compute allowances remain pending before paid checkout opens", "no separate bapX AI-credit subscription or additional generation-service subscription is required for the planned launch", "Additional shared workspace storage costs ₹39/month per GB", "Each additional 1 GB mailbox costs ₹49/month and has its own login", "Each extra GB added to an existing mailbox costs ₹49/month", "Hosted-site email remains planned", ...mailboxEligibility]);
    verifyPaidPlans(host, "/pricing/", pricing, false);
    for (const [path, content] of [["/", homepage], ["/pricing/", pricing]]) {
      checkPage({ status: 200, body: content }, host, path, ['href="https://app.bapx.in/"']);
      if (/href="(?:https:\/\/(?:www\.)?bapx\.in)?\/download\/?(?:[?#][^"]*)?"/i.test(content.toString())) {
        throw new Error(`${host}${path}: native installers must not be promoted in the web launch.`);
      }
    }
    await page(host, "/download/", ["Open bapX on the web", 'content="0;url=https://app.bapx.in/"']);
  }
  const apex = "bapx.in";
  const preview = await webRequest(origin, apex, previewPath);
  checkPage(preview, apex, previewPath, ["./ephemeral-storage.js"]);
  if (!preview.headers["content-security-policy"]?.includes("sandbox allow-scripts; connect-src 'none'")) {
    throw new Error(`${apex}${previewPath}: missing preview sandbox policy.`);
  }
  if (preview.headers["x-frame-options"]?.toUpperCase() !== "SAMEORIGIN") {
    throw new Error(`${apex}${previewPath}: expected SAMEORIGIN frame protection.`);
  }
  const bundledPreview = await webRequest(origin, apex, previewAsset, { Origin: "null" });
  requireStatus(bundledPreview, apex, previewAsset, 200);
  if (!bundledPreview.body.length) throw new Error(`${apex}${previewAsset}: empty preview asset.`);
  if (bundledPreview.headers["access-control-allow-origin"] !== "*") {
    throw new Error(`${apex}${previewAsset}: expected Access-Control-Allow-Origin: *.`);
  }
  for (const icon of ["codex", "claude-code", "cursor", "hermes", "opencode", "pi"]) {
    await page("bapx.in", `/brand/agents/${icon}.svg`, ["<svg"]);
  }
  await page("docs.bapx.in", "/", ["bapX Agents documentation", '<a href="/release-notes/">release changelog</a>']);
  await page("docs.bapx.in", "/guide-search.js", ["#guide-search"]);
  const indexBody = await page("docs.bapx.in", "/guide-index.json", ['"/cloud-hosting/#connect-a-custom-domain"']);
  const index = JSON.parse(indexBody.toString());
  if (!Array.isArray(index) || !index.length || !index.every(section =>
    section && ["url", "guide", "title", "text"].every(field => typeof section[field] === "string"))) {
    throw new Error("docs.bapx.in/guide-index.json: invalid search sections.");
  }
  for (const [slug, markers] of Object.entries(guides)) {
    const guide = await page("docs.bapx.in", `/${slug}/`, markers);
    if (slug === "cloud-hosting") rejectObsoleteMailboxOffer("docs.bapx.in", `/${slug}/`, guide);
  }
  if (!(await page("docs.bapx.in", "/docs.css")).length) throw new Error("docs.bapx.in/docs.css: empty stylesheet.");
  await page("mediahub.bapx.in", "/clients/nebo-lifestyle-clinic/", [/Nebo Lifestyle Clinic/i]);
  await page("admin.bapx.in", "/", ['<h1 id="login-title">Sign in</h1>']);
  await page("admin.bapx.in", "/api/admin/session", [], 401);
  for (const path of ["/sign-in/", "/account/"]) await page("bapx.in", path);
  const signup = await page(apex, "/signup/", [plannedLaunch, "Creating an account does not include hosting or start billing", /id="account-form"[^>]*hidden/, /id="open-signup-request"[^>]*hidden/, /id="open-signup-finish"[^>]*hidden/]);
  rejectLegacyFreeOffer(apex, "/signup/", signup);
  const availability = await page(apex, "/api/auth/signup/availability");
  if (JSON.parse(availability.toString())?.emailCodeSignup !== false) {
    throw new Error(`${apex}/api/auth/signup/availability: expected invitation-only signup.`);
  }
  for (const path of ["/api/auth/session", "/api/admin/session"]) await page("bapx.in", path, [], 401);
  await page("docs.bapx.in", "/api/auth/session", [], 404);
  await page("bapx.in", "/admin/", [], 404);
  const connector = await webRequest(origin, "bapx.in", "/mcp", {}, "POST");
  requireStatus(connector, "bapx.in", "/mcp", 401);
  if (connector.headers["cache-control"] !== "no-store" || connector.body.length !== 0) {
    throw new Error("bapx.in/mcp: expected an empty, uncacheable response for a missing credential.");
  }


  const alias = await webRequest(origin, "bapx.in", "/favicon.svg");
  const target = new URL("/brand/favicon.svg", "https://bapx.in");
  if (alias.status !== 308 || !alias.headers.location
      || new URL(alias.headers.location, "https://bapx.in/favicon.svg").href !== target.href) {
    throw new Error("bapx.in/favicon.svg: expected a permanent redirect to /brand/favicon.svg.");
  }
  await asset("bapx.in", target.pathname, "favicon.svg");
  for (const icon of ["favicon.ico", "favicon-96x96.png"]) await asset("admin.bapx.in", `/${icon}`, icon);
  await asset("admin.bapx.in", "/brand/bapx-logo-main.svg", "bapx-logo-main.svg");
  console.log("Public web smoke checks passed.");
}

export async function runVerification([command, ...args]) {
  if (command === undefined || command === "--help" || (command === "web" && args.length === 1 && args[0] === "--help")) {
    console.log(usage);
    return;
  }
  if (command !== "web") throw new Error(usage);
  const { values } = parseArgs({ args, options: { revision: { type: "string" }, origin: { type: "string" }, live: { type: "boolean" } } });
  if (!/^[a-f0-9]{40}$/.test(values.revision ?? "") || Boolean(values.live) === (values.origin !== undefined)) {
    throw new Error(usage);
  }
  await verifyWeb(values.live ? null : localOrigin(values.origin), values.revision);
}
