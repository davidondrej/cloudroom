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
const homepage = `<h1 id="headline" class="hero">bapX</h1><div id="how-it-works"></div><div id="workflow"></div><iframe data-workspace-fixture sandbox="allow-scripts" src="${previewPath}?review=play-tour-v23"></iframe><div id="agent-access"></div><h2 id="faq">FAQ</h2><a href="https://app.bapx.in/">Open web app</a>`;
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
  routes.set(`${host}/pricing/`, [200, `Solo, local only; No hosted mailboxes, websites, or cloud agents; ₹500/month; Coming soon; <a href="https://app.bapx.in/">Open web app</a>`]);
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
routes.set("docs.bapx.in/cloud-hosting/", [200, '<h2 id="inspect-a-hosted-website">Inspect a hosted website</h2><a href="https://app.bapx.in/">App</a>']);
routes.set("docs.bapx.in/project-skills/", [200, '<h2 id="install-an-agency-skill-in-native-agents">Install</h2>']);
routes.set("docs.bapx.in/release-notes/", [200, `<h2>Verified web deployments</h2><li>Served SHA <code>${revision}</code></li><h2>Pending</h2>`]);
routes.set("docs.bapx.in/docs.css", [200, "body {}"]);
routes.set("mediahub.bapx.in/clients/nebo-lifestyle-clinic/", [200, "Nebo Lifestyle Clinic"]);
routes.set("admin.bapx.in/", [200, '<h1 id="login-title">Sign in</h1>']);
for (const path of ["/sign-in/", "/signup/", "/account/"]) routes.set(`bapx.in${path}`, [200, "Account"]);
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
    ["paid Pricing status missing", "bapx.in/pricing/", [200, "Solo, local only; No hosted mailboxes, websites, or cloud agents; ₹500/month"], /missing Coming soon/],
    ["Free Pricing exclusions missing", "www.bapx.in/pricing/", [200, "Solo, local only; ₹500/month; Coming soon"], /missing No hosted mailboxes, websites, or cloud agents/],
    ["incorrect Pricing copy", "www.bapx.in/pricing/", [200, "Solo, local only; ₹700/month"], /missing ₹500\/month/],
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
