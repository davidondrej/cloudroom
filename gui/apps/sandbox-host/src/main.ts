// sandbox-host: stands in for the Cloudroom website's /api/desktop/* API for the family's users, and runs each Cloud thread in its own sandbox.
// `node dist/main.js set-password <email>` reads one line from stdin and saves its hash for that user.
// `node dist/main.js add-user <email> [admin|user]` adds a user with no password yet.
// Otherwise it serves. DATA_DIR holds config.json and the service's state.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { hashPassword } from "./auth.js";
import {
  defaultDataDir,
  kataMissing,
  loadConfig,
  type Config,
} from "./config.js";
import { DockerDriver } from "./driver/docker.js";
import { Invites } from "./invites.js";
import { KVM_DEVICE, startServer } from "./server.js";
import { Users } from "./users.js";

async function loadUsers(dataDir: string): Promise<Users> {
  const users = new Users(await loadConfig(dataDir));
  await users.load();
  return users;
}

function fail(message: string): never {
  console.error(JSON.stringify({ error: message }));
  process.exit(1);
}

async function setPassword(dataDir: string, email: string): Promise<void> {
  const users = await loadUsers(dataDir);
  const user = users.byEmail(email);
  if (!user) fail(`No user with email ${email}.`);
  const lines = createInterface({ input: process.stdin });
  let password = "";
  for await (const line of lines) {
    password = line;
    break;
  }
  lines.close();
  if (password.length < 8) {
    throw new Error("Use a password of at least 8 characters.");
  }
  user.passwordHash = hashPassword(password);
  await users.update(user);
  console.log(JSON.stringify({ password: "saved" }));
}

async function addUser(
  dataDir: string,
  email: string,
  role: string,
): Promise<void> {
  if (role !== "admin" && role !== "user") fail("Role is admin or user.");
  const config = await loadConfig(dataDir);
  const users = new Users(config);
  await users.load();
  const user = await users.create(email, role);
  const token = await new Invites(dataDir).issue(user.id);
  console.log(
    JSON.stringify({
      user: user.id,
      invite: `${config.publicOrigin}/invite/${token}`,
    }),
  );
}

/** Exits before serving when the kata driver has no Kata runtime or no KVM, rather than failing at the first wake. */
async function checkRuntime(config: Config): Promise<void> {
  if (config.driver !== "kata") return;
  const runtimes = await new DockerDriver().runtimes();
  const problem = kataMissing(config, runtimes, existsSync(KVM_DEVICE));
  if (problem) {
    console.error(JSON.stringify({ error: problem }));
    process.exit(1);
  }
}

const dataDir = defaultDataDir();
if (process.argv[2] === "set-password") {
  await setPassword(
    dataDir,
    process.argv[3] ?? fail("Usage: set-password <email>"),
  );
} else if (process.argv[2] === "add-user") {
  await addUser(
    dataDir,
    process.argv[3] ?? fail("Usage: add-user <email> [admin|user]"),
    process.argv[4] ?? "user",
  );
} else {
  const config = await loadConfig(dataDir);
  await checkRuntime(config);
  const running = await startServer(config);
  if (!running.host.users.owner().passwordHash) {
    console.error(
      JSON.stringify({
        warning: "No owner password set: run set-password <email>.",
      }),
    );
  }
  console.log(
    JSON.stringify({
      listening: `${config.listen.replace(/:\d+$/, "")}:${running.port}`,
      mode: config.mode,
    }),
  );
  const stop = () => void running.close().then(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
