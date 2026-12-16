// DockerDriver.joinOnly against a stubbed Docker API: the order of connect and disconnect, with no Docker needed.
import { expect, it } from "vitest";
import { DockerDriver } from "../src/driver/docker.js";

type Call = { method: string; path: string };

/** A driver whose API calls go to `answer`, and a record of them. */
function stubbed(answer: (call: Call) => { status: number; body?: unknown }) {
  const driver = new DockerDriver();
  const calls: Call[] = [];
  (driver as unknown as { api: unknown }).api = async (
    method: string,
    path: string,
  ) => {
    calls.push({ method, path });
    const reply = answer({ method, path });
    return {
      status: reply.status,
      body: Buffer.from(JSON.stringify(reply.body ?? {})),
    };
  };
  return { driver, calls };
}

const onBridge = {
  status: 200,
  body: { NetworkSettings: { Networks: { bridge: {} } } },
};

it("connects to the new network before it disconnects the old one", async () => {
  const { driver, calls } = stubbed(({ path }) =>
    path.endsWith("/json") ? onBridge : { status: 200 },
  );
  expect(await driver.joinOnly("room-a", "sandbox-net")).toBe(true);
  expect(calls.map((call) => call.path)).toEqual([
    "/containers/room-a/json",
    "/networks/sandbox-net/connect",
    "/containers/room-a/json",
    "/networks/bridge/disconnect",
  ]);
});

it("leaves the sandbox where it was when the connect fails", async () => {
  const { driver, calls } = stubbed(({ path }) =>
    path.endsWith("/json")
      ? onBridge
      : path.endsWith("/connect")
        ? { status: 500, body: { message: "boom" } }
        : { status: 200 },
  );
  expect(await driver.joinOnly("room-a", "sandbox-net")).toBe(false);
  expect(calls.some((call) => call.path.endsWith("/disconnect"))).toBe(false);
});

it("undoes the connect when it cannot leave the old network", async () => {
  const { driver, calls } = stubbed(({ path }) =>
    path.endsWith("/json")
      ? {
          status: 200,
          body: {
            NetworkSettings: { Networks: { bridge: {}, "sandbox-net": {} } },
          },
        }
      : path === "/networks/bridge/disconnect"
        ? { status: 500, body: { message: "boom" } }
        : { status: 200 },
  );
  expect(await driver.joinOnly("room-a", "sandbox-net")).toBe(false);
  expect(calls.at(-1)).toEqual({
    method: "POST",
    path: "/networks/sandbox-net/disconnect",
  });
});
