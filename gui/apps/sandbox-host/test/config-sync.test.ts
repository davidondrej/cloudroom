// The app's skills and instruction upload: tar checks, per-user storage, and unpacking into the right sandboxes.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxDirectory } from "../../server/src/services/cloudroom/sandboxes.js";
import { readConfigTar } from "../src/config-tar.js";
import { CONFIG_LIMIT, ConfigStore, Gate } from "../src/config-sync.js";
import { readBuffer } from "../src/http.js";
import { containerName } from "../src/sandboxes.js";
import type { User } from "../src/users.js";
import { FakeDriver } from "./fake-driver.js";
import { DockerDriver } from "../src/driver/docker.js";
import { realApply } from "./real-config.js";
import { hasDocker, startHost, TEST_DRIVER, type TestHost } from "./helpers.js";

const STAGE = "/home/cloudroom-agent/.cache/sandbox-host/config.tgz";

/** One ustar entry. `flag` "0" file, "5" directory, "1" hard link, "2" symlink. */
function ustar(
  entries: { name: string; flag?: string; link?: string; data?: string }[],
) {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100);
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write(entry.flag ?? "0", 156);
    header.write(entry.link ?? "", 157, 100);
    header.write("ustar\0" + "00", 257);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

describe("readConfigTar", () => {
  it("accepts the sync locations, with a real tar", async () => {
    const home = await mkdtemp(join(tmpdir(), "sbx-tar-"));
    try {
      await mkdir(join(home, ".claude/skills/a"), { recursive: true });
      await writeFile(join(home, ".claude/CLAUDE.md"), "hello");
      await writeFile(join(home, ".claude/skills/a/SKILL.md"), "skill");
      const list = join(home, "list");
      await writeFile(list, ".claude/CLAUDE.md\0.claude/skills/a/SKILL.md\0");
      const tar = spawnSync(
        "tar",
        [
          "-czf",
          "-",
          "--no-recursion",
          "--format",
          "ustar",
          "-C",
          home,
          "--null",
          "-T",
          list,
        ],
        { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: 1 << 20 },
      );
      expect(tar.status).toBe(0);
      expect(readConfigTar(tar.stdout).map((entry) => entry.path)).toEqual([
        ".claude/CLAUDE.md",
        ".claude/skills/a/SKILL.md",
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("accepts the empty tar the app sends to clear its skills", () => {
    expect(readConfigTar(gzipSync(Buffer.alloc(1024)))).toEqual([]);
  });

  it("reads files, directories and links of the allowed locations", () => {
    const entries = readConfigTar(
      ustar([
        { name: ".claude/skills/", flag: "5" },
        { name: ".claude/skills/a/SKILL.md", data: "x".repeat(600) },
        {
          name: ".codex/skills/a/SKILL.md",
          flag: "1",
          link: ".claude/skills/a/SKILL.md",
        },
      ]),
    );
    expect(entries.map((entry) => [entry.path, entry.type])).toEqual([
      [".claude/skills", "dir"],
      [".claude/skills/a/SKILL.md", "file"],
      [".codex/skills/a/SKILL.md", "link"],
    ]);
  });

  it.each([
    ["a parent segment", [{ name: "../x" }]],
    ["an absolute path", [{ name: "/etc/passwd" }]],
    ["a path outside the roots", [{ name: ".ssh/id_rsa" }]],
    [
      "a path under a root through ..",
      [{ name: ".claude/skills/../../.ssh/x" }],
    ],
    ["a symlink", [{ name: ".claude/skills/a", flag: "2", link: "/etc" }]],
    ["a pax header", [{ name: ".claude/CLAUDE.md", flag: "x" }]],
    [
      "a hard link to a private file",
      [{ name: ".claude/skills/a", flag: "1", link: ".ssh/x" }],
    ],
    ["a newline in a name", [{ name: ".claude/skills/a\nb" }]],
  ])("rejects %s", (_name, entries) => {
    expect(() => readConfigTar(ustar(entries))).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
  });

  it("rejects a bad checksum, bad gzip and a cut-off archive", () => {
    const gz = ustar([{ name: ".claude/CLAUDE.md", data: "hi" }]);
    const raw = gunzipSync(gz);
    raw[0] = raw[0]! ^ 1;
    expect(() => readConfigTar(gzipSync(raw))).toThrowError(/checksum/);
    expect(() => readConfigTar(Buffer.from("not gzip"))).toThrowError(/gzip/);
    const cut = gunzipSync(gz).subarray(0, 520);
    expect(() => readConfigTar(gzipSync(cut))).toThrowError(/ends inside/);
  });
});

it("refuses a body over the limit", async () => {
  const body = Readable.from([Buffer.alloc(10), Buffer.alloc(10)]);
  await expect(readBuffer(body as never, 15)).rejects.toMatchObject({
    status: 413,
  });
  expect(CONFIG_LIMIT).toBe(45 * 1024 * 1024);
});

describe("ConfigStore", () => {
  it("makes upload links that work once, for 10 minutes, for one user", async () => {
    let now = 1_000;
    const store = new ConfigStore("/unused", () => now);
    const token = store.issueUpload("u1");
    expect(store.takeUpload(token)).toBe("u1");
    expect(store.takeUpload(token)).toBeNull();
    const late = store.issueUpload("u2");
    now += 10 * 60 * 1000 + 1;
    expect(store.takeUpload(late)).toBeNull();
    expect(store.takeUpload("f".repeat(64))).toBeNull();
  });
});

it("keeps three upload links per user, the newest, and limits how many unpack at once", async () => {
  const store = new ConfigStore("/unused");
  const tokens = [1, 2, 3, 4].map(() => store.issueUpload("u1"));
  const other = store.issueUpload("u2");
  expect(store.takeUpload(tokens[0]!)).toBeNull();
  expect(store.takeUpload(tokens[3]!)).toBe("u1");
  expect(store.takeUpload(tokens[1]!)).toBe("u1");
  expect(store.takeUpload(other)).toBe("u2");

  const gate = new Gate(2);
  let active = 0;
  let most = 0;
  await Promise.all(
    [1, 2, 3, 4, 5].map(() =>
      gate.run(async () => {
        active += 1;
        most = Math.max(most, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
      }),
    ),
  );
  expect(most).toBe(2);
});

describe("tar prefix fields", () => {
  /** A one-file archive with its header rewritten: `magic` at byte 257, `prefix` at 345. */
  function withHeader(magic: string, version: string, prefix: string) {
    const raw = gunzipSync(ustar([{ name: "pwned1", data: "x" }]));
    raw.fill(0, 257, 265);
    raw.write(magic, 257, "latin1");
    raw.write(version, 263, "latin1");
    raw.write(prefix, 345, "latin1");
    raw.write("        ", 148);
    let sum = 0;
    for (const byte of raw.subarray(0, 512)) sum += byte;
    raw.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return gzipSync(raw);
  }

  it("uses the prefix of a POSIX ustar entry", () => {
    expect(
      readConfigTar(withHeader("ustar\0", "00", ".claude/skills")).map(
        (entry) => entry.path,
      ),
    ).toEqual([".claude/skills/pwned1"]);
  });

  it("ignores the prefix bytes of a GNU entry, as GNU tar does, so the path is the bare name", () => {
    // GNU tar would extract this to ./pwned1, so it must be judged as pwned1: outside the allowed roots.
    expect(() =>
      readConfigTar(withHeader("ustar ", " \0", ".claude/skills")),
    ).toThrowError(expect.objectContaining({ status: 400 }));
  });
});

describe("through the app's own upload", () => {
  const cleanup: (() => Promise<void>)[] = [];
  const realHome = process.env.HOME;
  afterEach(async () => {
    process.env.HOME = realHome;
    for (const each of cleanup.splice(0).reverse()) await each();
  });

  async function fakeHost() {
    const driver = new FakeDriver();
    const host = await startHost({ mode: "sandboxes" }, { driver });
    cleanup.push(
      () => host.stop(),
      () => driver.close(),
    );
    const sandboxes = host.host.sandboxes;
    const fake = (user: User, thread: string) =>
      driver.sandboxes.get(containerName(sandboxes.record(user.id, thread)!))!;
    return { host, driver, sandboxes, fake };
  }

  /** Makes a home with these skills and instructions, and uploads it the way the app does. */
  async function upload(
    host: TestHost,
    user: User,
    skills: string[],
    claude: string,
  ) {
    const home = await mkdtemp(join(tmpdir(), "sbx-home-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    await mkdir(join(home, ".claude/skills"), { recursive: true });
    await writeFile(join(home, ".claude/CLAUDE.md"), claude);
    for (const skill of skills) {
      await mkdir(join(home, ".claude/skills", skill), { recursive: true });
      await writeFile(
        join(home, ".claude/skills", skill, "SKILL.md"),
        `---\nname: ${skill}\ndescription: test skill ${skill}\n---\n${skill}\n`,
      );
    }
    process.env.HOME = home;
    const directory = new SandboxDirectory(async () => ({
      website: host.url,
      userId: user.id,
      token: user.sandboxToken,
    }));
    await directory.copyMacConfig(() => true, true);
  }

  const tars = (commands: string[]) =>
    commands.filter((command) => command.includes("tar -xzf"));

  it("unpacks a user's upload into their awake sandbox and no one else's", async () => {
    const { host, sandboxes, fake } = await fakeHost();
    await sandboxes.wake(host.owner, "thr_o");
    await sandboxes.wake(host.member, "thr_m");
    await upload(host, host.member, ["demo"], "member rules");

    await vi.waitFor(() =>
      expect(tars(fake(host.member, "thr_m").commands)).toHaveLength(1),
    );
    expect(fake(host.member, "thr_m").files.has(STAGE)).toBe(true);
    const stored = await host.host.configs.current(host.member.id);
    expect([...(stored?.files ?? [])].sort()).toEqual([
      ".claude/CLAUDE.md",
      ".claude/skills/demo/SKILL.md",
    ]);
    expect(await host.host.configs.current(host.owner.id)).toBeNull();
    expect(fake(host.owner, "thr_o").files.has(STAGE)).toBe(false);
    expect(tars(fake(host.owner, "thr_o").commands)).toHaveLength(0);
  });

  it("gives each user their own files at wake", async () => {
    const { host, sandboxes, fake } = await fakeHost();
    await upload(host, host.owner, ["owners"], "owner rules");
    await upload(host, host.member, ["members"], "member rules");
    await sandboxes.wake(host.owner, "thr_o");
    await sandboxes.wake(host.member, "thr_m");
    const staged = (user: User, thread: string) =>
      createHash("sha256")
        .update(fake(user, thread).files.get(STAGE)!.content)
        .digest("hex");
    expect(staged(host.owner, "thr_o")).toBe(
      (await host.host.configs.current(host.owner.id))!.digest,
    );
    expect(staged(host.member, "thr_m")).toBe(
      (await host.host.configs.current(host.member.id))!.digest,
    );
    expect(staged(host.owner, "thr_o")).not.toBe(staged(host.member, "thr_m"));
  });

  it("applies to a sleeping sandbox at its next wake, and once per change", async () => {
    const { host, sandboxes, fake } = await fakeHost();
    await sandboxes.wake(host.member, "thr_m");
    const record = sandboxes.record(host.member.id, "thr_m")!;
    const sleep = () =>
      sandboxes.serial(`${host.member.id}/thr_m`, () =>
        host.host.lifecycle.sleep(record, true),
      );
    await sleep();
    await upload(host, host.member, ["demo"], "rules");
    expect(tars(fake(host.member, "thr_m").commands)).toHaveLength(0);

    await sandboxes.wake(host.member, "thr_m");
    expect(tars(fake(host.member, "thr_m").commands)).toHaveLength(1);
    await sleep();
    await sandboxes.wake(host.member, "thr_m");
    expect(tars(fake(host.member, "thr_m").commands)).toHaveLength(1);
  });

  it("removes a skill the next upload no longer has", async () => {
    const { host, sandboxes, fake } = await fakeHost();
    await sandboxes.wake(host.member, "thr_m");
    await upload(host, host.member, ["demo", "keep"], "rules");
    await vi.waitFor(() =>
      expect(tars(fake(host.member, "thr_m").commands)).toHaveLength(1),
    );
    await upload(host, host.member, ["keep"], "rules");
    await vi.waitFor(() =>
      expect(tars(fake(host.member, "thr_m").commands)).toHaveLength(2),
    );
    const commands = fake(host.member, "thr_m").commands;
    expect(
      commands.some(
        (command) =>
          command.includes("rm -f --") &&
          command.includes(".claude/skills/demo/SKILL.md") &&
          !command.includes(".claude/skills/keep/SKILL.md"),
      ),
    ).toBe(true);
  });

  it("takes an upload link once, and names the first bad entry", async () => {
    const { host } = await fakeHost();
    const link = async () => {
      const reply = await fetch(`${host.url}/api/desktop/config`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from(`${host.member.id}:${host.member.sandboxToken}`).toString("base64")}`,
        },
        body: JSON.stringify({ action: "upload" }),
      });
      return ((await reply.json()) as { url: string }).url;
    };
    const url = await link();
    const good = gzipSync(Buffer.alloc(1024));
    expect((await fetch(url, { method: "PUT", body: good })).status).toBe(200);
    expect((await fetch(url, { method: "PUT", body: good })).status).toBe(404);

    const bad = await fetch(await link(), {
      method: "PUT",
      body: ustar([{ name: ".ssh/authorized_keys", data: "x" }]),
    });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain(".ssh/authorized_keys");
    // The refused upload did not replace the stored one.
    expect((await host.host.configs.current(host.member.id))?.files).toEqual(
      [],
    );
  });
});

describe.skipIf(!hasDocker)(`in a real sandbox (${TEST_DRIVER})`, () => {
  it("unpacks as the agent, replaces the set, and leaves no staged file", async () => {
    const driver = new DockerDriver({ name: TEST_DRIVER });
    const { first, second } = await realApply(
      driver,
      TEST_DRIVER === "kata" ? "kata" : undefined,
    );
    expect(first).toContain("real rules");
    expect(first).toContain("demo");
    expect(first).toContain("keep");
    expect(first).toContain("cloudroom-agent");
    expect(first).not.toContain("config.tgz");
    expect(second).toContain("keep");
    expect(second).not.toContain("demo");
  }, 300_000);
});
