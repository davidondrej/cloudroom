// Vitest's globalSetup for tests of the real app (apps/app/test/chat-screen.test.tsx): the real server, daemon and
// scripted agent, in a process of their own.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

if (process.argv[1] === import.meta.filename) {
  await import("../../../apps/server/src/start-server.js"); // First: its circular imports only load in this order.
  const { createIntegrationHarness } = await import("./harness.js");
  const { recordScriptedEchoRequests } = await import("./scripted-echo.js");
  const agent = await recordScriptedEchoRequests();
  const { serverUrl, hostId, repoDir, cleanup } = await createIntegrationHarness();
  console.log(JSON.stringify({ serverUrl, hostId, repoDir, agentLog: process.env.SCRIPTED_ECHO_RECORD_PATH }));
  await once(process.stdin.resume(), "end");
  await Promise.allSettled([cleanup(), agent.dispose()]);
  process.exit();
}

export default async function setup() {
  const args = ["--conditions=source", "--import", "tsx", import.meta.filename];
  const server = spawn(process.execPath, args, { cwd: import.meta.dirname, stdio: ["pipe", "pipe", "inherit"] });
  for await (process.env.APP_SERVER of createInterface({ input: server.stdout })) break;
  return () => {
    server.stdin.end();
    return once(server, "exit");
  };
}
