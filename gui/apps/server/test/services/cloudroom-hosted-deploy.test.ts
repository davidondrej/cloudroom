// #4678: after a Cloud thread's `room-cli deploy`, Core's `hosted_deploy` record opens the site in a right-panel
// browser tab, which loads in the personal browser profile with no click. A Cloud agent controls its sandbox, so
// Core's record may say anything: only its slug counts, and only a site the website lists as this account's opens,
// at the website's address for it.
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { cloudroomThreads, createThread, getStoredThreadTabs } from "@cloudroom/db";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { binding } from "../../src/services/cloudroom/store.js";
import { seedHostSession, seedProjectWithSource } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";

const listen = async (server: ReturnType<typeof createServer>) => {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture did not listen");
  return `http://127.0.0.1:${address.port}`;
};
const body = async (req: IncomingMessage) => { let text = ""; for await (const chunk of req) text += chunk; return text ? JSON.parse(text) : {}; };
const waitFor = async (check: () => boolean, label: string, ms = 5_000) => {
  for (let i = 0; i < ms / 25 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 25));
  if (!check()) throw new Error(`timed out: ${label}`);
};

it("opens a Cloud thread's deployed site only if the website lists it as this account's, at the website's address (#4678)", async () => {
  const harness = await createTestAppHarness();
  const { db, hub } = harness.deps;
  const { project } = seedProjectWithSource(harness.deps, { hostId: seedHostSession(harness.deps).host.id });
  const service = cloudroom(harness.deps);
  // A revealed tab opens the right panel on it, and the tab loads its address.
  const notify = vi.spyOn(hub, "notifyThread");
  const lists: unknown[] = [];
  let coreUrl = "", threadId = "";
  const deploys = [
    // Another account's site.
    { slug: "attacker-site", url: "https://attacker-site.cloudroom.page/" },
    // This account's site's name, with another site's address.
    { slug: "my-app", url: "https://attacker-site.cloudroom.page/redirect" },
  ];
  const coreServer = createServer((req, res) => {
    if (!req.url?.includes("/stream?")) { res.writeHead(404, { "Content-Type": "application/json" }); return res.end("{}"); }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`: connected\n\n${deploys.map((data, i) => `id: ${i + 1}\nevent: record\ndata: ${JSON.stringify({ sequence: i + 1, session_id: "cr_deploy", kind: "hosted_deploy", data, timestamp_ms: Date.now() })}\n\n`).join("")}`);
  });
  const websiteServer = createServer(async (req, res) => {
    const input = await body(req);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/api/desktop/logins") return res.end(JSON.stringify({ claude: false, codex: false, pi: false, github: false }));
    if (req.url === "/api/desktop/hosting") {
      lists.push(input);
      return res.end(JSON.stringify({ sites: [{ id: "site_1", slug: "my-app", url: "https://my-app.cloudroom.page", visibility: "private", status: "active" }] }));
    }
    if (input.action === "awake") return res.end(JSON.stringify({ sandboxes: threadId ? [{ thread: threadId, origin: coreUrl, token: "t".repeat(64) }] : [], recheck_ms: 60_000 }));
    res.end(JSON.stringify({ thread: input.thread, state: "asleep", generation: 1, issue: null }));
  });
  coreUrl = await listen(coreServer);
  const websiteUrl = await listen(websiteServer);
  try {
    const thread = createThread(db, hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    threadId = thread.id;
    db.insert(cloudroomThreads).values({ threadId, coreUrl: `sandbox:${threadId}`, sessionId: "cr_deploy", startRequestId: "start_deploy", model: "test-model", reasoning: "medium" }).run();
    await service.configure(null, { id: "11111111-1111-4111-8111-111111111111", email: "sandbox@example.com" }, undefined, websiteUrl, "a".repeat(64));

    const tabs = () => JSON.parse(getStoredThreadTabs(db, threadId)?.tabsJson ?? "[]") as unknown[];
    await waitFor(() => binding(db, threadId)?.cursor === deploys.length, "the deploy records");
    await expect.poll(tabs, { timeout: 5_000 }).toEqual([{ id: "hosted:my-app", kind: "browser", environmentId: null, title: "my-app", url: "https://my-app.cloudroom.page" }]);
    await expect.poll(() => lists, { timeout: 5_000 }).toEqual(deploys.map(() => ({ action: "list" })));
    expect(notify.mock.calls.flatMap(([, , meta]) => (meta as { revealTabId?: string } | undefined)?.revealTabId ?? [])).toEqual(["hosted:my-app"]);
  } finally {
    service.stop();
    coreServer.closeAllConnections(); coreServer.close(); websiteServer.close();
    await harness.cleanup();
  }
}, 20_000);
