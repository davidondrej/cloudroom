// The egress allowlist and proxy, with no Docker: a resolver and a TCP echo server stand in for the internet.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connect,
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BlockLog } from "../src/egress/blocked.js";
import {
  BASELINE,
  matches,
  parseDomains,
  Policy,
} from "../src/egress/policy.js";
import { EgressProxy, isPublic, isTailnet } from "../src/egress/proxy.js";
import type { User } from "../src/users.js";

const user = (
  id: string,
  extraDomains: string[] = [],
  tailnetDomains: string[] = [],
): User => ({
  id,
  email: `${id}@example.invalid`,
  role: "user",
  passwordHash: "",
  sandboxToken: "t".repeat(64),
  awakeCap: null,
  extraDomains,
  tailnetDomains,
  disabled: false,
  createdAt: 0,
});

describe("matches", () => {
  it("covers subdomains but not the bare name, and exact names exactly", () => {
    expect(matches("*.github.com", "api.github.com")).toBe(true);
    expect(matches("*.github.com", "a.b.github.com")).toBe(true);
    expect(matches("*.github.com", "github.com")).toBe(false);
    expect(matches("*.github.com", "evilgithub.com")).toBe(false);
    expect(matches("github.com", "github.com")).toBe(true);
    expect(matches("github.com", "api.github.com")).toBe(false);
  });
});

describe("isPublic", () => {
  it.each([
    "10.10.10.10",
    "100.100.1.1",
    "169.254.169.254",
    "127.0.0.1",
    "172.20.0.5",
    "192.168.1.5",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "fe80::1",
    "fd00::1",
    "::ffff:192.168.1.5",
    "::ffff:c0a8:0105",
    "::ffff:169.254.169.254",
  ])("refuses %s", (ip) => expect(isPublic(ip)).toBe(false));

  it.each(["1.1.1.1", "8.8.8.8", "2606:4700::1111", "::ffff:1.1.1.1"])(
    "allows %s",
    (ip) => expect(isPublic(ip)).toBe(true),
  );

  it("knows the tailnet range", () => {
    expect(isTailnet("100.100.1.1")).toBe(true);
    expect(isTailnet("::ffff:100.64.0.1")).toBe(true);
    expect(isTailnet("100.128.0.1")).toBe(false);
    expect(isTailnet("10.0.0.1")).toBe(false);
  });
});

describe("parseDomains", () => {
  it("reads lines and commas, lowercases and deduplicates", () => {
    expect(parseDomains("Example.com, *.foo.dev\nexample.com\n\n")).toEqual([
      "example.com",
      "*.foo.dev",
    ]);
  });

  it.each([
    "http://x.com",
    "*.com",
    "1.2.3.4",
    "localhost",
    "a_b.com",
    "x.com/path",
  ])("rejects %s", (bad) =>
    expect(() => parseDomains(bad)).toThrowError(
      expect.objectContaining({ status: 400 }),
    ),
  );
});

describe("Policy", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const each of cleanup.splice(0)) await each();
  });
  async function policy() {
    const dir = await mkdtemp(join(tmpdir(), "sbx-policy-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const made = new Policy(dir);
    await made.load();
    return { made, dir };
  }

  it("allows the baseline plus the user's own sites", async () => {
    const { made } = await policy();
    const member = user("m", ["example.com", "*.corp.dev"]);
    expect(made.allowed(member, "api.github.com")).toBe(true);
    expect(made.allowed(member, "example.com")).toBe(true);
    expect(made.allowed(member, "a.corp.dev")).toBe(true);
    expect(made.allowed(user("other"), "example.com")).toBe(false);
  });

  it("keeps a saved baseline across a reload, and refuses bad names", async () => {
    const { made, dir } = await policy();
    expect(made.baseline()).toEqual(BASELINE);
    await made.setBaseline(["only.example.com"]);
    const again = new Policy(dir);
    await again.load();
    expect(again.baseline()).toEqual(["only.example.com"]);
    await expect(made.setBaseline(["not a name"])).rejects.toMatchObject({
      status: 400,
    });
  });

  it("opens the tailnet only for sites staff listed, never through the baseline or the user's own list", async () => {
    const { made } = await policy();
    const member = user("m", [], ["nas.tail1234.ts.net"]);
    expect(made.allowedTailnet(member, "nas.tail1234.ts.net")).toBe(true);
    expect(made.allowedTailnet(member, "github.com")).toBe(false);
    expect(made.allowedTailnet(user("other"), "nas.tail1234.ts.net")).toBe(
      false,
    );
    // A site the user added themselves is allowed, but cannot resolve into the tailnet.
    const own = user("o", ["evil.example.com"]);
    expect(made.allowed(own, "evil.example.com")).toBe(true);
    expect(made.allowedTailnet(own, "evil.example.com")).toBe(false);
  });
});

describe("EgressProxy", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const each of cleanup.splice(0).reverse()) await each();
  });

  async function echo(): Promise<Server> {
    const open = new Set<Socket>();
    const server = createServer((socket) => {
      open.add(socket);
      socket.on("close", () => open.delete(socket));
      socket.pipe(socket);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          for (const socket of open) socket.destroy();
        }),
    );
    return server;
  }

  async function setup(options: {
    member: User;
    resolve?: (host: string) => Promise<string[]>;
    open?: boolean;
    known?: boolean;
  }) {
    const dir = await mkdtemp(join(tmpdir(), "sbx-egress-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const policy = new Policy(dir);
    await policy.load();
    const blocked = new BlockLog();
    const server = await echo();
    const echoPort = (server.address() as AddressInfo).port;
    const proxy = new EgressProxy(
      () => (options.known === false ? null : options.member),
      policy,
      blocked,
      {
        resolve: options.resolve ?? (async () => ["1.1.1.1"]),
        // Tests dial the echo server instead of a real address on 443.
        connect: () => connect({ host: "127.0.0.1", port: echoPort }),
        ...(options.open ? { publicCheck: () => true } : {}),
      },
    );
    await proxy.listen("127.0.0.1", 0);
    cleanup.push(() => proxy.close());
    return { proxy, blocked, policy };
  }

  /** CONNECTs through the proxy and returns the status line, the headers' text, and the socket. */
  function tunnel(port: number, target: string) {
    return new Promise<{ status: number; head: string; socket: Socket }>(
      (resolve, reject) => {
        const socket = connect({ host: "127.0.0.1", port });
        cleanup.push(async () => void socket.destroy());
        let text = "";
        socket.on("data", function onData(chunk) {
          text += chunk.toString();
          if (!text.includes("\r\n\r\n")) return;
          socket.off("data", onData);
          resolve({
            status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1]),
            head: text,
            socket,
          });
        });
        socket.on("error", reject);
        socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      },
    );
  }

  const echoed = (socket: Socket, text: string) =>
    new Promise<string>((resolve) => {
      socket.once("data", (chunk) => resolve(chunk.toString()));
      socket.write(text);
    });

  it("tunnels an allowed host and echoes the bytes", async () => {
    const { proxy } = await setup({ member: user("m"), open: true });
    const { status, socket } = await tunnel(proxy.port, "api.github.com:443");
    expect(status).toBe(200);
    expect(await echoed(socket, "hello")).toBe("hello");
  });

  it("refuses an unlisted host and remembers it", async () => {
    const member = user("m");
    const { proxy, blocked } = await setup({ member, open: true });
    const { status, head } = await tunnel(proxy.port, "example.com:443");
    expect(status).toBe(403);
    expect(head).toContain("example.com is not on your allowlist");
    expect(blocked.recent("m")).toMatchObject([
      { host: "example.com", port: 443, reason: "not-listed" },
    ]);
    expect(blocked.summary("m")).toEqual([
      { host: "example.com", count: 1, reason: "not-listed" },
    ]);
  });

  it("refuses an allowed host that resolves to a private address", async () => {
    const { proxy, blocked } = await setup({
      member: user("m"),
      resolve: async () => ["10.0.0.5"],
    });
    const { status } = await tunnel(proxy.port, "api.github.com:443");
    expect(status).toBe(403);
    expect(blocked.recent("m")[0]).toMatchObject({
      host: "api.github.com",
      reason: "private",
    });
  });

  it("keeps only the public addresses of a mixed answer", async () => {
    const { proxy } = await setup({
      member: user("m"),
      resolve: async () => ["10.0.0.5", "1.1.1.1"],
    });
    expect((await tunnel(proxy.port, "api.github.com:443")).status).toBe(200);
  });

  it("refuses other ports and IP literals", async () => {
    const { proxy, blocked } = await setup({ member: user("m"), open: true });
    expect((await tunnel(proxy.port, "api.github.com:22")).status).toBe(403);
    expect((await tunnel(proxy.port, "1.1.1.1:443")).status).toBe(403);
    expect(blocked.recent("m").map((entry) => entry.reason)).toEqual([
      "port",
      "invalid",
    ]);
  });

  it("refuses a source it does not know", async () => {
    const { proxy } = await setup({
      member: user("m"),
      known: false,
      open: true,
    });
    expect((await tunnel(proxy.port, "api.github.com:443")).status).toBe(403);
  });

  it("refuses a disabled user", async () => {
    const member = user("m");
    member.disabled = true;
    const { proxy } = await setup({ member, open: true });
    expect((await tunnel(proxy.port, "api.github.com:443")).status).toBe(403);
  });

  it("allows an added site at once, with no restart", async () => {
    const member = user("m");
    const { proxy } = await setup({ member, open: true });
    expect((await tunnel(proxy.port, "example.com:443")).status).toBe(403);
    member.extraDomains = ["example.com"];
    expect((await tunnel(proxy.port, "example.com:443")).status).toBe(200);
  });

  describe("tailnet addresses", () => {
    const tailnet = async () => ["100.100.1.1"];

    it("are allowed for a site staff put on the user's tailnet list", async () => {
      const { proxy } = await setup({
        member: user("m", [], ["nas.tail1234.ts.net"]),
        resolve: tailnet,
      });
      expect((await tunnel(proxy.port, "nas.tail1234.ts.net:443")).status).toBe(
        200,
      );
    });

    it("are refused for a baseline site, so the baseline never opens them", async () => {
      const { proxy, blocked } = await setup({
        member: user("m"),
        resolve: tailnet,
      });
      expect((await tunnel(proxy.port, "github.com:443")).status).toBe(403);
      expect(blocked.recent("m")[0]?.reason).toBe("private");
    });

    it("are refused for a site the user added themselves", async () => {
      const { proxy, blocked } = await setup({
        member: user("m", ["evil.example.com"]),
        resolve: tailnet,
      });
      expect((await tunnel(proxy.port, "evil.example.com:443")).status).toBe(
        403,
      );
      expect(blocked.recent("m")[0]?.reason).toBe("private");
    });

    it("are refused for another user, who lacks that site", async () => {
      const { proxy } = await setup({
        member: user("other"),
        resolve: tailnet,
      });
      expect((await tunnel(proxy.port, "nas.tail1234.ts.net:443")).status).toBe(
        403,
      );
    });

    it("do not open the other private ranges for that site", async () => {
      const { proxy } = await setup({
        member: user("m", [], ["nas.tail1234.ts.net"]),
        resolve: async () => ["10.0.0.5"],
      });
      expect((await tunnel(proxy.port, "nas.tail1234.ts.net:443")).status).toBe(
        403,
      );
    });
  });

  it("refuses a plain http request to an unlisted host", async () => {
    const { proxy } = await setup({ member: user("m"), open: true });
    // A proxy request names the full address in its request line, which fetch cannot send.
    const raw = await new Promise<string>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port: proxy.port });
      let text = "";
      socket.on("data", (chunk) => (text += chunk.toString()));
      socket.on("close", () => resolve(text));
      socket.write(
        "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n",
      );
    });
    expect(raw).toContain("403");
    expect(raw).toContain("example.com is not on your allowlist");
  });
});
