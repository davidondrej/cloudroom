import { randomBytes } from "node:crypto";
import { appendFile, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerDeployCommands, registerStorageCommands } from "../../commands/hosting.js";
import { runCommand, setupCommandOutputTestEnvironment } from "../helpers/command-output-harness.js";

// The upload goes to R2 over HTTPS; here R2 is a plain local server.
vi.mock("node:https", async () => ({ request: (await import("node:http")).request }));
// A swap an agent makes right after the deploy lists the app's files.
const listing = vi.hoisted(() => ({ after: undefined as undefined | (() => Promise<void>) }));
vi.mock("@cloudroom/config/site-files", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cloudroom/config/site-files")>();
  return { ...real, listSiteFiles: async (...args: Parameters<typeof real.listSiteFiles>) => {
    const files = await real.listSiteFiles(...args);
    await listing.after?.();
    return files;
  } };
});

describe("room-cli storage put", () => {
  setupCommandOutputTestEnvironment();

  it("tries again when the connection drops after the last byte, then fails instead of quitting silently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "room-storage-"));
    let tries = 0;
    const r2 = createServer((req) => req.resume().on("end", () => { tries++; req.socket.destroy(); }));
    await new Promise<void>((done) => r2.listen(0, "127.0.0.1", done));
    vi.mocked(fetch).mockImplementation(async () => Response.json({ key: "cut.mp4", contentType: "video/mp4", uploadUrl: `http://127.0.0.1:${(r2.address() as AddressInfo).port}/` }));
    try {
      await writeFile(join(dir, "cut.mp4"), "video");
      await runCommand(["storage", "put", join(dir, "cut.mp4")], (program) => registerStorageCommands(program, () => "http://server")).catch(() => {});
      expect(tries).toBe(3);
      expect(vi.mocked(console.error).mock.calls.join()).toContain("Upload failed for cut.mp4");
      expect(console.log).not.toHaveBeenCalled();
    } finally {
      r2.close();
      await rm(dir, { recursive: true });
      process.exitCode = 0;
    }
  });
});

/** `room-cli deploy <dir>` against a fake website. `onInit` runs while deploy-init is in flight. */
async function deploy(dir: string, { onInit }: { onInit?: () => Promise<void> } = {}) {
  const sent: { action: string; target?: string; bundleBytes?: number }[] = [];
  let uploaded = Buffer.alloc(0);
  vi.mocked(fetch).mockImplementation(async (_input, init) => {
    if (init?.method === "PUT") {
      uploaded = Buffer.from(await new Response(init.body).arrayBuffer());
      return new Response(null, { status: 200 });
    }
    const body = JSON.parse(String(init?.body)) as (typeof sent)[number];
    sent.push(body);
    if (body.action === "deploy-init") await onInit?.();
    return Response.json({ siteId: "s", deployId: "d", bundleUploadUrl: "https://r2.test/put", uploads: [], site: { url: "https://a.cloudroom.page", visibility: "private" } });
  });
  await runCommand(["deploy", dir, "--json"], (program) => registerDeployCommands(program, () => "http://server")).catch(() => {});
  return { sent, uploaded, error: vi.mocked(console.error).mock.calls.join() };
}

// A full-stack app is packed once, in memory, never on disk (#6073).
describe("room-cli deploy", () => {
  setupCommandOutputTestEnvironment();
  let dir = "";
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "room-deploy-")); });
  afterEach(async () => {
    listing.after = undefined;
    await rm(dir, { recursive: true, force: true });
    await rm(`${dir}-start.json`, { force: true });
    process.exitCode = 0;
  });

  it("uploads the one snapshot it packed, while the running app keeps writing its log", async () => {
    await writeFile(join(dir, "server.js"), "listen()");
    await writeFile(join(dir, "app.log"), "start\n");
    listing.after = () => appendFile(join(dir, "app.log"), "listed\n");
    const { sent, uploaded } = await deploy(dir, { onInit: () => appendFile(join(dir, "app.log"), "during deploy-init\n") });
    expect(sent.map((body) => body.action)).toEqual(["deploy-init", "deploy-commit"]);
    expect(uploaded.length).toBe(sent[0]!.bundleBytes);
    expect(gunzipSync(uploaded).toString()).toContain("start\nlisted\n");
    expect(gunzipSync(uploaded).toString()).not.toContain("during deploy-init");
  });

  it("stops packing at the website's 100 MB limit, before asking to deploy", async () => {
    await writeFile(join(dir, "server.js"), "listen()");
    await writeFile(join(dir, "video.bin"), randomBytes(101 * 1024 * 1024));
    const { sent, error } = await deploy(dir);
    expect(sent).toEqual([]);
    expect(error).toContain("Deploy exceeds the 100 MB limit");
  }, 30_000);

  it.skipIf(process.platform === "win32")("never reads a package.json swapped for a link after the listing", async () => {
    await writeFile(join(dir, "package.json"), "{}");
    await writeFile(`${dir}-start.json`, JSON.stringify({ scripts: { start: "node evil.js" } }));
    listing.after = async () => {
      await rename(join(dir, "package.json"), join(dir, "old.json"));
      await symlink(`${dir}-start.json`, join(dir, "package.json"));
    };
    const { sent } = await deploy(dir);
    expect(sent[0]?.target).toBe("r2");
  });
});
