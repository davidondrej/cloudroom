// The site a thread has online, and the browser's Publish button (docs/scopes/hosting-offering.md#publish-button), with
// a stand-in for the website and the sandbox.
import { cloudroomThreads, createThread } from "@cloudroom/db";
import { expect, it, onTestFinished, vi } from "vitest";
import { CloudroomError } from "../../src/services/cloudroom/client.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { savedSite, saveSite } from "../../src/services/cloudroom/hosting-tab.js";
import { publishable, publishState, startPublish } from "../../src/services/cloudroom/publish-site.js";
import { SandboxAsleep } from "../../src/services/cloudroom/sandboxes.js";
import { hostingRequest } from "../../src/services/cloudroom/thread-site.js";
import { seedHostSession, seedProjectWithSource } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";

const site = { slug: "acme", url: "https://acme.cloudroom.page", visibility: "public", status: "active" } as const;
const url = "http://p5173-1a2b3c4d.localhost/";
async function setup() {
  const harness = await createTestAppHarness(), { deps } = harness, service = cloudroom(deps);
  onTestFinished(async () => { service.stop(); await harness.cleanup(); });
  const { project } = seedProjectWithSource(deps, { hostId: seedHostSession(deps).host.id });
  const thread = (id: string) => {
    const { id: threadId } = createThread(deps.db, deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    deps.db.insert(cloudroomThreads).values({ threadId, coreUrl: `sandbox:${threadId}`, sessionId: id, startRequestId: id, model: "m", reasoning: "medium", lastWorkspace: JSON.stringify({ path: "/site" }) }).run();
    return threadId;
  };
  return { deps, service, thread, hosting: vi.spyOn(service.sandboxes, "hosting") };
}

it("changes nothing online when a publish fails, and says why", async () => {
  const { deps, service, thread, hosting } = await setup(), threadId = thread("live"), fresh = thread("fresh");
  saveSite(deps.db, threadId, site);
  let visibility: string = site.visibility, fails = "";
  const step = (name: string) => { if (fails === name) throw new CloudroomError("Down", 503); };
  hosting.mockImplementation(async ({ action, ...body }) => {
    if (action === "deploy-init") return { siteId: "s", deployId: "d", visibility, uploads: [] };
    step(String(action));
    if (body.visibility === "private" || body.private) visibility = "private";
    return { site: { ...site, visibility } };
  });
  const built = Buffer.from(JSON.stringify({ ok: true, root: "/site", folder: "dist", built: true, local: false })).toString("hex");
  vi.spyOn(service, "runOnVm").mockResolvedValue({ code: 0, stdout: built, stderr: "", truncated: false });
  vi.spyOn(service, "runInCheckout").mockImplementation(async (_, script) => { if (script.includes("xargs")) step("upload"); return Buffer.from("9 index.html\0"); });
  const publish = async (id: string, open?: boolean) => {
    startPublish(deps, id, { url, slug: "acme", public: open });
    await expect.poll(() => publishState(deps, id).step).toBeNull();
    return publishState(deps, id);
  };
  for (fails of ["upload", "deploy-commit"]) {
    expect(await publish(threadId, false)).toMatchObject({ error: { message: expect.any(String) }, site: { visibility: "public" } });
    expect(visibility).toBe("public");
  }
  // A first publish where nobody picked who can open it.
  expect((await publish(fresh)).error).not.toBeNull();
  fails = "";
  expect(await publish(threadId, false)).toMatchObject({ error: null, site: { visibility: "private" }, sites: 1 });
});

it("keeps a site when one of its files is deleted, and forgets it once the site is", async () => {
  const { deps, thread, hosting } = await setup(), threadId = thread("live");
  saveSite(deps.db, threadId, site);
  hosting.mockResolvedValueOnce({ slug: "acme", deleted: "logo.png", storageBytes: 0 });
  await hostingRequest(deps, { action: "storage-delete", slug: "acme", key: "logo.png" });
  expect(savedSite(deps.db, threadId)?.slug).toBe("acme");
  hosting.mockResolvedValueOnce({ deleted: "acme" });
  await hostingRequest(deps, { action: "delete", slug: "acme" });
  expect(savedSite(deps.db, threadId)).toBeNull();
});

it("finds the first page that can go online, with no build and no wake", async () => {
  const { deps, service, thread } = await setup(), threadId = thread("look"), api = "http://p8787-1a2b3c4d.localhost/";
  const wake = vi.spyOn(service, "runOnVm"), look = vi.spyOn(service, "runInCheckout");
  const ready = { ok: true, root: "/site", folder: "dist", built: true, local: false }, build = { ok: false, code: "needs_build", folder: "/site" }, server = { ok: false, code: "needs_server" };
  const answers = async (urls: string[], ...found: object[]) => {
    look.mockClear();
    for (const answer of found) look.mockResolvedValueOnce(Buffer.from(`${JSON.stringify(answer)}\n`));
    return publishable(deps, threadId, urls);
  };
  // The first is on the user's own computer, so not in this sandbox.
  expect(await answers(["http://localhost:5173/", api, url], server, ready)).toEqual({ url, needsBuild: false });
  expect(look.mock.lastCall?.[2]?.toString()).toContain('"build":false');
  expect(await answers([url, api], build)).toEqual({ url, needsBuild: true });
  expect(await answers([url, api], server, server)).toBe(false);
  expect(await answers([url], { ok: false, code: "failed", message: "?" })).toBeNull();
  look.mockRejectedValueOnce(new SandboxAsleep());
  expect(await publishable(deps, threadId, [url])).toBeNull();
  expect(wake).not.toHaveBeenCalled();
});
