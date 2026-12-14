// The Docker driver against a real Docker daemon. Skipped where /var/run/docker.sock is missing.
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULTS } from "../src/config.js";
import { DockerDriver, named } from "../src/driver/docker.js";
import { hasDocker } from "./helpers.js";

const NAME = `room-drivertest${process.pid}`;
const RACE = [
  `room-drivertesta${process.pid}`,
  `room-drivertestb${process.pid}`,
];

describe.skipIf(!hasDocker)("Docker driver (runc)", () => {
  const driver = new DockerDriver();

  beforeAll(async () => {
    await driver.pull(DEFAULTS.image);
    await driver.remove(NAME);
  }, 900_000);
  afterAll(async () => {
    for (const name of [NAME, ...RACE]) await driver.remove(name);
  });

  it("gives two drivers' sandboxes different ports", async () => {
    const other = new DockerDriver();
    const opts = { image: DEFAULTS.image, memoryBytes: 1024 ** 3 };
    await Promise.all([
      driver.create(RACE[0]!, opts),
      other.create(RACE[1]!, opts),
    ]);
    const ports = await Promise.all([
      driver.start(RACE[0]!),
      other.start(RACE[1]!),
    ]);
    expect(ports[0]).not.toBe(ports[1]);
    for (const name of RACE) await driver.remove(name);
  }, 120_000);

  // Only Linux Docker binds published ports on the host itself; Docker on a Mac publishes them through its VM.
  it.skipIf(process.platform !== "linux")(
    "moves a new sandbox to another port when its own was taken before the first start",
    async () => {
      const opts = { image: DEFAULTS.image, memoryBytes: 1024 ** 3 };
      await driver.create(RACE[0]!, opts);
      // Learn the lowest free port, make the sandbox again on it, then hold it as another program would.
      const planned = await driver.start(RACE[0]!);
      await driver.remove(RACE[0]!);
      await driver.create(RACE[0]!, opts);
      const holder = createServer();
      await new Promise<void>((resolve, reject) => {
        holder.once("error", reject);
        holder.listen(planned, "127.0.0.1", () => resolve());
      });
      try {
        const port = await driver.start(RACE[0]!);
        expect(port).not.toBe(planned);
        expect(await driver.status(RACE[0]!)).toBe("running");
      } finally {
        holder.close();
        await driver.remove(RACE[0]!);
      }
    },
    120_000,
  );

  it("creates, starts, execs, writes, reads, stops and removes a sandbox", async () => {
    const opts = { image: DEFAULTS.image, memoryBytes: 1024 ** 3 };
    expect(await driver.status(NAME)).toBe("missing");
    expect(await driver.create(NAME, opts)).toEqual({ created: true });
    expect(await driver.create(NAME, opts)).toEqual({ created: false });
    expect(await driver.status(NAME)).toBe("stopped");

    const port = await driver.start(NAME);
    expect(port).toBeGreaterThanOrEqual(20_000);
    expect(port).toBeLessThanOrEqual(29_999);
    expect(await driver.start(NAME)).toBe(port);
    expect(await driver.status(NAME)).toBe("running");
    expect(await driver.list("room-drivertest")).toContainEqual({
      name: NAME,
      status: "running",
    });

    expect(await driver.exec(NAME, "id -un")).toMatchObject({
      exitCode: 0,
      output: "cloudroom-agent\n",
    });
    expect(await driver.exec(NAME, "id -un", { root: true })).toMatchObject({
      exitCode: 0,
      output: "root\n",
    });
    expect(await driver.exec(NAME, "exit 7")).toMatchObject({ exitCode: 7 });

    // Larger than one exec argument may hold, so it goes in chunks.
    const big = Buffer.alloc(300 * 1024, "x");
    await driver.writeFiles(NAME, [
      {
        path: "/etc/cloudroom/test-root",
        content: Buffer.from("one"),
        mode: 0o600,
      },
      {
        path: "/home/cloudroom-agent/test-dir/big",
        content: big,
        mode: 0o640,
        owner: "cloudroom-agent:cloudroom-agent",
      },
    ]);
    expect(
      (
        await driver.exec(
          NAME,
          "stat -c '%a %U' /etc/cloudroom/test-root /home/cloudroom-agent/test-dir/big",
          { root: true },
        )
      ).output,
    ).toBe("600 root\n640 cloudroom-agent\n");
    expect(
      (await driver.readFile(NAME, "/etc/cloudroom/test-root"))?.toString(),
    ).toBe("one");
    expect(
      (
        await driver.readFile(NAME, "/home/cloudroom-agent/test-dir/big")
      )?.equals(big),
    ).toBe(true);
    expect(await driver.readFile(NAME, "/etc/cloudroom/missing")).toBeNull();
    // The image's own folder keeps its owner and mode (docs/image.md).
    expect(
      (
        await driver.exec(NAME, "stat -c '%a %U:%G' /etc/cloudroom", {
          root: true,
        })
      ).output,
    ).toBe("750 root:cloudroom-agent\n");

    await expect(
      driver.writeFiles(NAME, [
        { path: "/etc/x'; rm -rf /", content: Buffer.alloc(0), mode: 0o600 },
      ]),
    ).rejects.toThrow("Unsafe sandbox path");

    await driver.stop(NAME);
    expect(await driver.status(NAME)).toBe("stopped");
    await driver.remove(NAME);
    expect(await driver.status(NAME)).toBe("missing");
    await driver.remove(NAME);
  }, 120_000);
});

it("rejects names that are not sandbox names", () => {
  expect(() => named("room-../x")).toThrow("Invalid sandbox name");
  expect(() => named("other")).toThrow("Invalid sandbox name");
  expect(named("room-0123abcd")).toBe("room-0123abcd");
});
