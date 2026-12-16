// Sandboxes on the isolated network: how they are made, what agents are told, and sandboxes made before it.
import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULTS,
  updateConfigFile,
  validate,
  type Config,
} from "../src/config.js";
import { containerName } from "../src/sandboxes.js";
import { fromSubnet, inSubnet } from "../src/server.js";
import { FakeDriver } from "./fake-driver.js";
import { startHost, type TestHost } from "./helpers.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const each of cleanup.splice(0).reverse()) await each();
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) =>
    probe.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function networkHost(driver = new FakeDriver()) {
  const network = {
    name: "sandbox-net",
    subnet: "172.30.0.0/24",
    egressPort: await freePort(),
  };
  const host = await startHost({ mode: "sandboxes", network }, { driver });
  cleanup.push(
    () => host.stop(),
    () => driver.close(),
  );
  return { host, driver, network };
}

const fakeOf = (
  host: TestHost,
  driver: FakeDriver,
  thread: string,
  user = host.owner,
) =>
  driver.sandboxes.get(
    containerName(host.host.sandboxes.record(user.id, thread)!),
  )!;

describe("config.network", () => {
  const base = {
    ...DEFAULTS,
    publicOrigin: "http://127.0.0.1:8790",
    sandboxDomain: "",
    dataDir: "/x",
    passwordHash: "",
    email: "a@b.c",
  } as unknown as Config;
  const bad = (network: unknown) => () =>
    validate({ ...base, network } as Config);

  it("accepts the production value", () => {
    expect(
      bad({ name: "sandbox-net", subnet: "172.30.0.0/24", egressPort: 3128 }),
    ).not.toThrow();
  });

  it.each([
    [
      { name: "Bad Name", subnet: "172.30.0.0/24", egressPort: 3128 },
      /network.name/,
    ],
    [{ name: "n", subnet: "172.30.0.0/8", egressPort: 3128 }, /network.subnet/],
    [
      { name: "n", subnet: "172.30.0.0/29", egressPort: 3128 },
      /network.subnet/,
    ],
    [{ name: "n", subnet: "300.1.1.0/24", egressPort: 3128 }, /network.subnet/],
    [{ name: "n", subnet: "fd00::/64", egressPort: 3128 }, /network.subnet/],
    [
      { name: "n", subnet: "172.30.0.0/24", egressPort: 80 },
      /network.egressPort/,
    ],
    [
      { name: "n", subnet: "172.30.0.0/24", egressPort: 70000 },
      /network.egressPort/,
    ],
  ])("rejects %j", (network, message) => {
    expect(bad(network)).toThrowError(message);
  });
});

it("makes the network, creates sandboxes on it, and tells agents to use the egress proxy", async () => {
  const { host, driver, network } = await networkHost();
  expect(driver.madeNetworks.get("sandbox-net")).toBe("172.30.0.0/24");
  await host.host.sandboxes.wake(host.member, "thr_n");
  const fake = fakeOf(host, driver, "thr_n", host.member);
  expect(fake.opts.network).toBe("sandbox-net");
  expect(fake.networks).toEqual(["sandbox-net"]);
  // The image's own state directory, not the default.
  const environment = fake.files.get("/var/lib/cloudroom/history/environment");
  expect(environment?.owner).toBe("cloudroom-agent:cloudroom-agent");
  expect(environment?.mode).toBe(0o600);
  const proxy = `http://127.0.0.1:${network.egressPort}`;
  expect(environment?.content.toString()).toBe(
    [
      `HTTP_PROXY=${proxy}`,
      `HTTPS_PROXY=${proxy}`,
      `http_proxy=${proxy}`,
      `https_proxy=${proxy}`,
      "NO_PROXY=localhost,127.0.0.1,::1",
      "no_proxy=localhost,127.0.0.1,::1",
      "NODE_USE_ENV_PROXY=1",
      "",
    ].join("\n"),
  );
  expect(
    host.host.sandboxes.record(host.member.id, "thr_n")?.legacy,
  ).toBeUndefined();
});

it("leaves sandboxes alone when no network is set", async () => {
  const driver = new FakeDriver();
  const host = await startHost({ mode: "sandboxes" }, { driver });
  cleanup.push(
    () => host.stop(),
    () => driver.close(),
  );
  await host.host.sandboxes.wake(host.member, "thr_plain");
  const fake = fakeOf(host, driver, "thr_plain", host.member);
  expect(fake.opts.network).toBeUndefined();
  expect(driver.madeNetworks.size).toBe(0);
  expect(
    [...fake.files.keys()].some((path) => path.endsWith("/environment")),
  ).toBe(false);
});

describe("a sandbox made before the network", () => {
  /** Wakes a thread with no network, sleeps it, and restarts the host with one. */
  async function older() {
    const driver = new FakeDriver();
    const first = await startHost({ mode: "sandboxes" }, { driver });
    await first.host.sandboxes.wake(first.owner, "thr_old");
    const record = first.host.sandboxes.record(first.owner.id, "thr_old")!;
    await first.host.sandboxes.serial(`${first.owner.id}/thr_old`, () =>
      first.host.lifecycle.sleep(record, true),
    );
    await first.stop({ keepData: true });
    const network = {
      name: "sandbox-net",
      subnet: "172.30.0.0/24",
      egressPort: await freePort(),
    };
    await updateConfigFile(first.dataDir, { network });
    const second = await startHost({}, { driver, dataDir: first.dataDir });
    cleanup.push(
      () => second.stop(),
      () => driver.close(),
    );
    return { host: second, driver };
  }

  it("moves onto the network at its next wake", async () => {
    const { host, driver } = await older();
    expect(fakeOf(host, driver, "thr_old").networks).toEqual(["bridge"]);
    await host.host.sandboxes.wake(host.owner, "thr_old");
    expect(fakeOf(host, driver, "thr_old").networks).toEqual(["sandbox-net"]);
    const record = host.host.sandboxes.record(host.owner.id, "thr_old")!;
    expect(record.legacy).toBeUndefined();
    expect(
      fakeOf(host, driver, "thr_old").files.has(
        "/var/lib/cloudroom/history/environment",
      ),
    ).toBe(true);
  });

  it("is marked legacy, and left without a proxy, when it cannot move", async () => {
    const { host, driver } = await older();
    driver.canJoin = false;
    await host.host.sandboxes.wake(host.owner, "thr_old");
    const record = host.host.sandboxes.record(host.owner.id, "thr_old")!;
    expect(record.state).toBe("awake");
    expect(record.legacy).toBe(true);
    expect(fakeOf(host, driver, "thr_old").networks).toEqual(["bridge"]);
    expect(
      fakeOf(host, driver, "thr_old").files.has(
        "/var/lib/cloudroom/history/environment",
      ),
    ).toBe(false);
    expect(host.host.sandboxes.legacyRecords()).toHaveLength(1);
  });
});

describe("the main listener and sandboxes", () => {
  it("knows which addresses are in the sandbox subnet", () => {
    const list = fromSubnet("172.30.0.0/24");
    expect(inSubnet(list, "172.30.0.7")).toBe(true);
    expect(inSubnet(list, "::ffff:172.30.0.7")).toBe(true);
    expect(inSubnet(list, "172.30.1.7")).toBe(false);
    expect(inSubnet(list, "192.168.1.5")).toBe(false);
    expect(inSubnet(list, "::1")).toBe(false);
    expect(inSubnet(list, undefined)).toBe(false);
  });

  it("drops connections from the sandbox subnet and answers everyone else", async () => {
    // The test client connects from 127.0.0.1, so a subnet that holds it stands in for a sandbox.
    const inside = await startHost(
      {
        mode: "sandboxes",
        network: {
          name: "sandbox-net",
          subnet: "127.0.0.0/24",
          egressPort: await freePort(),
        },
      },
      { driver: new FakeDriver() },
    );
    cleanup.push(() => inside.stop());
    await expect(fetch(`${inside.url}/health`)).rejects.toThrow();

    const { host } = await networkHost();
    expect((await fetch(`${host.url}/health`)).status).toBe(200);
  });
});
