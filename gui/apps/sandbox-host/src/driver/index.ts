// What sandbox-host needs from a sandbox runtime. One container (or microVM) per Cloud thread, named `room-<id>`.

export type Status = "running" | "stopped" | "missing";
export type ExecResult = {
  exitCode: number | null;
  /** stdout and stderr together; null when detached or timed out. */
  output: string | null;
  timedOut: boolean;
};
export type CreateOpts = {
  image: string;
  memoryBytes: number;
  /** Docker runtime name, such as "kata"; unset means Docker's default (runc). */
  runtime?: string;
  env?: string[];
  /** Ports not to publish on, besides those other sandboxes use. */
  avoidPorts?: number[];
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
  /** Starts the sandbox if needed and returns the host loopback port of Core's 9840. */
  start(name: string): Promise<number>;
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
