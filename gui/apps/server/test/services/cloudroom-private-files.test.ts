import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { privateDataPaths } from "@cloudroom/process-utils";
import { afterEach, expect, it, vi } from "vitest";
import { seedThreadFixture } from "../helpers/seed.js";
import { startTestServer } from "../helpers/test-app.js";

// What Cloudroom saves on this computer with a token, login, key or chat in it, a sandboxed agent here can never read:
// privateDataPaths() is the list that the Claude and Codex sandboxes hide (docs/scopes/security.md, #2191).
// PR CI runs `test/services/cloud*.test.ts`, not `test/security`.
const SECRET = "SECRET_FROM_ANOTHER_THREAD";
afterEach(() => void vi.unstubAllEnvs());

const holdSecret = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(SECRET));
/** Those a sandboxed agent of the Cloudroom at `dataDir` can still read. */
function readable(files: string[], dataDir: string) {
  const denied = privateDataPaths(dataDir);
  return files.filter((file) => !denied.some((path) => file === path || file.startsWith(path + sep)));
}

it("hides a plugin's own database, like Loops' with each loop's API keys", async () => {
  const server = await startTestServer();
  server.pluginService.bindSdk({ baseUrl: server.baseUrl });
  try {
    const { project } = seedThreadFixture(server, {});
    const { status, statusDetail } = await server.pluginService.install("builtin:automations", { kind: "root" });
    expect([status, statusDetail]).toEqual(["running", null]);
    const create = server.pluginService.getRpcHandler("automations", "automations_create");
    if (create.outcome !== "found") throw new Error(create.outcome);
    // As `room-cli loop create --script ... --env-json '{"STRIPE_KEY": ...}'` saves it.
    const made = await server.pluginService.invokeRpcHandler("automations", "automations_create", create.value, {
      projectId: project.id,
      name: "Nightly report",
      trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
      execution: { mode: "script", script: "echo done", env: { STRIPE_KEY: SECRET } },
      origin: "human",
    }, { kind: "client" });
    expect(made).toMatchObject({ ok: true });

    const { dataDir } = server.config;
    const files = holdSecret(dataDir);
    expect(files.length).toBeGreaterThan(0);
    expect(readable(files, dataDir).map((file) => relative(dataDir, file))).toEqual([]);
  } finally {
    await server.close();
  }
}, 60_000);

it("hides this computer's own Cloudroom from the agents another Mac runs here", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "private-files-")));
  try {
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
    // This computer has the app, and another Mac added it in Settings > Machines (install-machine.sh).
    const app = join(home, ".gui-cloudroom"), machine = join(home, ".cloudroom-machines", "other.cloudroom.run");
    const files = (names: string[]) => names.map((name) => {
      const file = join(app, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, SECRET);
      return file;
    });
    const secrets = files(["cloudroom.json", "auth.json", "config.json", "env.json", "cloudroom.db", "history/thr_1/tail.jsonl", "caller-proofs/server-key",
      "cloudroom-preview/id_ed25519", "plugins/accounts/secrets/a.json", "plugins/accounts/profiles/p1/.credentials.json", "plugins/github/secrets/.http-token", "plugins/automations/data.db"]);
    const needed = files(["plugins/environment-git-worktree/host-data/worktrees/w/a.txt", "worktrees/w/a.txt", "attachments/p/a.png"]);
    mkdirSync(machine, { recursive: true });
    const before = readdirSync(app, { recursive: true }).length;

    expect(readable(secrets, machine)).toEqual([]);
    expect(readable(needed, machine)).toEqual(needed);
    // Only its own data folder gets the private folders made first.
    expect(readdirSync(app, { recursive: true })).toHaveLength(before);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
