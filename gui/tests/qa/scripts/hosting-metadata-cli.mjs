import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { createCallerProofFetch } from "../../../packages/config/src/caller-proof.ts";

// Run from a disposable loopback-only network namespace. No production
// connector, provider key, credential or customer record enters this test.
const exec = promisify(execFile);
const pkg = resolve(process.argv[2]);
const root = await mkdtemp(join(tmpdir(), "bapx-hosting-metadata-"));
const home = join(root, "home"), data = join(root, "appdata");
const appPort = 49181, daemonPort = 49183, trapPort = 49182;
const appUrl = `http://127.0.0.1:${appPort}`;
const cli = join(pkg, "host-daemon", "dist", "bapx-cli");
const fakeToken = `bapx_mcp_${"f".repeat(64)}`;
const env = {
  PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
  XDG_CACHE_HOME: join(home, ".cache"), BB_TELEMETRY: "false", CLOUDROOM_TELEMETRY: "false",
  DO_NOT_TRACK: "1", NODE_ENV: "production", BB_DATA_DIR: data, ROOM_DATA_DIR: data,
  BB_SERVER_URL: appUrl, ROOM_SERVER_URL: appUrl, BB_SERVER_PORT: String(appPort),
  BB_HOST_DAEMON_PORT: String(daemonPort), ROOM_HOST_DAEMON_PORT: String(daemonPort),
  BB_SERVER_BIND_HOST: "127.0.0.1", CLOUDROOM_WEBSITE_URL: "http://127.0.0.1:1",
  BB_MARKETPLACE_URL: "http://127.0.0.1:1",
  // A leftover fixture-like flag must never activate a production command.
  BAPX_HOSTING_OPERATOR_FIXTURE: "1",
  BAPX_HOSTING_FIXTURE_CONNECTOR_URL: `http://127.0.0.1:${trapPort}/mcp`,
};
let launcher, tail = "", calls = 0;
const trap = createServer((_req, res) => { calls++; res.writeHead(500); res.end(); });
const secureFetch = createCallerProofFetch(fetch);

function noCredential(text) { assert.ok(!text.includes(fakeToken), "fixture credential leaked"); }
async function invoke(argv, extra = {}) {
  let result;
  try {
    const { stdout, stderr } = await exec(cli, argv, { cwd: home, env: { ...env, ...extra }, timeout: 30_000, maxBuffer: 1024 * 1024 });
    result = { code: 0, stdout, stderr };
  } catch (error) {
    result = { code: typeof error.code === "number" ? error.code : 99, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
  noCredential(result.stdout + result.stderr);
  return result;
}
async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (launcher.exitCode !== null) throw Error(`isolated launcher exited before ${label}`);
    try { if (await predicate()) return; } catch {}
    await delay(500);
  }
  throw Error(`${label} not ready`);
}
async function stop() {
  if (!launcher) return;
  const done = launcher.exitCode !== null || launcher.signalCode !== null ? Promise.resolve() : new Promise(r => launcher.once("exit", r));
  try { process.kill(-launcher.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  await Promise.race([done, delay(5000).then(() => { throw Error("isolated package did not stop"); })]);
}
try {
  await mkdir(home, { mode: 0o700 }); await mkdir(data, { mode: 0o700 });
  await new Promise((yes, no) => { trap.once("error", no); trap.listen(trapPort, "127.0.0.1", yes); });
  launcher = spawn(process.execPath, [join(pkg, "dist", "bb-app.js"), "--data-dir", data, "--server-port", String(appPort), "--host-daemon-port", String(daemonPort)], { cwd: home, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  for (const output of [launcher.stdout, launcher.stderr]) output.on("data", chunk => { tail = (tail + chunk).slice(-30000); });
  await waitFor(async () => { const r = await fetch(appUrl + "/health", { signal: AbortSignal.timeout(500) }); return r.ok && (await r.json()).ok; }, "app server");
  const pluginRunning = async () => { const list = await invoke(["plugin", "list", "--json"]); return list.code === 0 && JSON.parse(list.stdout).plugins.some(p => p.id === "hosting" && p.status === "running"); };
  await waitFor(pluginRunning, "installed Hosting plugin");
  const metadata = await invoke(["hosting", "capabilities", "--json"]);
  assert.equal(metadata.code, 0);
  assert.deepEqual(JSON.parse(metadata.stdout).capabilities.map(({ id, availability }) => [id, availability]), [
    ["hosting.capabilities", "available"], ["hosting.describe", "available"], ["hosting.publication", "blocked"], ["hosting.status", "blocked"], ["hosting.list", "blocked"],
  ]);
  console.log("PASS actual installed Hosting registry offers explicit metadata only");

  for (const command of ["publication", "status", "list"]) {
    const base = await invoke(["hosting", command, "--json"]);
    assert.equal(base.code, 2);
    const data = JSON.parse(base.stdout);
    assert.equal(data.authorization, "unverified"); assert.equal(data.paidEntitlement, "unverified");
    assert.equal(data.hostingRuntime, "blocked"); assert.equal(data.error.code, "managed_scope_unavailable");
    assert.ok(!("sites" in data) && !("publication" in data) && !("hostname" in data));
    const forged = await invoke(["hosting", command, "--json"], { ROOM_PROJECT_ID: "fictional-other-project", ROOM_THREAD_ID: "fictional-forged-thread" });
    assert.equal(forged.code, 2); assert.deepEqual(JSON.parse(forged.stdout), data);
  }
  const override = await invoke(["hosting", "publication", "--site", "fictional-other", "--json"]);
  assert.notEqual(override.code, 0);
  const untrusted = await fetch(appUrl + "/api/v1/plugins/hosting/cli", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ argv: ["publication", "--json"] }) });
  assert.equal(untrusted.status, 401);
  console.log("PASS managed reads, selector override, forged context, and untrusted caller are denied");

  const read = await secureFetch(appUrl + "/api/v1/plugins/hosting/settings");
  assert.equal(read.status, 200); const settings = await read.json();
  assert.deepEqual(settings.schema, {}); assert.deepEqual(settings.values, {});
  const set = await secureFetch(appUrl + "/api/v1/plugins/hosting/settings", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: { operatorPublicationToken: fakeToken } }),
  });
  assert.equal(set.status, 400); noCredential(await set.text());
  await assert.rejects(stat(join(data, "plugins", "hosting", "secrets", "operatorPublicationToken")), { code: "ENOENT" });
  assert.equal((await invoke(["hosting", "publication", "--json"])).code, 2);
  assert.equal(calls, 0);
  console.log("PASS no global credential settings, fixture toggle, secret file or connector call");

  assert.equal((await invoke(["plugin", "disable", "hosting"])).code, 0);
  assert.notEqual((await invoke(["hosting", "capabilities", "--json"])).code, 0);
  assert.equal((await invoke(["plugin", "enable", "hosting"])).code, 0); await waitFor(pluginRunning, "re-enabled Hosting plugin");
  assert.equal((await invoke(["hosting", "publication", "--json"])).code, 2);
  console.log("PASS actual disable/re-enable lifecycle does not grant publication access");
} finally {
  await stop();
  await new Promise(resolve => trap.close(resolve));
  noCredential(tail); await rm(root, { recursive: true, force: true });
}
