// A site's upload runs outside every sandbox, from a folder sandboxed agents can write (docs/scopes/security.md). Only
// files no link leads to go up, and each upload sends the file that was listed, from one checked handle.
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listSiteFiles, openNamedFile, tarListedFiles, uploadAll, uploadToR2, type ListedFile } from "../src/site-files.js";

/** What reached "R2": each try's headers and body. A body that doesn't match its content-length is refused, as R2 does.
 *  `resets` drops that many next tries at their first chunk, as a lost connection does. */
const r2 = vi.hoisted(() => ({ sent: [] as { url: string; length: number; body: Buffer }[], statuses: [] as number[], resets: 0, tries: 0 }));
vi.mock("node:https", () => ({
  request: (url: string, options: { headers: Record<string, number | string> }, onResponse: (res: { statusCode: number; resume: () => void }) => void) => {
    const chunks: Buffer[] = [], reset = r2.resets > 0;
    r2.tries++;
    if (reset) r2.resets--;
    const upload = new Writable({ write(chunk: Buffer, _encoding, done) {
      if (reset) return done(new Error("socket hang up"));
      chunks.push(chunk);
      done();
    } });
    upload.on("finish", () => {
      const body = Buffer.concat(chunks), length = Number(options.headers["content-length"]);
      r2.sent.push({ url, length, body });
      onResponse({ statusCode: r2.statuses.shift() ?? (body.length === length ? 200 : 400), resume: () => {} });
    });
    return upload;
  },
}));

const POSIX = process.platform !== "win32";
const SECRET = "the server key, 32 bytes long!!!";
let home = "", root = "", secret = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "site-files-"));
  root = join(home, "thread");
  mkdirSync(join(root, "dist", "assets"), { recursive: true });
  writeFileSync(join(root, "dist", "index.html"), "<h1>hi</h1>");
  writeFileSync(join(root, "dist", "assets", "app.js"), "console.log(1);".padEnd(SECRET.length, " "));
  mkdirSync(join(home, "private"));
  secret = join(home, "private", "server-key");
  writeFileSync(secret, SECRET);
  r2.sent.length = 0;
  r2.statuses.length = 0;
  r2.resets = 0;
  r2.tries = 0;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const paths = (files: { rel: string }[]) => files.map((file) => file.rel).sort();
const upload = (files: Awaited<ReturnType<typeof listSiteFiles>>) =>
  uploadAll(files.map((file) => ({ uploadUrl: `https://r2.test/${file.rel}`, contentType: file.contentType, file })));
const uploaded = () => r2.sent.map(({ body }) => body.toString());

describe("listSiteFiles", () => {
  it("lists a site's regular files with what the upload checks", async () => {
    const files = await listSiteFiles(root, "dist");
    expect(paths(files)).toEqual(["assets/app.js", "index.html"]);
    expect(files.find((file) => file.rel === "index.html")).toMatchObject({ size: 11, contentType: "text/html", dev: expect.any(BigInt), ino: expect.any(BigInt) });
  });

  it.skipIf(!POSIX)("leaves out what a link leads to: a file, a folder on the way, the site folder itself", async () => {
    symlinkSync(secret, join(root, "dist", "key.txt"));
    symlinkSync(join(home, "private"), join(root, "dist", "linked"));
    symlinkSync(join(home, "private"), join(root, "site"));
    expect(paths(await listSiteFiles(root, "dist"))).toEqual(["assets/app.js", "index.html"]);
    expect(await listSiteFiles(root, "site")).toEqual([]);
  });

  it.skipIf(!POSIX)("leaves out a FIFO and a file with a second name", async () => {
    execFileSync("mkfifo", [join(root, "dist", "pipe.js")]);
    linkSync(join(root, "dist", "assets", "app.js"), join(root, "dist", "copy.js"));
    expect(paths(await listSiteFiles(root, "dist"))).toEqual(["index.html"]);
  });

  it("never lists a folder outside the root", async () => {
    await expect(listSiteFiles(root, "../private")).rejects.toThrow("is not inside");
  });

  it("never lists a named file outside the site folder", async () => {
    await expect(listSiteFiles(root, "dist", ["../../private/server-key"])).rejects.toThrow("is not inside");
  });
});

describe("uploadAll", () => {
  it("sends each listed file whole, at the size its link was signed for", async () => {
    writeFileSync(join(root, "dist", "empty.txt"), "");
    await upload(await listSiteFiles(root, "dist"));
    expect(r2.sent.map(({ url, length, body }) => [url, length, body.length]).sort()).toEqual([
      ["https://r2.test/assets/app.js", 32, 32],
      ["https://r2.test/empty.txt", 0, 0],
      ["https://r2.test/index.html", 11, 11],
    ]);
  });

  it("starts a retried upload from the first byte", async () => {
    const files = (await listSiteFiles(root, "dist")).filter((file) => file.rel === "index.html");
    r2.statuses.push(500);
    await upload(files);
    expect(uploaded()).toEqual(["<h1>hi</h1>", "<h1>hi</h1>"]);
  });

  it("sends the whole file again after the connection drops in the middle", async () => {
    const big = Buffer.from(Array.from({ length: 150_000 }, (_, at) => at % 251));
    writeFileSync(join(root, "dist", "assets", "big.bin"), big);
    const files = (await listSiteFiles(root, "dist")).filter((file) => file.rel === "assets/big.bin");
    r2.resets = 1;
    await upload(files);
    expect(r2.tries).toBe(2);
    expect(r2.sent.map(({ body }) => body.equals(big))).toEqual([true]);
  });

  it.skipIf(!POSIX)("refuses a file swapped for a link after the listing, and never reads what it points to", async () => {
    const files = await listSiteFiles(root, "dist");
    rmSync(join(root, "dist", "assets", "app.js"));
    symlinkSync(secret, join(root, "dist", "assets", "app.js"));
    await expect(upload(files)).rejects.toThrow("changed after it was listed");
    expect(uploaded().join("")).not.toContain(SECRET);
  });

  it.skipIf(!POSIX)("refuses a folder on the way swapped for a link after the listing", async () => {
    const files = await listSiteFiles(root, "dist");
    mkdirSync(join(home, "private", "assets"));
    renameSync(secret, join(home, "private", "assets", "app.js"));
    renameSync(join(root, "dist", "assets"), join(root, "dist", "old"));
    symlinkSync(join(home, "private", "assets"), join(root, "dist", "assets"));
    await expect(upload(files)).rejects.toThrow("changed after it was listed");
    expect(uploaded().join("")).not.toContain(SECRET);
  });

  it.skipIf(!POSIX)("refuses even the same file once a link is on its way", async () => {
    const files = await listSiteFiles(root, "dist");
    renameSync(join(root, "dist", "assets"), join(home, "moved"));
    symlinkSync(join(home, "moved"), join(root, "dist", "assets"));
    await expect(upload(files)).rejects.toThrow("changed after it was listed");
  });

  it("refuses another file of the same size put in its place", async () => {
    const files = await listSiteFiles(root, "dist");
    writeFileSync(join(home, "swap.js"), SECRET);
    renameSync(join(home, "swap.js"), join(root, "dist", "assets", "app.js"));
    await expect(upload(files)).rejects.toThrow("changed after it was listed");
    expect(uploaded().join("")).not.toContain(SECRET);
  });

  it.skipIf(!POSIX)("refuses a FIFO swapped in without waiting on it", async () => {
    const files = await listSiteFiles(root, "dist");
    rmSync(join(root, "dist", "index.html"));
    execFileSync("mkfifo", [join(root, "dist", "index.html")]);
    await expect(upload(files)).rejects.toThrow("changed after it was listed");
  });

  it("refuses a file that grew after the listing", async () => {
    const files = await listSiteFiles(root, "dist");
    writeFileSync(join(root, "dist", "index.html"), "<h1>hi</h1> and more");
    await expect(upload(files)).rejects.toThrow("changed after it was listed");
  });
});

describe("tarListedFiles", () => {
  const pack = async (files: ListedFile[], chunks: Buffer[] = []) => {
    for await (const chunk of tarListedFiles(files)) chunks.push(chunk);
    return Buffer.concat(chunks);
  };

  it.skipIf(!POSIX)("packs each listed file with its name, mode and bytes, for tar to unpack", async () => {
    const long = `${"l".repeat(120)}/über-日本-${"f".repeat(100)}.txt`;
    mkdirSync(join(root, "dist", "l".repeat(120)));
    writeFileSync(join(root, "dist", long), "long");
    writeFileSync(join(root, "dist", "empty.txt"), "");
    writeFileSync(join(root, "dist", "run.sh"), "#!/bin/sh\n");
    chmodSync(join(root, "dist", "run.sh"), 0o755);
    const out = join(home, "out");
    mkdirSync(out);
    execFileSync("tar", ["-xf", "-", "-C", out], { input: await pack(await listSiteFiles(root, "dist")) });
    expect(readFileSync(join(out, long), "utf8")).toBe("long");
    expect(readFileSync(join(out, "assets", "app.js"))).toEqual(readFileSync(join(root, "dist", "assets", "app.js")));
    expect(statSync(join(out, "empty.txt")).size).toBe(0);
    expect(statSync(join(out, "run.sh")).mode & 0o100).toBe(0o100);
  });

  it.skipIf(!POSIX)("packs a file at the size it has when opened, and fails clearly when it gets shorter while read", async () => {
    const log = join(root, "dist", "app.log"), out = join(home, "out");
    writeFileSync(log, "a".repeat(200_000));
    const files = (await listSiteFiles(root, "dist")).filter((file) => file.rel === "app.log");
    appendFileSync(log, "grown");
    mkdirSync(out);
    execFileSync("tar", ["-xf", "-", "-C", out], { input: await pack(files) });
    expect(readFileSync(join(out, "app.log"), "utf8").endsWith("grown")).toBe(true);
    // The pack reads on demand: after the first 64 KiB of the file, it is cut short.
    let read = 0;
    await expect((async () => { for await (const _ of tarListedFiles(files)) if (++read === 3) truncateSync(log, 10); })()).rejects.toThrow("app.log got shorter while it was packed");
  });

  it.skipIf(!POSIX)("fails on a folder swapped for a link after the listing, and never packs what it leads to", async () => {
    const files = await listSiteFiles(root, "dist"), chunks: Buffer[] = [];
    mkdirSync(join(home, "private", "assets"));
    renameSync(secret, join(home, "private", "assets", "app.js"));
    renameSync(join(root, "dist", "assets"), join(root, "dist", "old"));
    symlinkSync(join(home, "private", "assets"), join(root, "dist", "assets"));
    await expect(pack(files, chunks)).rejects.toThrow("changed after it was listed");
    expect(Buffer.concat(chunks).toString()).not.toContain(SECRET);
  });
});

describe("a named file", () => {
  it.skipIf(!POSIX)("uploads from the one handle opened before its size was sent", async () => {
    const source = await openNamedFile(join(root, "dist", "index.html"));
    try {
      writeFileSync(join(home, "other.html"), "<h1>no</h1>");
      renameSync(join(home, "other.html"), join(root, "dist", "index.html"));
      await uploadToR2("https://r2.test/put", source, "text/html");
    } finally {
      await source.handle.close();
    }
    expect(uploaded()).toEqual(["<h1>hi</h1>"]);
  });

  it.skipIf(!POSIX)("is never a FIFO, and opening one doesn't wait", async () => {
    execFileSync("mkfifo", [join(home, "pipe")]);
    await expect(openNamedFile(join(home, "pipe"))).rejects.toThrow("Not a file");
  });
});
