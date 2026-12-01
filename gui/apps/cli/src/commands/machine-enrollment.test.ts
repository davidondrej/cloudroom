import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { enrollMachine } from "./machine-enrollment.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
const bundle = () => ({
  hostId: "host_test",
  serverUrl: "https://server.example",
  credential: "private-bootstrap",
  expiresAt: Date.now() + 60_000,
});
async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "room-machine-enrollment-test-"));
  directories.push(dir);
  await mkdir(join(dir, "npm", "bin"), { recursive: true });
  await writeFile(join(dir, "npm", "bin", "room-runtime"), "");
  const fetchFn = vi.fn<typeof fetch>(async () =>
    Response.json(
      { hostId: "host_test", hostKey: "private-durable" },
      { status: 201 },
    ),
  );
  const env: NodeJS.ProcessEnv = { ROOM_DATA_DIR: dir, PATH: "/nonexistent" };
  const bootstrapFile = join(dir, "bootstrap.json");
  const h = {
    dir,
    fetchFn,
    env,
    bootstrapFile,
    bundle: JSON.stringify(bundle()),
    run: async () => {
      await writeFile(bootstrapFile, h.bundle);
      return enrollMachine(
        { bootstrapFile },
        { env, fetchFn, homeDir: dir, platform: "linux" },
      );
    },
  };
  return h;
}

describe("machine enroll", () => {
  it("retries a lost exchange with replacement bootstrap while preserving the reserved identity", async () => {
    const h = await harness();
    h.fetchFn.mockRejectedValueOnce(new Error("Response lost"));
    await expect(h.run()).rejects.toThrow("Could not exchange");
    await expect(readFile(join(h.dir, "auth.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    h.bundle = JSON.stringify({
      ...bundle(),
      credential: "replacement-bootstrap",
    });
    await expect(h.run()).resolves.toEqual({ hostId: "host_test" });
    expect(h.fetchFn).toHaveBeenCalledTimes(2);
    expect(h.fetchFn.mock.calls[1]?.[1]?.headers).toMatchObject({
      authorization: "Bearer replacement-bootstrap",
    });
    expect((await stat(join(h.dir, "auth.json"))).mode & 0o777).toBe(0o600);
  });

  it("exchanges through authorization, persists private credentials, and no-ops on same identity with expired material", async () => {
    const h = await harness();
    expect(await h.run()).toEqual({ hostId: "host_test" });
    expect(h.fetchFn.mock.calls[0]?.[1]?.headers).toMatchObject({
      authorization: "Bearer private-bootstrap",
    });
    expect((await stat(join(h.dir, "auth.json"))).mode & 0o777).toBe(0o600);
    const port = Number(
      (await readFile(join(h.dir, "host-daemon-port"), "utf8")).trim(),
    );
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThanOrEqual(65535);
    h.bundle = JSON.stringify({ ...bundle(), expiresAt: 1 });
    expect(await h.run()).toEqual({ hostId: "host_test" });
    expect(h.fetchFn).toHaveBeenCalledOnce();
  });

  it("on macOS, keeps machine keys in ~/.cloudroom-machines (or legacy ~/.bb-machines), which Read-only Mac access hides", async () => {
    const h = await harness();
    await writeFile(h.bootstrapFile, h.bundle);
    const run = (dataDir: string) =>
      enrollMachine(
        { bootstrapFile: h.bootstrapFile },
        {
          env: { ...h.env, ROOM_DATA_DIR: dataDir },
          fetchFn: h.fetchFn,
          homeDir: h.dir,
          platform: "darwin",
        },
      );
    await expect(run(join(h.dir, "elsewhere"))).rejects.toThrow(
      "inside ~/.cloudroom-machines",
    );
    expect(h.fetchFn).not.toHaveBeenCalled();
    const machine = join(h.dir, ".cloudroom-machines", "server.example");
    await mkdir(join(machine, "npm", "bin"), { recursive: true });
    await writeFile(join(machine, "npm", "bin", "room-runtime"), "");
    await expect(run(machine)).resolves.toEqual({ hostId: "host_test" });
  });

  it("refuses a different host or server before exchanging credentials", async () => {
    const h = await harness();
    await writeFile(
      join(h.dir, "auth.json"),
      JSON.stringify({ hostId: "host_other", hostKey: "existing" }),
    );
    const generic = /^Refusing to overwrite a different machine identity$/u;
    await expect(h.run()).rejects.toThrow(generic);
    // Same server, e.g. an earlier manual install: name it and the way out.
    await writeFile(
      join(h.dir, "config.json"),
      JSON.stringify({ serverUrl: "https://server.example" }),
    );
    await expect(h.run()).rejects.toThrow(
      "already machine host_other on https://server.example. Remove host_other in Settings → Machines, then run this here and try again: curl -q -fsSg 'https://server.example/install.sh' | sh -s -- --uninstall --host-id 'host_other'",
    );
    expect(h.fetchFn).not.toHaveBeenCalled();
    expect(await readFile(join(h.dir, "auth.json"), "utf8")).toContain(
      "existing",
    );
    // A different server, or a partial enrollment without auth, stays generic.
    await writeFile(
      join(h.dir, "config.json"),
      JSON.stringify({ serverUrl: "https://other.example" }),
    );
    await expect(h.run()).rejects.toThrow(generic);
    // A blank key is no valid auth: no hint.
    await writeFile(
      join(h.dir, "auth.json"),
      JSON.stringify({ hostId: "host_other", hostKey: "  " }),
    );
    await expect(h.run()).rejects.toThrow("Invalid persisted machine identity");
    await rm(join(h.dir, "auth.json"));
    await writeFile(
      join(h.dir, "config.json"),
      JSON.stringify({ serverUrl: "https://server.example" }),
    );
    await writeFile(join(h.dir, "host-id"), "host_other\n");
    await expect(h.run()).rejects.toThrow(generic);
    expect(h.fetchFn).not.toHaveBeenCalled();
  });

  it("rejects invalid and expired bundles without exposing their input", async () => {
    const h = await harness();
    h.bundle = '{"credential":"do-not-echo"';
    await expect(h.run()).rejects.toThrow(
      /^Invalid machine enrollment bootstrap$/,
    );
    h.bundle = JSON.stringify({ ...bundle(), version: 2 });
    await expect(h.run()).rejects.toThrow(
      /^Invalid machine enrollment bootstrap$/,
    );
    h.bundle = JSON.stringify({ ...bundle(), expiresAt: 1 });
    await expect(h.run()).rejects.toThrow("expired");
    expect(h.fetchFn).not.toHaveBeenCalled();
  });

  it("suppresses secret-bearing remote errors and permits a retry", async () => {
    const h = await harness();
    h.fetchFn.mockRejectedValueOnce(new Error("private-bootstrap"));
    await expect(h.run()).rejects.toThrow(
      /^Could not exchange machine enrollment credential: network error$/,
    );
    h.bundle = JSON.stringify(bundle());
    await expect(h.run()).resolves.toEqual({ hostId: "host_test" });
  });

  const secret = { code: "private-bootstrap", message: "private-bootstrap" };
  it.each([
    [Response.json(secret, { status: 401 }), "HTTP 401"],
    [Response.json({ code: "private_proxy_token" }, { status: 403 }), "HTTP 403"],
    [Response.json({ code: "connect_machine_id_mismatch", message: "private-bootstrap" }, { status: 403 }), "HTTP 403 (connect_machine_id_mismatch)"],
    [new Response("private-bootstrap", { status: 502 }), "HTTP 502"],
    [Object.assign(new TypeError("private-bootstrap"), { cause: { code: "ECONNREFUSED" } }), "network error (ECONNREFUSED)"],
    [Object.assign(new TypeError("fetch failed"), { cause: { code: "PRIVATE_PROXY_TOKEN" } }), "network error"],
    [Response.json(secret, { status: 201 }), "unexpected server response"],
  ])("names the safe failure kind without echoing the response %#", async (result, reason) => {
    const h = await harness();
    if (result instanceof Response) h.fetchFn.mockResolvedValueOnce(result);
    else h.fetchFn.mockRejectedValueOnce(result);
    const error = await h.run().catch((caught: Error) => caught);
    expect(String(error)).toBe(`Error: Could not exchange machine enrollment credential: ${reason}`);
  });

  it("refuses a remote http:// server unless opted in, then keeps the opt-in for the service", async () => {
    const h = await harness();
    h.bundle = JSON.stringify({ ...bundle(), serverUrl: "http://192.0.2.10:38886" });
    await expect(h.run()).rejects.toThrow("over plain HTTP");
    expect(h.fetchFn).not.toHaveBeenCalled();
    h.env.ROOM_ALLOW_INSECURE_SERVER_URL = "1";
    await expect(h.run()).resolves.toEqual({ hostId: "host_test" });
    expect(JSON.parse(await readFile(join(h.dir, "env.json"), "utf8"))).toEqual({
      env: { ROOM_ALLOW_INSECURE_SERVER_URL: "1" },
    });
  });

  it("persists provider headers and sends them directly on enrollment without redemption", async () => {
    const h = await harness();
    const headers = { "x-access-token": "private-provider-header" };
    h.bundle = JSON.stringify({ ...bundle(), headers });
    await h.run();
    expect(h.fetchFn).toHaveBeenCalledOnce();
    expect(String(h.fetchFn.mock.calls[0]?.[0])).toBe(
      "https://server.example/internal/hosts/enroll",
    );
    expect(h.fetchFn.mock.calls[0]?.[1]?.headers).toMatchObject(headers);
    expect(
      JSON.parse(await readFile(join(h.dir, "config.json"), "utf8")),
    ).toMatchObject({ serverHeaders: headers });
  });
});

it("accepts delivered direct and Connect bundles from a file", async () => {
  for (const kind of ["direct", "connect"] as const) {
    {
      const h = await harness();
      const headers =
        kind === "connect"
          ? { "x-room-connect-machine": "private-connect" }
          : undefined;
      const value = {
        ...bundle(),
        serverUrl: "https://test.cloudroom.run",
        headers,
      };
      const path = join(h.dir, "bootstrap.json");
      await writeFile(path, JSON.stringify(value));
      h.fetchFn.mockImplementation(async () =>
        Response.json(
          { hostId: "host_test", hostKey: "private-durable" },
          { status: 201 },
        ),
      );
      await expect(
        enrollMachine(
          { bootstrapFile: path },
          { env: h.env, homeDir: h.dir, fetchFn: h.fetchFn, platform: "linux" },
        ),
      ).resolves.toEqual({ hostId: "host_test" });
      const enroll = h.fetchFn.mock.calls.find(([url]) =>
        String(url).includes("/internal/hosts/enroll"),
      );
      expect(
        new Headers(enroll?.[1]?.headers).get("x-room-connect-machine"),
      ).toBe(kind === "connect" ? "private-connect" : null);
      expect(h.fetchFn).toHaveBeenCalledOnce();
    }
  }
});
