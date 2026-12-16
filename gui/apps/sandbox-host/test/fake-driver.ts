// An in-memory Driver for tests without Docker. Each started sandbox gets a tiny HTTP server standing in for Core:
// it answers /v1/ready once sandbox-start.sh has "run", with the token from the written core.env.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  CreateOpts,
  Driver,
  Endpoint,
  ExecResult,
  SandboxFile,
  Status,
} from "../src/driver/index.js";

type Fake = {
  files: Map<string, { content: Buffer; mode: number; owner: string }>;
  running: boolean;
  coreUp: boolean;
  server?: Server;
  port: number;
  commands: string[];
  /** Docker networks it is on: "bridge" unless created on, or moved onto, an isolated one. */
  networks: string[];
  opts: CreateOpts;
  /** Authorized POSTs Core received: path and parsed body. */
  posts: { path: string; body: unknown }[];
};

const IMAGE_ENV =
  "CLOUDROOM_LISTEN=0.0.0.0:9840\nCLOUDROOM_ALLOW_NON_LOOPBACK_HTTP=1\nCLOUDROOM_ACCOUNT_HOME=/home/cloudroom-agent\nCLOUDROOM_STATE_DIR=/var/lib/cloudroom/history\n";

export class FakeDriver implements Driver {
  readonly name = "runc" as const;
  readonly sandboxes = new Map<string, Fake>();
  /** When false, sandbox-start.sh never brings Core up. */
  coreStarts = true;
  private readonly postWaiters: {
    name: string;
    count: number;
    resolve: () => void;
  }[] = [];

  /** Resolves once the sandbox's Core has received `count` POSTs since `posts` was last emptied. */
  posted(name: string, count: number): Promise<void> {
    const promise = new Promise<void>((resolve) => {
      this.postWaiters.push({ name, count, resolve });
    });
    this.notifyPosts(name);
    return promise;
  }

  private notifyPosts(name: string): void {
    const length = this.sandboxes.get(name)?.posts.length ?? 0;
    for (const waiter of [...this.postWaiters]) {
      if (waiter.name === name && length >= waiter.count) {
        this.postWaiters.splice(this.postWaiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  }

  /** Isolated networks made by ensureNetwork. */
  readonly madeNetworks = new Map<string, string>();
  /** What joinOnly answers: false makes a stopped sandbox stay where it is. */
  canJoin = true;

  async ensureNetwork(
    name: string,
    subnet: string,
  ): Promise<{ gateway: string }> {
    this.madeNetworks.set(name, subnet);
    // The host's own loopback, so a proxy that listens on the gateway can bind in a test.
    return { gateway: "127.0.0.1" };
  }

  async joinOnly(name: string, network: string): Promise<boolean> {
    if (!this.canJoin) return false;
    this.get(name).networks = [network];
    return true;
  }

  async networksOf(name: string): Promise<string[]> {
    return this.get(name).networks;
  }

  /** What Core answers to POST /v1/drain. */
  drainAnswer: Record<string, unknown> = { drained: true };
  pulled: string[] = [];
  /** How long pull takes: a download, or the check of an image already here. */
  pullDelayMs = 0;

  async pull(image: string): Promise<void> {
    this.pulled.push(image);
    if (this.pullDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, this.pullDelayMs));
    }
  }

  async create(name: string, opts: CreateOpts): Promise<{ created: boolean }> {
    if (this.sandboxes.has(name)) return { created: false };
    this.sandboxes.set(name, {
      files: new Map([
        [
          "/etc/cloudroom/image.env",
          {
            content: Buffer.from(IMAGE_ENV),
            mode: 0o640,
            owner: "root:cloudroom-agent",
          },
        ],
      ]),
      running: false,
      coreUp: false,
      port: 0,
      commands: [],
      networks: [opts.network ?? "bridge"],
      opts,
      posts: [],
    });
    return { created: true };
  }

  private get(name: string): Fake {
    const fake = this.sandboxes.get(name);
    if (!fake) throw new Error(`No such sandbox ${name}`);
    return fake;
  }

  async start(name: string): Promise<Endpoint> {
    const fake = this.get(name);
    if (!fake.server) {
      fake.server = createServer((request, response) => {
        const token = /^CLOUDROOM_TOKEN=(.+)$/m.exec(
          fake.files.get("/etc/cloudroom/core.env")?.content.toString() ?? "",
        )?.[1];
        const authorized =
          token && request.headers.authorization === `Bearer ${token}`;
        let body = "";
        request.on("data", (chunk: Buffer) => (body += chunk.toString()));
        request.on("end", () => {
          const up = fake.running && fake.coreUp;
          if (up && authorized && request.method === "POST") {
            fake.posts.push({
              path: request.url ?? "",
              body: body ? JSON.parse(body) : null,
            });
            this.notifyPosts(name);
          }
          response.writeHead(up ? (authorized ? 200 : 401) : 503);
          response.end(
            JSON.stringify(
              request.url?.startsWith("/v1/drain")
                ? this.drainAnswer
                : { ready: true },
            ),
          );
        });
      });
      await new Promise<void>((resolve) =>
        fake.server!.listen(0, "127.0.0.1", () => resolve()),
      );
      fake.port = (fake.server.address() as AddressInfo).port;
    }
    fake.running = true;
    return { address: "127.0.0.1", port: fake.port };
  }

  async stop(name: string): Promise<void> {
    const fake = this.get(name);
    fake.running = false;
    fake.coreUp = false;
  }

  async remove(name: string): Promise<void> {
    const fake = this.sandboxes.get(name);
    if (!fake) return;
    fake.server?.closeAllConnections();
    await new Promise<void>((resolve) =>
      fake.server ? fake.server.close(() => resolve()) : resolve(),
    );
    this.sandboxes.delete(name);
  }

  async status(name: string): Promise<Status> {
    const fake = this.sandboxes.get(name);
    return !fake ? "missing" : fake.running ? "running" : "stopped";
  }

  async exec(
    name: string,
    command: string,
    _opts: { root?: boolean; detached?: boolean; timeoutMs?: number } = {},
  ): Promise<ExecResult> {
    const fake = this.get(name);
    fake.commands.push(command);
    if (command.includes("sandbox-start.sh")) {
      fake.coreUp =
        this.coreStarts && fake.files.has("/etc/cloudroom/core.env");
      return { exitCode: null, output: null, timedOut: false };
    }
    if (command.startsWith("id -u")) {
      return { exitCode: 0, output: "1000\n1000\n", timedOut: false };
    }
    return { exitCode: 0, output: "", timedOut: false };
  }

  async writeFiles(name: string, files: SandboxFile[]): Promise<void> {
    const fake = this.get(name);
    for (const file of files) {
      fake.files.set(file.path, {
        content: file.content,
        mode: file.mode,
        owner: file.owner ?? "root:root",
      });
    }
  }

  async readFile(name: string, path: string): Promise<Buffer | null> {
    return this.get(name).files.get(path)?.content ?? null;
  }

  async list(prefix: string): Promise<{ name: string; status: Status }[]> {
    return [...this.sandboxes]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, fake]) => ({
        name,
        status: fake.running ? "running" : "stopped",
      }));
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.sandboxes.keys()].map((name) => this.remove(name)),
    );
  }
}
