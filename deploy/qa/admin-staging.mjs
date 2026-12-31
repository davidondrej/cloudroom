import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const [image, revision] = process.argv.slice(2);
if (process.argv.length !== 4 || !image || image.startsWith("-") || !/^[a-f0-9]{40}$/.test(revision)) {
  throw new Error("Usage: node deploy/qa/admin-staging.mjs <local web image> <full source SHA>");
}

const hosts = ["bapx.in", "admin.bapx.in", "mediahub.bapx.in", "app.bapx.in", "docs.bapx.in"];
const operator = "staging-operator";
const stage = mkdtempSync(join(tmpdir(), "bapx-admin-stage-"));
const container = "bapx-admin-qa-" + randomBytes(6).toString("hex");
const proof = randomBytes(16).toString("hex");
const signal = new AbortController();
const profileOnly = process.env.BAPX_ADMIN_QA_PROFILE_ONLY === "1";

function run(binary, args, input) {
  return execFileSync(binary, args, {
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    input,
  }).trim();
}

async function backendPort() {
  for (let attempt = 0; attempt < 30; attempt++) {
    const logs = spawnSync("docker", ["logs", container], { encoding: "utf8" });
    const match = /bapx-web listening on 127\.0\.0\.1:([1-9][0-9]*)/.exec(logs.stderr);
    if (match) return Number(match[1]);
    await setTimeout(250, undefined, { signal: signal.signal });
  }
  throw new Error("Disposable bapx-web did not bind to loopback");
}

function startGateway(socketPath) {
  const server = createServer({
    key: readFileSync(join(stage, "key.pem")),
    cert: readFileSync(join(stage, "cert.pem")),
  }, (incoming, outgoing) => {
    const { host } = incoming.headers;
    if (!hosts.includes(host)) {
      outgoing.writeHead(421).end();
      return;
    }
    // Preserve the account API's cookies, while public routes receive no cookie.
    const headers = { ...incoming.headers };
    const apexApi = host === "bapx.in" && /^\/api\/(auth|admin)\//.test(incoming.url);
    if (host !== "admin.bapx.in" && !apexApi) delete headers.cookie;
    if (host === "app.bapx.in") delete headers.authorization;
    const upstream = request({
      socketPath,
      method: incoming.method,
      path: incoming.url,
      headers,
    }, (response) => {
      outgoing.writeHead(response.statusCode, { ...response.headers, "x-bapx-admin-staging": proof });
      response.pipe(outgoing);
    });
    upstream.on("error", () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function verifyBrowser(port, certificateKey) {
  const wrapper = join(stage, "chrome");
  writeFileSync(wrapper, `#!/bin/sh
set -eu
exec "$BAPX_ADMIN_QA_CHROME" "$@" --no-proxy-server \\
  "--host-resolver-rules=$BAPX_ADMIN_QA_RESOLVER" \\
  "--ignore-certificate-errors-spki-list=$BAPX_ADMIN_QA_CERTIFICATE_KEY"
`, { mode: 0o700 });
  const routes = hosts.map((host) => "MAP " + host + " 127.0.0.1:" + port);
  routes.push("MAP * ~NOTFOUND");
  const browserTest = readFileSync(new URL("./admin-browser.js", import.meta.url));
  for (const viewport of ["desktop", "phone"]) {
    const profile = join(stage, viewport);
    mkdirSync(profile, { mode: 0o700 });
    const child = spawn("ego-browser", [], {
      signal: signal.signal,
      stdio: ["pipe", "inherit", "inherit"],
      env: {
        ...process.env,
        EGO_BROWSER_AGENT_WORKSPACE: stage,
        EGO_BROWSER_EXECUTABLE_PATH: wrapper,
        EGO_BROWSER_HEADLESS: "true",
        EGO_BROWSER_NO_UPDATE_NOTIFIER: "1",
        EGO_BROWSER_PROFILE_DIR: profile,
        BAPX_ADMIN_QA_CHROME: process.env.BAPX_ADMIN_QA_CHROME || "/usr/bin/google-chrome",
        BAPX_ADMIN_QA_RESOLVER: routes.join(", "),
        BAPX_ADMIN_QA_CERTIFICATE_KEY: certificateKey,
        BAPX_ADMIN_STAGING_DIR: stage,
        BAPX_ADMIN_STAGING_OPERATOR: operator,
        BAPX_ADMIN_STAGING_REVISION: revision,
        BAPX_ADMIN_STAGING_VIEWPORT: viewport,
      },
    });
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.stdin.on("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Ego failed at " + viewport)));
      child.stdin.end(browserTest);
    });
  }
}

let gateway;
let relay;
let started = false;
const stop = () => signal.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  const [candidate] = JSON.parse(run("docker", ["image", "inspect", image]));
  if (candidate.Config.Labels?.["org.opencontainers.image.revision"] !== revision) {
    throw new Error("Expected the web image OCI revision to match " + revision);
  }
  writeFileSync(join(stage, "proof"), proof, { mode: 0o600 });
  // Optional, deliberately unreachable provider. This container has no network.
  const billingMount = [];
  if (process.env.BAPX_ADMIN_QA_OFFLINE_BILLING === "1") {
    const fixture = join(stage, "billing");
    writeFileSync(fixture, JSON.stringify({
      account: "acct_fixture", api_key: ["rk", "test", "fixture"].join("_"),
      smart_price: "price_a", pro_price: "price_b", max_price: "price_c",
    }), { mode: 0o600 });
    run("chown", ["10001:10001", fixture]);
    billingMount.push("--mount", "type=bind,source=" + fixture + ",destination=/run/secrets/bapx-stripe-test.json,readonly");
  }
  const passwordFile = join(stage, "operator");
  writeFileSync(passwordFile, randomBytes(24).toString("hex"), { mode: 0o600 });
  // The image runs as UID 10001. Docker mounts only this generated credential.
  run("chown", ["10001:10001", passwordFile]);
  run("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-noenc", "-days", "1", "-subj", "/CN=bapx.in",
    "-addext", "subjectAltName=" + hosts.map((host) => "DNS:" + host).join(","),
    "-keyout", join(stage, "key.pem"), "-out", join(stage, "cert.pem"),
  ]);
  const publicKey = run("openssl", ["x509", "-in", join(stage, "cert.pem"), "-pubkey", "-noout"]);
  const key = execFileSync("openssl", ["pkey", "-pubin", "-outform", "DER"], { input: publicKey });
  const certificateKey = createHash("sha256").update(key).digest("base64");

  run("docker", [
    "run", "--detach", "--rm", "--name", container, "--network", "none", "--read-only",
    "--cpus", "1", "--memory", "256m", "--memory-swap", "256m", "--pids-limit", "96",
    "--log-driver", "local", "--log-opt", "max-size=1m", "--log-opt", "max-file=2",
    "--security-opt", "no-new-privileges", "--cap-drop", "ALL",
    "--tmpfs", "/var/lib/bapx-web:rw,size=32m,uid=10001,gid=10001,mode=0700",
    "--env", "BAPX_WEB_LISTEN=127.0.0.1:0",
    "--env", "BAPX_SITE_RELEASE_ROOT=/var/lib/bapx-sites",
    "--env", "BAPX_ADMIN_USERNAME=" + operator,
    "--env", "BAPX_ADMIN_PASSWORD_FILE=/run/secrets/staging-admin",
    "--mount", "type=bind,source=" + passwordFile + ",destination=/run/secrets/staging-admin,readonly",
    ...billingMount,
    candidate.Id,
  ]);
  started = true;
  const port = await backendPort();
  const pid = run("docker", ["inspect", "--format", "{{.State.Pid}}", container]);
  const socketPath = join(stage, "web.sock");
  // The trusted host relay enters only the container network namespace. Its
  // Unix socket lives in the private host directory, outside the image mounts.
  relay = spawn("nsenter", [
    "--target", pid, "--net", "--no-fork", "systemd-socket-activate", "--listen=" + socketPath,
    "/usr/lib/systemd/systemd-socket-proxyd", "127.0.0.1:" + port,
  ], { stdio: ["ignore", "ignore", "inherit"] });
  const relayReady = new Promise((_, reject) => {
    relay.once("error", reject);
    relay.once("exit", () => reject(new Error("Disposable Admin relay exited")));
  });
  await Promise.race([relayReady, (async () => {
    for (let attempt = 0; attempt < 100 && !existsSync(socketPath); attempt++) {
      await setTimeout(25, undefined, { signal: signal.signal });
    }
    if (!existsSync(socketPath)) throw new Error("Disposable Admin relay did not bind");
  })()]);
  gateway = await startGateway(socketPath);
  console.log("Testing Admin on disposable loopback for " + revision + " (" + candidate.Id + ")");
  if (profileOnly) {
    const { verifyProfileBrowser } = await import("./profile-browser.mjs");
    await verifyProfileBrowser({ stage, port: gateway.address().port, certificateKey, proof, revision, operator, hosts, signal: signal.signal });
  } else {
    await verifyBrowser(gateway.address().port, certificateKey);
    const log = spawnSync("docker", ["logs", container], { encoding: "utf8" });
    if (log.status !== 0 || !["timeout", "index"].every(kind => log.stderr.includes("docs search index failure: " + kind))) {
      throw new Error("Docs search failures did not reach the operator log");
    }
  }
} finally {
  gateway?.close();
  relay?.kill();
  try {
    if (started) run("docker", ["stop", "--time", "2", container]);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
