// sandbox-host: stands in for the Cloudroom website's /api/desktop/* API for one user, and runs each Cloud thread in its own sandbox.
// `node dist/main.js set-password` reads one line from stdin and saves its hash in config.json.
// Otherwise it serves. DATA_DIR holds config.json and the service's state.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { hashPassword } from "./auth.js";
import {
  defaultDataDir,
  kataMissing,
  loadConfig,
  updateConfigFile,
  type Config,
} from "./config.js";
import { DockerDriver } from "./driver/docker.js";
import { KVM_DEVICE, startServer } from "./server.js";

async function setPassword(dataDir: string): Promise<void> {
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
  await updateConfigFile(dataDir, { passwordHash: hashPassword(password) });
  console.log(JSON.stringify({ password: "saved" }));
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
  await setPassword(dataDir);
} else {
  const config = await loadConfig(dataDir);
  await checkRuntime(config);
  if (!config.passwordHash) {
    console.error(
      JSON.stringify({
        warning: "No password set: sign-in is refused. Run set-password.",
      }),
    );
  }
  const running = await startServer(config);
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
