// The Docker driver against a real Docker daemon. Skipped where /var/run/docker.sock is missing.
// The kata cases run only where Docker lists a "kata" runtime (deploy/kata.md).
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { release } from "node:os";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "../src/config.js";
import type { CreateOpts } from "../src/driver/index.js";
import { DockerDriver, named } from "../src/driver/docker.js";
import { BlockLog } from "../src/egress/blocked.js";
import { Policy } from "../src/egress/policy.js";
import { EgressProxy } from "../src/egress/proxy.js";
import type { User } from "../src/users.js";
import { hasDocker } from "./helpers.js";

const runtimes = hasDocker ? await new DockerDriver().runtimes() : [];

function driverCases(runtime: "runc" | "kata") {
  const NAME = `room-drivertest-${runtime}${process.pid}`;
  const RACE = [
    `room-drivertesta-${runtime}${process.pid}`,
    `room-drivertestb-${runtime}${process.pid}`,
  ];
  const driver = new DockerDriver({ name: runtime });
  const sandboxOpts: CreateOpts = {
    image: DEFAULTS.image,
    memoryBytes: 1024 ** 3,
    ...(runtime === "kata" ? { runtime } : {}),
  };

  beforeAll(async () => {
    await driver.pull(DEFAULTS.image);
    await driver.remove(NAME);
  }, 900_000);
  afterAll(async () => {
    for (const name of [NAME, ...RACE]) await driver.remove(name);
  });

  it("gives two drivers' sandboxes different ports", async () => {
    const other = new DockerDriver({ name: runtime });
    const opts = sandboxOpts;
    await Promise.all([
      driver.create(RACE[0]!, opts),
      other.create(RACE[1]!, opts),
    ]);
    const ports = (
      await Promise.all([driver.start(RACE[0]!), other.start(RACE[1]!)])
    ).map((endpoint) => endpoint.port);
    expect(ports[0]).not.toBe(ports[1]);
    for (const name of RACE) await driver.remove(name);
  }, 120_000);

  // Only Linux Docker binds published ports on the host itself; Docker on a Mac publishes them through its VM.
  it.skipIf(process.platform !== "linux")(
    "moves a new sandbox to another port when its own was taken before the first start",
    async () => {
      const opts = sandboxOpts;
      await driver.create(RACE[0]!, opts);
      // Learn the lowest free port, make the sandbox again on it, then hold it as another program would.
      const planned = (await driver.start(RACE[0]!)).port;
      await driver.remove(RACE[0]!);
      await driver.create(RACE[0]!, opts);
      const holder = createServer();
      await new Promise<void>((resolve, reject) => {
        holder.once("error", reject);
        holder.listen(planned, "127.0.0.1", () => resolve());
      });
      try {
        const port = (await driver.start(RACE[0]!)).port;
        expect(port).not.toBe(planned);
        expect(await driver.status(RACE[0]!)).toBe("running");
      } finally {
        holder.close();
        await driver.remove(RACE[0]!);
      }
    },
    120_000,
  );

  // Only Linux Docker puts a network gateway on the host itself; Docker on a Mac keeps it inside its VM.
  describe.skipIf(process.platform !== "linux")("isolated network", () => {
    const NET = `sbxtest-${runtime}${process.pid}`;
    // 172.29.x.0/24, a different x for each runtime and run; production uses 172.30.0.0/24.
    const SUBNET = `172.29.${(process.pid % 200) + (runtime === "kata" ? 50 : 0)}.0/24`;
    const NAMES = [NAME + "-a", NAME + "-b"];
    const member = {
      id: "m",
      extraDomains: [],
      tailnetDomains: [],
      disabled: false,
    } as unknown as User;
    let gateway = "";
    let proxy: EgressProxy;
    let dir = "";
    const addresses: string[] = [];
    const networked: CreateOpts = { ...sandboxOpts, network: NET };

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), "sbx-net-"));
      ({ gateway } = await driver.ensureNetwork(NET, SUBNET));
      for (const name of NAMES) {
        await driver.remove(name);
        await driver.create(name, networked);
        addresses.push((await driver.start(name)).address);
      }
      const policy = new Policy(dir);
      await policy.load();
      proxy = new EgressProxy(
        (ip) => (addresses.includes(ip) ? member : null),
        policy,
        new BlockLog(),
      );
      await proxy.listen(gateway, 0);
    }, 300_000);

    afterAll(async () => {
      await proxy?.close();
      for (const name of NAMES) await driver.remove(name);
      spawnSync("docker", ["network", "rm", NET]);
      await rm(dir, { recursive: true, force: true });
    });

    const inside = async (command: string) =>
      (await driver.exec(NAMES[0]!, command, { timeoutMs: 40_000 })).exitCode;
    // `%{http_connect}` is the proxy's answer to CONNECT, so a refusal reads 403 and not curl's 000.
    const viaProxy = (url: string, format: "http_code" | "http_connect") =>
      `curl -sS -m 15 -o /dev/null -w '%{${format}}' -x http://${gateway}:${proxy.port} ${url}; true`;

    it("makes an internal network with no traffic between sandboxes, once", async () => {
      expect((await driver.ensureNetwork(NET, SUBNET)).gateway).toBe(gateway);
      const found = JSON.parse(
        spawnSync("docker", ["network", "inspect", NET]).stdout.toString(),
      )[0];
      expect(found.Internal).toBe(true);
      expect(found.Options["com.docker.network.bridge.enable_icc"]).toBe(
        "false",
      );
    });

    it("refuses an existing network that is not isolated", async () => {
      const open = `sbxtest-open-${runtime}${process.pid}`;
      spawnSync("docker", ["network", "create", open]);
      try {
        await expect(driver.ensureNetwork(open, SUBNET)).rejects.toThrow(
          "not isolated",
        );
      } finally {
        spawnSync("docker", ["network", "rm", open]);
      }
    });

    it("starts on the network, answers at its own address, and is on only that network", async () => {
      expect(addresses[0]).toMatch(/^172\.29\./);
      expect(await driver.networksOf(NAMES[0]!)).toEqual([NET]);
      expect((await driver.start(NAMES[0]!)).port).toBe(9840);
      // Something answering on 9840 inside, reached from here (the host) at the sandbox's address.
      await driver.exec(
        NAMES[0]!,
        "nohup python3 -m http.server 9840 >/dev/null 2>&1 &",
        { detached: true },
      );
      await vi.waitFor(
        async () => {
          const response = await fetch(`http://${addresses[0]}:9840/`, {
            signal: AbortSignal.timeout(2_000),
          });
          expect(response.status).toBe(200);
        },
        { timeout: 20_000, interval: 500 },
      );
    }, 60_000);

    it("has no route out, and no way to another sandbox or the LAN", async () => {
      expect(await inside("curl -sS -m 5 https://example.com")).not.toBe(0);
      expect(await inside(`bash -c '</dev/tcp/${addresses[1]}/9840'`)).not.toBe(
        0,
      );
      expect(await inside("bash -c '</dev/tcp/10.10.10.10/53'")).not.toBe(0);
      expect(await inside("curl -sS -m 5 http://169.254.169.254/")).not.toBe(0);
    }, 60_000);

    it("reaches an allowed site through the proxy, and gets 403 for another", async () => {
      const allowed = await driver.exec(
        NAMES[0]!,
        viaProxy("https://api.github.com/zen", "http_code"),
        { timeoutMs: 40_000 },
      );
      expect(allowed.output?.trim()).toBe("200");
      const refused = await driver.exec(
        NAMES[0]!,
        viaProxy("https://example.com/", "http_connect"),
        { timeoutMs: 40_000 },
      );
      expect(refused.output?.trim()).toMatch(/403$/);
    }, 90_000);

    it("moves a sandbox from the default bridge onto the network while it is stopped", async () => {
      const legacy = NAME + "-legacy";
      await driver.remove(legacy);
      await driver.create(legacy, sandboxOpts);
      try {
        expect(await driver.networksOf(legacy)).toEqual(["bridge"]);
        expect(await driver.joinOnly(legacy, NET)).toBe(true);
        expect(await driver.networksOf(legacy)).toEqual([NET]);
        const endpoint = await driver.start(legacy);
        expect(endpoint.port).toBe(9840);
        expect(endpoint.address).toMatch(/^172\.29\./);
      } finally {
        await driver.remove(legacy);
      }
    }, 120_000);
  });

  it("creates, starts, execs, writes, reads, stops and removes a sandbox", async () => {
    const opts = sandboxOpts;
    expect(await driver.status(NAME)).toBe("missing");
    expect(await driver.create(NAME, opts)).toEqual({ created: true });
    expect(await driver.create(NAME, opts)).toEqual({ created: false });
    expect(await driver.status(NAME)).toBe("stopped");

    const port = (await driver.start(NAME)).port;
    expect(port).toBeGreaterThanOrEqual(20_000);
    expect(port).toBeLessThanOrEqual(29_999);
    expect((await driver.start(NAME)).port).toBe(port);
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

  it("mounts a host folder read-only and refuses a bind that is not", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bind-"));
    await writeFile(join(dir, "a.txt"), "hello");
    await chmod(dir, 0o755);
    await chmod(join(dir, "a.txt"), 0o644);
    try {
      await expect(
        driver.create(NAME, { ...sandboxOpts, binds: [`${dir}:/shared/t`] }),
      ).rejects.toThrow(/read-only/);
      await expect(
        driver.create(NAME, { ...sandboxOpts, binds: [`${dir}:/shared/t:rw`] }),
      ).rejects.toThrow(/read-only/);
      expect(await driver.status(NAME)).toBe("missing");

      await driver.create(NAME, {
        ...sandboxOpts,
        binds: [`${dir}:/shared/t:ro`],
      });
      await driver.start(NAME);
      expect(await driver.exec(NAME, "cat /shared/t/a.txt")).toMatchObject({
        exitCode: 0,
        output: "hello",
      });
      for (const root of [false, true]) {
        for (const command of [
          "touch /shared/t/b",
          "rm /shared/t/a.txt",
          "echo x > /shared/t/a.txt",
        ]) {
          const result = await driver.exec(NAME, command, { root });
          expect(
            result.exitCode,
            `${command} as ${root ? "root" : "agent"}`,
          ).toBeGreaterThan(0);
          expect(result.output).toMatch(/Read-only file system/);
        }
      }
      expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("hello");
    } finally {
      await driver.remove(NAME);
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("gives sandboxes no raw sockets, even to root", async () => {
    await driver.create(NAME, sandboxOpts);
    try {
      await driver.start(NAME);
      for (const root of [false, true]) {
        const bounding = (
          await driver.exec(NAME, "grep CapBnd /proc/self/status", { root })
        ).output?.match(/CapBnd:\s+([0-9a-f]+)/)?.[1];
        expect(bounding).toBeTruthy();
        const NET_RAW = 1n << 13n;
        expect(BigInt(`0x${bounding}`) & NET_RAW).toBe(0n);
      }
    } finally {
      await driver.remove(NAME);
    }
  }, 120_000);

  // Under Kata the sandbox has its own kernel; under runc it shares the host's.
  it("runs on its own kernel only under kata", async () => {
    await driver.create(NAME, sandboxOpts);
    try {
      await driver.start(NAME);
      const inside = (await driver.exec(NAME, "uname -r")).output?.trim();
      expect(inside).toBeTruthy();
      if (runtime === "kata") expect(inside).not.toBe(release());
      else if (process.platform === "linux") expect(inside).toBe(release());
    } finally {
      await driver.remove(NAME);
    }
  }, 120_000);
}

describe.skipIf(!hasDocker)("Docker driver (runc)", () => driverCases("runc"));
describe.skipIf(!runtimes.includes("kata"))("Docker driver (kata)", () =>
  driverCases("kata"),
);

it("rejects names that are not sandbox names", () => {
  expect(() => named("room-../x")).toThrow("Invalid sandbox name");
  expect(() => named("other")).toThrow("Invalid sandbox name");
  expect(named("room-0123abcd")).toBe("room-0123abcd");
});
