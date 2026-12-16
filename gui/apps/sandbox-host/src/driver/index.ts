// What sandbox-host needs from a sandbox runtime. One container (or microVM) per Cloud thread, named `room-<id>`.

export type Status = "running" | "stopped" | "missing";
export type ExecResult = {
  exitCode: number | null;
  /** stdout and stderr together; null when detached or timed out. */
  output: string | null;
  timedOut: boolean;
};
/** Where a sandbox's Core answers: the host's loopback and a published port, or the sandbox's own network address. */
export type Endpoint = { address: string; port: number };
export type CreateOpts = {
  image: string;
  memoryBytes: number;
  /** Docker runtime name, such as "kata"; unset means Docker's default (runc). */
  runtime?: string;
  env?: string[];
  /** Ports not to publish on, besides those other sandboxes use. */
  avoidPorts?: number[];
  /** An isolated network to join instead of Docker's default bridge: no published port, Core is reached by its address. */
  network?: string;
  /** Host folders to mount, each `host:container:ro`. Anything not read-only is refused. */
  binds?: string[];
};
export type SandboxFile = {
  path: string;
  content: Buffer;
  mode: number;
  /** `user:group`; root:root when unset. */
  owner?: string;
};

export interface Driver {
  readonly name: "runc" | "kata";
  pull(image: string): Promise<void>;
  create(name: string, opts: CreateOpts): Promise<{ created: boolean }>;
  /** Starts the sandbox if needed and returns where Core answers. */
  start(name: string): Promise<Endpoint>;
  /** Creates the internal network if missing and returns its gateway; refuses an existing one that is not internal with ICC off. */
  ensureNetwork(name: string, subnet: string): Promise<{ gateway: string }>;
  /** Moves a stopped sandbox onto `network`, off every other. False when the runtime cannot. */
  joinOnly(name: string, network: string): Promise<boolean>;
  /** The networks a sandbox is connected to. */
  networksOf(name: string): Promise<string[]>;
  stop(name: string): Promise<void>;
  remove(name: string): Promise<void>;
  status(name: string): Promise<Status>;
  exec(
    name: string,
    command: string,
    opts?: { root?: boolean; detached?: boolean; timeoutMs?: number },
  ): Promise<ExecResult>;
  writeFiles(name: string, files: SandboxFile[]): Promise<void>;
  /** Null when the file does not exist. */
  readFile(name: string, path: string): Promise<Buffer | null>;
  list(prefix: string): Promise<{ name: string; status: Status }[]>;
}
