import { CALLER_TOKEN_HEADER } from "@cloudroom/config/caller-proof";
import * as Db from "@cloudroom/db";
import type { JsonValue } from "@cloudroom/domain";
import type * as Sdk from "@cloudroom/plugin-sdk";
import * as HostPolicy from "@cloudroom/plugin-sdk/internal/host-policy";
import type {
  RoomSdk,
  ThreadForkArgs,
  ThreadPluginMetadataArgs,
  ThreadPluginMetadataUpdateArgs,
  ThreadSpawnArgs,
} from "@cloudroom/sdk";
import Database from "better-sqlite3";
import { CronExpressionParser } from "cron-parser";
import { and, inArray, isNull, sql } from "drizzle-orm";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ServerLogger } from "../../types.js";
import type { PluginInteractionResult } from "../interactions/pending-interactions.js";
import { errorMessage } from "../lib/error-log-fields.js";
import { createMachineBootstrapApi } from "../machines/bootstrap.js";
import type { MachineEnrollments } from "../machines/enrollments.js";
import { requestEnvironmentProviderRecheck } from "./plugin-environment-provider-registry.js";
import { appendPluginLogLine } from "./plugin-log.js";
import {
  createPluginRpcCallerSdk,
  type PluginRpcCallerCredential,
} from "./plugin-rpc-caller.js";
import {
  listServerAccessProviders,
  requestServerAccessRecheck,
} from "./plugin-server-access-registry.js";
import type { PluginHostArtifactSnapshot } from "./plugin-service-internal.js";
import {
  readPluginSettingsValues,
  writePluginSettingsUpdate,
} from "./plugin-settings.js";

export type {
  PluginAgentConfigurationContext,
  PluginAgentToolContext,
  PluginCliCommandInfo,
  PluginCliContext,
  PluginMentionTrigger,
  PluginThreadEventName,
  PluginThreadEventPayloads,
  RoomPluginApi,
} from "@cloudroom/plugin-sdk";

export class PluginContextStaleError extends Error {
  constructor(
    readonly pluginId: string,
    reason = "it was reloaded or disabled",
  ) {
    super(
      `plugin "${pluginId}" used a stale API handle — ${reason}; re-entry happens via a fresh factory call`,
    );
    this.name = "PluginContextStaleError";
  }
}

export function isNeedsConfigurationError(error: unknown): error is Error {
  return error instanceof Error && error.name === "NeedsConfigurationError";
}

export type PluginHookRecords = {
  [K in Sdk.PluginHookName]: Sdk.PluginHookHandler<K> | null;
};

type PluginThreadEventHandlers = {
  [E in Sdk.PluginThreadEventName]: Array<Sdk.PluginThreadEventHandler<E>>;
};

export interface PluginHttpRouteRecord {
  method: string;
  path: string;
  auth: Sdk.PluginHttpAuthMode;
  handler: Sdk.PluginHttpHandler;
}

export interface PluginWebSocketRouteRecord {
  path: string;
  auth: Sdk.PluginHttpAuthMode;
  handler: Sdk.ExperimentalPluginWebSocketHandler;
  active: boolean;
  sockets: Set<Sdk.ExperimentalPluginWebSocket>;
}

export interface PluginRpcHandler {
  publication: ReturnType<typeof HostPolicy.publishRpcMethod>;
  inputSchema: Sdk.StandardSchemaV1;
  outputSchema: Sdk.StandardSchemaV1;
  handler: (
    input: unknown,
    context: Sdk.ExperimentalPluginRpcHandlerContext,
  ) => unknown;
}

export interface PluginAgentToolRecord {
  name: string;
  description: string;
  presentation: Sdk.PluginAgentToolPresentation | null;
  instructions: string | null;
  inputSchema: unknown;
  parse(
    input: unknown,
  ): { ok: true; value: unknown } | { ok: false; error: string };
  execute(
    params: unknown,
    ctx: Sdk.PluginAgentToolContext,
  ): Sdk.PluginAgentToolResult | Promise<Sdk.PluginAgentToolResult>;
}

interface PluginMentionProviderRecord {
  id: string;
  label: string;
  triggers: readonly Sdk.PluginMentionTrigger[];
  search: (
    ctx: Sdk.PluginMentionSearchContext,
  ) => Sdk.PluginMentionItem[] | Promise<Sdk.PluginMentionItem[]>;
  resolve: Sdk.PluginMentionProviderRegistration["resolve"];
}

export interface PluginBackgroundServiceRecord {
  name: string;
  start: (signal: AbortSignal) => void | Promise<void>;
}

interface PluginScheduleRecord {
  name: string;
  cron: string;
  fn: () => void | Promise<void>;
}

interface PluginCliRegistrationRecord {
  name: string;
  summary: string;
  commands: Sdk.PluginCliCommandInfo[];
  rendersHelp: boolean;
  run: (
    argv: string[],
    ctx: Sdk.PluginCliContext,
  ) => Sdk.PluginCliResult | Promise<Sdk.PluginCliResult>;
}

type PluginSettingsListener = (
  next: Record<string, Sdk.PluginSettingValue | undefined>,
  prev: Record<string, Sdk.PluginSettingValue | undefined>,
) => void;

type PluginHostWorkerExitHandler = (event: {
  hostId: string;
}) => void | Promise<void>;

interface PluginHostSignalHandler {
  signal: string;
  payloadSchema: Sdk.StandardSchemaV1;
  handler: (event: {
    hostId: string;
    payload: unknown;
  }) => void | Promise<void>;
}

type PluginInstructionProvider = Parameters<
  Sdk.PluginAgents["contributeInstructions"]
>[0];
type PluginAgentConfigurationProvider = (
  context: Sdk.PluginAgentConfigurationContext,
) => Sdk.PluginAgentConfiguration;

export type PluginProviderEnvResolver = (
  context: Sdk.ExperimentalPluginProviderEnvContext,
) =>
  | readonly Sdk.ExperimentalPluginProviderEnvEntry[]
  | Promise<readonly Sdk.ExperimentalPluginProviderEnvEntry[]>;

export type PluginProviderEnvHealthResolver = (
  context: Sdk.ExperimentalPluginProviderEnvHealthContext,
) =>
  | Sdk.ExperimentalPluginProviderEnvHealth
  | null
  | Promise<Sdk.ExperimentalPluginProviderEnvHealth | null>;

interface ApiCollections {
  disposeHooks: Array<() => void | Promise<void>>;
  installHandlers: Array<() => void | Promise<void>>;
  settings: {
    descriptors: Sdk.PluginSettingDescriptors;
    listeners: PluginSettingsListener[];
  };
  databaseHandles: Database.Database[];
  threadEventHandlers: PluginThreadEventHandlers;
  hooks: PluginHookRecords;
  environmentCompositions: Map<
    string,
    HostPolicy.NormalizedPluginEnvironmentComposition
  >;
  environmentProviders: Map<
    string,
    HostPolicy.NormalizedPluginEnvironmentProvider
  >;
  machineProviders: Map<string, HostPolicy.NormalizedPluginMachineProvider>;
  serverAccessProviders: Map<string, Sdk.ServerAccessProviderDeclaration>;
  httpRoutes: PluginHttpRouteRecord[];
  websocketRoutes: PluginWebSocketRouteRecord[];
  rpcHandlers: Map<string, PluginRpcHandler>;
  hostWorkerExitHandlers: PluginHostWorkerExitHandler[];
  hostSignalHandlers: PluginHostSignalHandler[];
  backgroundServices: PluginBackgroundServiceRecord[];
  schedules: PluginScheduleRecord[];
  cli: { registration: PluginCliRegistrationRecord | null };
  agentTools: PluginAgentToolRecord[];
  mentionProviders: PluginMentionProviderRecord[];
  providerEnvResolvers: Map<string, PluginProviderEnvResolver>;
  providerEnvHealthResolvers: Map<string, PluginProviderEnvHealthResolver>;
}

interface ApiPendingState {
  toolProblems: string[];
  sharedPorts: Map<string, readonly number[]>;
  needsConfig: string | null;
  agentConfigProvider: PluginAgentConfigurationProvider | null;
  instructionProvider: PluginInstructionProvider | null;
}

export interface CreatePluginApiOptions {
  pluginId: string;
  logger: ServerLogger;
  db: Db.DbConnection;
  dataDir: string;
  getSdk: () => RoomSdk | undefined;
  getMachineEnrollments: () => MachineEnrollments;
  getAppUrl: () => string | null;
  getLoopbackBaseUrl: () => string | undefined;
  getCallerToken: () => string | undefined;
  claudeSetupToken?: () => Sdk.PluginClaudeSetupTokenRun;
  completeInference?: Sdk.PluginAiServices["complete"] | undefined;
  rpcCaller: PluginRpcCallerCredential;
  publishSignal: (channel: string, payload: unknown) => void;
  settingsChanged: () => void;
  reportNeedsConfiguration: (message: string) => void;
  isAgentToolNameTaken: (name: string) => string | undefined;
  isEnvironmentProviderIdTaken: (id: string) => string | undefined;
  isMachineProviderIdTaken: (id: string) => string | undefined;
  reportAgentToolProblem: (message: string) => void;
  requestQueueDrain: () => void;
  declaredIconNames: ReadonlySet<string>;
  captureTelemetry?: (
    name: string,
    properties: Record<string, Sdk.PluginTelemetryValue>,
  ) => void;
  requestInteraction: (args: {
    threadId: string;
    rendererId: string;
    title: string;
    payload: JsonValue;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<PluginInteractionResult>;
  ensureSharedPortTunnel: Sdk.PluginHosts["ensureSharedPortTunnel"];
  validateSharedPortDeclaration: (
    hostId: string,
    ports: readonly number[],
  ) => readonly number[];
  declareSharedPorts: Sdk.PluginHosts["declareSharedPorts"];
  replaceDeclaredSharedPorts: (
    declarations: readonly { hostId: string; ports: readonly number[] }[],
  ) => void;
  callPluginHost: (args: {
    contract: Sdk.PluginRpcContract;
    method: string;
    input: unknown;
    hostId: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }) => Promise<unknown>;
  registerProvider: (
    declaration: HostPolicy.NormalizedPluginProviderDeclaration,
  ) => { dispose(): void };
  registerAiService: (
    declaration: Sdk.PluginAiServiceDeclaration,
    binding: HostPolicy.AiServiceHostBinding<PluginHostArtifactSnapshot>,
  ) => { dispose(): void };
  isProviderIdTaken: (providerId: string) => boolean;
  isAiServiceIdTaken: (serviceId: string) => boolean;
  assertAiServiceRegistrable: (
    serviceId: string,
  ) => HostPolicy.AiServiceHostBinding<PluginHostArtifactSnapshot>;
  assertProviderRegistrable: (providerId: string) => void;
}

const HOST_CALL_TIMEOUT_CEILING_MS = 30 * 60_000;
const TELEMETRY_EVENT_RE = /^[a-z][a-z0-9_]{0,63}$/;
const DEFAULT_INFERENCE_TIMEOUT_MS = 30_000;
const MAX_INFERENCE_TIMEOUT_MS = 120_000;

interface ApiLifecycleControl {
  assertLive(reason?: string): void;
  isActivated(): boolean;
  emitLog(level: "debug" | "info" | "warn" | "error", message: string): void;
}

function createApiCollections(): ApiCollections {
  return {
    disposeHooks: [],
    installHandlers: [],
    settings: { descriptors: {}, listeners: [] },
    databaseHandles: [],
    threadEventHandlers: {
      "experimental_thread.events": [],
      "experimental_thread.parentChanged": [],
      "experimental_environment.removed": [],
      "experimental_host.deleted": [],
      "experimental_terminal.input": [],
      "experimental_provider.rateLimits": [],
      "thread.created": [],
      "thread.active": [],
      "thread.idle": [],
      "thread.failed": [],
      "thread.archived": [],
      "thread.deleted": [],
      "interaction.pending": [],
      "message.queued": [],
      "message.dispatched": [],
      "turn.failed": [],
      "message.cancelled": [],
      "thread.unarchived": [],
    },
    hooks: { "message.dispatch": null },
    environmentCompositions: new Map(),
    environmentProviders: new Map(),
    machineProviders: new Map(),
    serverAccessProviders: new Map(),
    httpRoutes: [],
    websocketRoutes: [],
    rpcHandlers: new Map(),
    hostWorkerExitHandlers: [],
    hostSignalHandlers: [],
    backgroundServices: [],
    schedules: [],
    agentTools: [],
    mentionProviders: [],
    cli: { registration: null },
    providerEnvResolvers: new Map(),
    providerEnvHealthResolvers: new Map(),
  };
}

function applyPluginOrigin<TArgs extends ThreadForkArgs | ThreadSpawnArgs>(
  args: TArgs,
  pluginId: string,
): TArgs {
  if (args.pluginMetadata !== undefined) {
    return { ...args, origin: "plugin", originPluginId: pluginId };
  }
  if (args.origin === undefined || args.origin === "plugin") {
    return {
      ...args,
      origin: "plugin",
      originPluginId: args.originPluginId ?? pluginId,
    };
  }
  return { ...args, origin: args.origin };
}

function queryThreadDescendants(
  db: Db.DbConnection,
  args: Parameters<
    Sdk.PluginRoomSdk["threads"]["experimental_listDescendants"]
  >[0],
) {
  if (args.threadIds.length < 1 || args.threadIds.length > 200) {
    throw new Error("threadIds must list 1 to 200 thread ids");
  }
  args.signal?.throwIfAborted();
  const existingIds = new Set(
    db
      .select({ id: Db.threads.id })
      .from(Db.threads)
      .where(
        and(
          inArray(Db.threads.id, [...args.threadIds]),
          isNull(Db.threads.deletedAt),
        ),
      )
      .all()
      .map((row) => row.id),
  );
  const roots = [...new Set(args.threadIds)].filter((id) =>
    existingIds.has(id),
  );
  if (roots.length === 0) return { threads: [] };
  const edges = db.all<{
    id: string;
    parentThreadId: string;
    archivedAt: number | null;
    visibility: string;
  }>(sql`
    WITH RECURSIVE tree(id, parent_thread_id, archived_at, visibility) AS (
      SELECT id, parent_thread_id, archived_at, visibility FROM threads
      WHERE parent_thread_id IN (${sql.join(
        roots.map((id) => sql`${id}`),
        sql`, `,
      )}) AND deleted_at IS NULL
      UNION
      SELECT t.id, t.parent_thread_id, t.archived_at, t.visibility FROM threads t
      JOIN tree ON t.parent_thread_id = tree.id WHERE t.deleted_at IS NULL
    )
    SELECT id, parent_thread_id AS parentThreadId, archived_at AS archivedAt, visibility FROM tree
  `);
  const byParent = new Map<string, typeof edges>();
  for (const row of edges) {
    const list = byParent.get(row.parentThreadId);
    if (list) list.push(row);
    else byParent.set(row.parentThreadId, [row]);
  }
  return {
    threads: roots.map((threadId) => {
      const visited = new Set([threadId]);
      const descendantIds: string[] = [];
      let frontier = [threadId];
      while (frontier.length > 0) {
        const next: string[] = [];
        for (const parentId of frontier) {
          for (const child of byParent.get(parentId) ?? []) {
            if (visited.has(child.id)) continue;
            visited.add(child.id);
            next.push(child.id);
            if (child.archivedAt !== null && !args.includeArchived) continue;
            if (child.visibility === "hidden" && !args.includeHidden) continue;
            descendantIds.push(child.id);
          }
        }
        frontier = next;
      }
      return { threadId, descendantIds };
    }),
  };
}

function buildPluginSdkProxy(
  sdk: RoomSdk,
  pluginId: string,
  rpcCallerSdk: RoomSdk,
  db: Db.DbConnection,
): Sdk.PluginRoomSdk {
  return {
    ...sdk,
    plugins: {
      ...sdk.plugins,
      callRpc: (args) => rpcCallerSdk.plugins.callRpc(args),
    },
    threads: {
      ...sdk.threads,
      getPluginMetadata(
        args: Omit<ThreadPluginMetadataArgs, "pluginId"> & {
          pluginId?: string;
        },
      ) {
        return sdk.threads.getPluginMetadata({
          ...args,
          pluginId: args.pluginId ?? pluginId,
        });
      },
      async experimental_listPluginMetadata(args: {
        threadIds: readonly string[];
        pluginId?: string;
        signal?: AbortSignal;
      }) {
        const targetPlugin = args.pluginId ?? pluginId;
        const threads = await Promise.all(
          args.threadIds.map(async (threadId) => ({
            threadId,
            metadata: await sdk.threads.getPluginMetadata({
              threadId,
              pluginId: targetPlugin,
              ...(args.signal !== undefined && { signal: args.signal }),
            }),
          })),
        );
        return { threads };
      },
      experimental_listDescendants: async (args) =>
        queryThreadDescendants(db, args),
      updatePluginMetadata(
        args: Omit<ThreadPluginMetadataUpdateArgs, "pluginId"> & {
          pluginId?: string;
        },
      ) {
        return sdk.threads.updatePluginMetadata({
          ...args,
          pluginId: args.pluginId ?? pluginId,
        });
      },
      fork: (args: ThreadForkArgs) =>
        sdk.threads.fork(applyPluginOrigin(args, pluginId)),
      spawn: (args: ThreadSpawnArgs) =>
        sdk.threads.spawn(applyPluginOrigin(args, pluginId)),
    },
  };
}

function createDeferredRegistry<
  TDecl,
  TNorm extends { id: string },
  TBind,
>(cfg: {
  validate: (declaration: TDecl) => TNorm;
  bind: (id: string) => TBind;
  isTaken: (id: string) => boolean;
  registerLive: (declaration: TNorm, binding: TBind) => { dispose(): void };
  alreadyRegisteredMessage: (id: string) => string;
  assertLive: () => void;
  isActivated: () => boolean;
  disposeHooks: Array<() => void | Promise<void>>;
}) {
  const active = new Map<
    string,
    {
      declaration: TNorm;
      binding: TBind;
      disposer: { dispose(): void } | null;
      disposed: boolean;
    }
  >();
  return {
    register(declaration: TDecl): { dispose(): void } {
      cfg.assertLive();
      const normalized = cfg.validate(declaration);
      const binding = cfg.bind(normalized.id);
      if (active.has(normalized.id)) {
        throw new Error(cfg.alreadyRegisteredMessage(normalized.id));
      }
      let disposer: { dispose(): void } | null = null;
      if (cfg.isActivated()) disposer = cfg.registerLive(normalized, binding);
      else if (cfg.isTaken(normalized.id)) {
        throw new Error(cfg.alreadyRegisteredMessage(normalized.id));
      }
      const slot = {
        declaration: normalized,
        binding,
        disposer,
        disposed: false,
      };
      active.set(normalized.id, slot);
      const dispose = () => {
        if (slot.disposed) return;
        slot.disposed = true;
        slot.disposer?.dispose();
        if (active.get(normalized.id) === slot) active.delete(normalized.id);
      };
      cfg.disposeHooks.push(dispose);
      return { dispose };
    },
    flush() {
      for (const slot of active.values()) {
        if (!slot.disposed && slot.disposer === null) {
          slot.disposer = cfg.registerLive(slot.declaration, slot.binding);
        }
      }
    },
    values: (): TNorm[] => [...active.values()].map((slot) => slot.declaration),
  };
}

// A detached callback can retain a database, statement or transaction across reload.
function openPluginDatabase(
  path: string,
  ctrl: ApiLifecycleControl,
): Database.Database {
  const db = new Database(path);
  const { prepare: nativePrepare, transaction: nativeTransaction } = db;
  const check = () => ctrl.assertLive("the database connection is not open");
  const guard = (run: Database.Transaction["default"]) =>
    function (this: unknown, ...args: unknown[]) {
      check();
      return Reflect.apply(run, this, args);
    };

  function prepare(this: Database.Database, sql: string) {
    check();
    const statement = nativePrepare.call(this, sql);
    return new Proxy(statement, {
      get(target, key, receiver) {
        const method = Reflect.get(target, key);
        if (typeof method !== "function" || key === "constructor")
          return method;
        // Native methods need the original statement. Chained calls like pluck() must stay guarded.
        return function (this: unknown, ...args: unknown[]) {
          check();
          const result = Reflect.apply(
            method,
            this === receiver ? target : this,
            args,
          );
          return result === target ? receiver : result;
        };
      },
    });
  }

  function transaction(
    this: Database.Database,
    fn: Database.Transaction["default"],
  ) {
    check();
    const tx = nativeTransaction.call(this, fn);
    // Each mode exposes the same read-only set of modes, including itself.
    const modes = {
      default: guard(tx.default),
      deferred: guard(tx.deferred),
      immediate: guard(tx.immediate),
      exclusive: guard(tx.exclusive),
    };
    for (const run of Object.values(modes)) {
      Object.defineProperty(run, "database", { value: this, enumerable: true });
      for (const [name, mode] of Object.entries(modes)) {
        Object.defineProperty(run, name, { value: mode });
      }
    }
    return modes.default;
  }

  return new Proxy(db, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (Object.hasOwn(target, key)) return value;
      if (key === "prepare") return prepare;
      if (key === "transaction") return transaction;
      if (key === "exec" || key === "pragma" || key === "explain")
        return guard(value);
      return value;
    },
  });
}

function buildStorageSurface(
  options: CreatePluginApiOptions,
  ctrl: ApiLifecycleControl,
  databaseHandles: Database.Database[],
): Sdk.PluginStorage {
  const { db, dataDir, pluginId } = options;
  let openDb: Database.Database | undefined;
  return {
    kv: {
      async get(key) {
        ctrl.assertLive();
        const raw = Db.getPluginKvValue(db, pluginId, key);
        return raw === undefined ? undefined : JSON.parse(raw);
      },
      async set(key, value) {
        ctrl.assertLive();
        const serialized = JSON.stringify(value);
        if (serialized === undefined) {
          throw new Error(`kv value for "${key}" is not JSON-serializable`);
        }
        const byteLength = Buffer.byteLength(serialized, "utf8");
        if (byteLength > HostPolicy.KV_VALUE_MAX_BYTES) {
          throw new Error(
            `kv value for "${key}" is ${byteLength} bytes; the limit is ${HostPolicy.KV_VALUE_MAX_BYTES} (256KB). Store large data in storage.database() instead.`,
          );
        }
        Db.setPluginKvValue(db, pluginId, key, serialized);
      },
      async delete(key) {
        ctrl.assertLive();
        Db.deletePluginKvValue(db, pluginId, key);
      },
      async list(prefix) {
        ctrl.assertLive();
        return Db.listPluginKvKeys(db, pluginId, prefix);
      },
    },
    database() {
      ctrl.assertLive();
      if (openDb?.open) return openDb;
      if (openDb) {
        const idx = databaseHandles.indexOf(openDb);
        if (idx !== -1) databaseHandles.splice(idx, 1);
      }
      const dir = join(dataDir, "plugins", pluginId);
      mkdirSync(dir, { recursive: true });
      const handle = openPluginDatabase(join(dir, "data.db"), ctrl);
      handle.pragma("journal_mode = WAL");
      handle.pragma("busy_timeout = 5000");
      openDb = handle;
      databaseHandles.push(handle);
      return handle;
    },
    migrate(database, statements) {
      ctrl.assertLive();
      HostPolicy.runPluginStorageMigrations(database, statements);
    },
  };
}

function buildSettingsSurface(
  options: CreatePluginApiOptions,
  ctrl: ApiLifecycleControl,
  record: ApiCollections["settings"],
): Sdk.PluginSettings {
  const { db, dataDir, pluginId, settingsChanged } = options;
  return {
    define(descriptors) {
      ctrl.assertLive();
      const validated = HostPolicy.registerSettingDescriptors(
        record.descriptors,
        descriptors as Record<string, unknown>,
      );
      type TypedValues = Sdk.PluginSettingsValues<typeof descriptors>;
      const readValidated = async () =>
        (await readPluginSettingsValues({
          db,
          dataDir,
          pluginId,
          descriptors: validated,
        })) as TypedValues;
      return {
        async get() {
          ctrl.assertLive();
          return readValidated();
        },
        async experimental_set(values) {
          ctrl.assertLive();
          const patch: Record<string, unknown> = { ...values };
          const issues = HostPolicy.validateSettingsUpdate(validated, patch);
          if (issues.length > 0) throw new Error(issues.join("; "));
          const storeArgs = {
            db,
            dataDir,
            pluginId,
            descriptors: record.descriptors,
          };
          const before = await readPluginSettingsValues(storeArgs);
          await writePluginSettingsUpdate({ ...storeArgs, values: patch });
          const after = await readPluginSettingsValues(storeArgs);
          if (JSON.stringify(after) !== JSON.stringify(before)) {
            for (const listener of record.listeners) {
              try {
                listener(after, before);
              } catch (err) {
                ctrl.emitLog(
                  "warn",
                  `settings onChange listener failed: ${errorMessage(err)}`,
                );
              }
            }
            if (ctrl.isActivated()) settingsChanged();
          }
          return readValidated();
        },
        onChange(listener) {
          ctrl.assertLive();
          record.listeners.push(listener as PluginSettingsListener);
        },
      };
    },
  };
}

function buildHostsSurface(
  options: CreatePluginApiOptions,
  ctrl: ApiLifecycleControl,
  bag: ApiCollections,
  pending: ApiPendingState,
): Sdk.PluginHosts {
  const addSub = <T>(list: T[], item: T) => {
    list.push(item);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const idx = list.indexOf(item);
      if (idx >= 0) list.splice(idx, 1);
    };
  };
  return {
    experimental_client({ contract, experimental_signals }) {
      ctrl.assertLive();
      return {
        async call(method, input, callOptions) {
          ctrl.assertLive();
          if (!ctrl.isActivated()) {
            throw new Error(
              "host plugin calls are unavailable during factory registration; call from a handler, service, or timer",
            );
          }
          if (typeof method !== "string" || contract[method] === undefined) {
            throw new Error(`unknown host rpc method "${String(method)}"`);
          }
          if (
            typeof callOptions !== "object" ||
            callOptions === null ||
            typeof callOptions.hostId !== "string" ||
            callOptions.hostId.length === 0
          ) {
            throw new Error(`host rpc method "${method}" requires a host id`);
          }
          const clampedTimeout =
            callOptions.timeoutMs === undefined
              ? undefined
              : Math.min(
                  Math.max(1_000, Math.floor(callOptions.timeoutMs)),
                  HOST_CALL_TIMEOUT_CEILING_MS,
                );
          return options.callPluginHost({
            contract,
            method,
            input,
            hostId: callOptions.hostId,
            ...(callOptions.signal !== undefined && {
              signal: callOptions.signal,
            }),
            ...(clampedTimeout !== undefined && { timeoutMs: clampedTimeout }),
          });
        },
        experimental_onWorkerExit(handler) {
          ctrl.assertLive();
          if (typeof handler !== "function") {
            throw new Error("host worker exit subscription requires a handler");
          }
          return addSub(bag.hostWorkerExitHandlers, handler);
        },
        experimental_onSignal(signal, handler) {
          ctrl.assertLive();
          const descriptor = experimental_signals?.[signal];
          if (
            typeof signal !== "string" ||
            signal.length === 0 ||
            typeof descriptor !== "object" ||
            descriptor === null ||
            !HostPolicy.isStandardSchema(descriptor.payload)
          ) {
            throw new Error(`unknown host signal "${String(signal)}"`);
          }
          if (typeof handler !== "function") {
            throw new Error("host signal subscription requires a handler");
          }
          return addSub(bag.hostSignalHandlers, {
            signal,
            payloadSchema: descriptor.payload,
            handler,
          });
        },
      };
    },
    ensureSharedPortTunnel(hostId) {
      ctrl.assertLive();
      return options.ensureSharedPortTunnel(hostId);
    },
    declareSharedPorts(hostId, ports) {
      ctrl.assertLive();
      if (ctrl.isActivated()) options.declareSharedPorts(hostId, ports);
      else {
        pending.sharedPorts.set(
          hostId,
          options.validateSharedPortDeclaration(hostId, ports),
        );
      }
    },
  };
}

function buildEnvironmentsAndMachines(
  options: CreatePluginApiOptions,
  ctrl: ApiLifecycleControl,
  bag: ApiCollections,
) {
  const { pluginId, declaredIconNames, db } = options;
  const assertIcon = (id: string, icon: string | null) => {
    if (icon === null) return;
    const problem = HostPolicy.undeclaredIconProblem(
      pluginId,
      declaredIconNames,
      icon,
    );
    if (problem !== null) {
      throw new Error(HostPolicy.providerIconRefusalMessage(id, problem));
    }
  };
  const assertUnowned = (
    kind: string,
    id: string,
    owner: string | undefined,
  ) => {
    if (owner !== undefined) {
      throw new Error(
        `${kind} provider "${id}" is already registered by plugin "${owner}"`,
      );
    }
  };
  const experimental_environments: Sdk.PluginEnvironments = {
    register(
      declaration:
        | Sdk.PluginEnvironmentProviderDeclaration
        | HostPolicy.NormalizedPluginEnvironmentComposition,
    ) {
      ctrl.assertLive();
      if ("machineProviderId" in declaration) {
        const comp = HostPolicy.environmentCompositionSchema.parse(declaration);
        assertIcon(comp.id, comp.icon);
        assertUnowned(
          "environment",
          comp.id,
          options.isEnvironmentProviderIdTaken(comp.id),
        );
        if (bag.environmentProviders.has(comp.id)) {
          throw new Error(
            "Environment ID is already registered as a concrete provider",
          );
        }
        bag.environmentCompositions.set(comp.id, comp);
        return;
      }
      if (bag.environmentCompositions.has(declaration.id)) {
        throw new Error(
          "Environment ID is already registered as a composition",
        );
      }
      const provider =
        HostPolicy.validatePluginEnvironmentProviderDeclaration(declaration);
      assertIcon(provider.id, provider.icon);
      assertUnowned(
        "environment",
        provider.id,
        options.isEnvironmentProviderIdTaken(provider.id),
      );
      bag.environmentProviders.set(provider.id, provider);
    },
    async recheck() {
      ctrl.assertLive();
      requestEnvironmentProviderRecheck(pluginId);
    },
  };
  const experimental_serverAccess: Sdk.PluginServerAccess = {
    register(declaration) {
      ctrl.assertLive();
      HostPolicy.validateServerAccessProviderDeclaration(declaration);
      const taken =
        bag.serverAccessProviders.has(declaration.id) ||
        listServerAccessProviders().some(
          (e) => e.provider.id === declaration.id && e.pluginId !== pluginId,
        );
      if (taken) {
        throw new Error(
          `Server access provider "${declaration.id}" is already registered`,
        );
      }
      bag.serverAccessProviders.set(declaration.id, declaration);
    },
    recheck() {
      ctrl.assertLive();
      requestServerAccessRecheck(pluginId);
    },
  };
  const enrollments: MachineEnrollments = {
    clearPending(key) {
      ctrl.assertLive();
      options.getMachineEnrollments().clearPending(key);
    },
    prepare(req) {
      ctrl.assertLive();
      return options.getMachineEnrollments().prepare(req);
    },
    waitForConnection(req) {
      ctrl.assertLive();
      return options.getMachineEnrollments().waitForConnection(req);
    },
  };
  const experimental_machines: Sdk.PluginMachines = {
    ...createMachineBootstrapApi(enrollments),
    async getResource(hostId) {
      ctrl.assertLive();
      return Db.getHost(db, hostId)?.resource ?? null;
    },
    register(declaration) {
      ctrl.assertLive();
      const provider =
        HostPolicy.validatePluginMachineProviderDeclaration(declaration);
      assertIcon(provider.id, provider.icon);
      assertUnowned(
        "machine",
        provider.id,
        options.isMachineProviderIdTaken(provider.id),
      );
      bag.machineProviders.set(provider.id, provider);
    },
  };
  return {
    experimental_environments,
    experimental_machines,
    experimental_serverAccess,
  };
}

function buildTelemetrySurface(
  options: CreatePluginApiOptions,
  ctrl: ApiLifecycleControl,
): Sdk.PluginTelemetry {
  return {
    capture(name, properties = {}) {
      ctrl.assertLive();
      if (!options.captureTelemetry) return;
      if (!TELEMETRY_EVENT_RE.test(name)) {
        throw new Error(`Invalid telemetry event name "${name}"`);
      }
      const pairs = Object.entries(properties);
      if (pairs.length > 32) {
        throw new Error("Telemetry events take at most 32 properties");
      }
      const sanitized: Record<string, Sdk.PluginTelemetryValue> = {};
      for (const [key, val] of pairs) {
        if (
          val !== null &&
          typeof val !== "string" &&
          typeof val !== "number" &&
          typeof val !== "boolean"
        ) {
          throw new Error(
            `Telemetry property "${key}" must be a string, number, boolean, or null`,
          );
        }
        sanitized[key] = typeof val === "string" ? val.slice(0, 200) : val;
      }
      options.captureTelemetry(name, sanitized);
    },
  };
}

function buildAgentsSurface(
  options: CreatePluginApiOptions,
  ctrl: ApiLifecycleControl,
  bag: ApiCollections,
  pending: ApiPendingState,
): Sdk.PluginAgents {
  const agents: Sdk.PluginAgents = {
    configure(provider) {
      ctrl.assertLive();
      if (pending.agentConfigProvider !== null) {
        throw new Error("agent configuration is already registered");
      }
      if (typeof provider !== "function") {
        throw new Error(
          "configure requires a provider function (context) => ({ tools, skills, instructions? })",
        );
      }
      pending.agentConfigProvider = provider;
    },
    contributeInstructions(provider) {
      ctrl.assertLive();
      if (pending.instructionProvider !== null) {
        throw new Error("agent instructions are already registered");
      }
      if (typeof provider !== "function") {
        throw new Error(
          "contributeInstructions requires a provider function (ctx) => string | null",
        );
      }
      pending.instructionProvider = provider;
    },
    registerTool(tool: {
      name: string;
      description: string;
      instructions?: string;
      presentation?: Sdk.PluginAgentToolPresentation;
      parameters: unknown;
      execute(
        params: never,
        ctx: Sdk.PluginAgentToolContext,
      ): Sdk.PluginAgentToolResult | Promise<Sdk.PluginAgentToolResult>;
    }) {
      ctrl.assertLive();
      const record = HostPolicy.normalizeAgentToolRegistration({
        pluginId: options.pluginId,
        declaredIconNames: options.declaredIconNames,
        tool,
      });
      const existingOwner = options.isAgentToolNameTaken(record.name);
      if (existingOwner !== undefined) {
        const problem = `tool "${record.name}" is already registered by plugin "${existingOwner}" — not registered`;
        if (ctrl.isActivated()) options.reportAgentToolProblem(problem);
        else pending.toolProblems.push(problem);
        return;
      }
      if (bag.agentTools.some((item) => item.name === record.name)) {
        throw new Error(`tool "${record.name}" is already registered`);
      }
      bag.agentTools.push(record);
    },
  };
  Object.defineProperty(agents, "experimental_registerProvider", {
    enumerable: false,
    configurable: false,
    get(): never {
      throw new Error(
        "bb.agents.experimental_registerProvider was removed in SDK 0.4.16; use bb.providers.register",
      );
    },
  });
  return agents;
}

function buildCoreRuntimeSurfaces(
  options: CreatePluginApiOptions,
  ctrl: ApiLifecycleControl,
  bag: ApiCollections,
  pending: ApiPendingState,
) {
  const http: Sdk.PluginHttp = {
    route(method, path, handler, opts) {
      ctrl.assertLive();
      bag.httpRoutes.push({
        ...HostPolicy.normalizeHttpRouteRegistration(
          method,
          path,
          handler,
          opts,
          bag.httpRoutes,
        ),
        handler,
      });
    },
    experimental_websocket(path, handler, opts) {
      ctrl.assertLive();
      bag.websocketRoutes.push({
        ...HostPolicy.normalizeWebSocketRouteRegistration(
          path,
          handler,
          opts,
          bag.websocketRoutes,
        ),
        handler,
        active: true,
        sockets: new Set(),
      });
    },
  };
  const rpc: Sdk.PluginRpc = {
    register(contract, handlers, opts) {
      ctrl.assertLive();
      for (const [name, entry] of HostPolicy.normalizeRpcRegistration(
        contract,
        handlers,
        bag.rpcHandlers,
        opts,
      )) {
        bag.rpcHandlers.set(name, entry);
      }
    },
  };
  const realtime: Sdk.PluginRealtime = {
    publish(channel, payload) {
      ctrl.assertLive();
      options.publishSignal(
        channel,
        HostPolicy.normalizeRealtimePayload(channel, payload),
      );
    },
  };
  const background: Sdk.PluginBackground = {
    service(name, svc) {
      ctrl.assertLive();
      bag.backgroundServices.push(
        HostPolicy.validateBackgroundServiceRegistration(
          name,
          svc,
          bag.backgroundServices,
        ),
      );
    },
    schedule(name, cron, fn) {
      ctrl.assertLive();
      bag.schedules.push(
        HostPolicy.validateScheduleRegistration(
          name,
          cron,
          fn,
          bag.schedules,
          (expr) => {
            CronExpressionParser.parse(expr);
          },
        ),
      );
    },
  };
  const ui: Sdk.PluginUi = {
    async requestInput(request, requestOptions) {
      ctrl.assertLive();
      return options.requestInteraction({
        ...HostPolicy.normalizeInteractionRequest(request),
        signal: requestOptions?.signal,
      });
    },
    registerMentionProvider(provider) {
      ctrl.assertLive();
      bag.mentionProviders.push(
        HostPolicy.normalizeMentionProviderRegistration(
          provider,
          bag.mentionProviders,
        ),
      );
    },
  };
  const cli: Sdk.PluginCli = {
    register(registration) {
      ctrl.assertLive();
      bag.cli.registration = HostPolicy.normalizeCliRegistration(
        registration,
        bag.cli.registration !== null,
      );
    },
  };
  const status: Sdk.PluginStatusApi = {
    needsConfiguration(message) {
      ctrl.assertLive();
      const text =
        typeof message === "string" && message.length > 0
          ? message
          : "needs configuration";
      if (ctrl.isActivated()) options.reportNeedsConfiguration(text);
      else pending.needsConfig = text;
    },
  };
  return { http, rpc, realtime, background, ui, cli, status };
}

function buildServerAndEventSurfaces(
  options: CreatePluginApiOptions,
  ctrl: ApiLifecycleControl,
  bag: ApiCollections,
) {
  const server: Sdk.PluginServerApi = {
    get experimental_appUrl(): string | null {
      ctrl.assertLive();
      return options.getAppUrl();
    },
    get loopbackBaseUrl(): string {
      ctrl.assertLive();
      const url = options.getLoopbackBaseUrl();
      if (url === undefined) {
        throw new Error(
          "bb.server.loopbackBaseUrl is not available until the server is listening — use it inside handlers, services, or timers, not at factory load time",
        );
      }
      return url;
    },
    get experimental_loopbackHeaders(): Readonly<Record<string, string>> {
      ctrl.assertLive();
      const token = options.getCallerToken();
      return token === undefined ? {} : { [CALLER_TOKEN_HEADER]: token };
    },
    get experimental_dataDir(): string {
      ctrl.assertLive();
      return options.dataDir;
    },
    ...(options.claudeSetupToken && {
      experimental_claudeSetupToken: () => {
        ctrl.assertLive();
        return options.claudeSetupToken!();
      },
    }),
  };
  const events: Sdk.PluginEvents = {
    on(event, handler) {
      ctrl.assertLive();
      const bucket = bag.threadEventHandlers[event];
      if (!bucket) {
        throw new Error(
          `unknown event "${String(event)}" — supported events: ${Object.keys(bag.threadEventHandlers).join(", ")}`,
        );
      }
      bucket.push(handler);
    },
  };
  const experimental_hooks: Sdk.PluginHooks = {
    on(hook, handler) {
      ctrl.assertLive();
      if (bag.hooks[hook] !== null) {
        throw new Error(HostPolicy.pluginHookAlreadyRegisteredMessage(hook));
      }
      HostPolicy.storePluginHook(bag.hooks, hook, handler);
    },
    async recheck(hook) {
      ctrl.assertLive();
      void hook;
      options.requestQueueDrain();
    },
  };
  return { server, events, experimental_hooks };
}

function buildProviderAndAiSurfaces(
  options: CreatePluginApiOptions,
  ctrl: ApiLifecycleControl,
  bag: ApiCollections,
) {
  const providerRegistry = createDeferredRegistry({
    validate: (declaration: Sdk.PluginProviderDeclaration) => {
      const normalized =
        HostPolicy.validatePluginProviderDeclaration(declaration);
      if (normalized.icon !== undefined) {
        const problem = HostPolicy.undeclaredIconProblem(
          options.pluginId,
          options.declaredIconNames,
          normalized.icon,
        );
        if (problem !== null) {
          throw new Error(
            HostPolicy.providerIconRefusalMessage(normalized.id, problem),
          );
        }
      }
      return normalized;
    },
    bind: options.assertProviderRegistrable,
    isTaken: options.isProviderIdTaken,
    registerLive: options.registerProvider,
    alreadyRegisteredMessage: HostPolicy.providerAlreadyRegisteredMessage,
    assertLive: ctrl.assertLive,
    isActivated: ctrl.isActivated,
    disposeHooks: bag.disposeHooks,
  });
  const aiServiceRegistry = createDeferredRegistry({
    validate: HostPolicy.validatePluginAiServiceDeclaration,
    bind: options.assertAiServiceRegistrable,
    isTaken: options.isAiServiceIdTaken,
    registerLive: options.registerAiService,
    alreadyRegisteredMessage: HostPolicy.aiServiceAlreadyRegisteredMessage,
    assertLive: ctrl.assertLive,
    isActivated: ctrl.isActivated,
    disposeHooks: bag.disposeHooks,
  });
  const providers: Sdk.PluginProviders = {
    register: providerRegistry.register,
    experimental_contributeEnv(providerId, resolve) {
      ctrl.assertLive();
      HostPolicy.validateProviderEnvContribution(
        "provider environment contribution",
        providerId,
        resolve,
        bag.providerEnvResolvers,
      );
      bag.providerEnvResolvers.set(providerId, resolve);
    },
    experimental_contributeEnvHealth(providerId, resolve) {
      ctrl.assertLive();
      HostPolicy.validateProviderEnvContribution(
        "provider environment health contribution",
        providerId,
        resolve,
        bag.providerEnvHealthResolvers,
      );
      bag.providerEnvHealthResolvers.set(providerId, resolve);
    },
  };
  const experimental_aiServices: Sdk.PluginAiServices = {
    register: aiServiceRegistry.register,
    async complete({
      prompt,
      outputSchema,
      model,
      reasoningEffort,
      timeoutMs,
    }) {
      ctrl.assertLive();
      if (!options.completeInference) {
        throw new Error("AI completions are unavailable in this plugin host");
      }
      const boundedTimeout =
        typeof timeoutMs === "number" &&
        Number.isFinite(timeoutMs) &&
        timeoutMs > 0
          ? Math.ceil(Math.min(timeoutMs, MAX_INFERENCE_TIMEOUT_MS))
          : DEFAULT_INFERENCE_TIMEOUT_MS;
      return options.completeInference({
        prompt,
        outputSchema,
        ...(model !== undefined && { model }),
        ...(reasoningEffort !== undefined && { reasoningEffort }),
        timeoutMs: boundedTimeout,
      });
    },
  };
  return {
    providerRegistry,
    aiServiceRegistry,
    providers,
    experimental_aiServices,
  };
}

function activatePluginCollections(
  options: CreatePluginApiOptions,
  ctrl: ApiLifecycleControl,
  bag: ApiCollections,
  pending: ApiPendingState,
  providerRegistry: { flush: () => void },
  aiServiceRegistry: { flush: () => void },
  markActivated: () => void,
): void {
  ctrl.assertLive();
  options.replaceDeclaredSharedPorts(
    [...pending.sharedPorts].map(([hostId, ports]) => ({ hostId, ports })),
  );
  providerRegistry.flush();
  aiServiceRegistry.flush();
  markActivated();
  const collisionWarning = bag.cli.registration
    ? HostPolicy.pluginCliCollisionWarning(
        options.pluginId,
        bag.cli.registration.name,
      )
    : null;
  if (collisionWarning) ctrl.emitLog("warn", collisionWarning);
  pending.sharedPorts.clear();
  for (const problem of pending.toolProblems) {
    options.reportAgentToolProblem(problem);
  }
  pending.toolProblems.length = 0;
  if (pending.needsConfig !== null) {
    options.reportNeedsConfiguration(pending.needsConfig);
    pending.needsConfig = null;
  }
}

function resolveLivePluginSdk(
  options: CreatePluginApiOptions,
): Sdk.PluginRoomSdk {
  const baseSdk = options.getSdk();
  const loopbackBaseUrl = options.getLoopbackBaseUrl();
  if (!baseSdk || loopbackBaseUrl === undefined) {
    throw new Error(
      "bb.sdk is not available until the server is listening — use it inside handlers, services, or timers, not at factory load time",
    );
  }
  return buildPluginSdkProxy(
    baseSdk,
    options.pluginId,
    createPluginRpcCallerSdk({
      baseUrl: loopbackBaseUrl,
      callerToken: options.getCallerToken(),
      token: options.rpcCaller.token,
    }),
    options.db,
  );
}

export function createPluginApi(options: CreatePluginApiOptions) {
  const { pluginId, logger, dataDir } = options;
  let invalidated = false;
  let activated = false;
  let cachedSdk: Sdk.PluginRoomSdk | undefined;
  const bag = createApiCollections();
  const pending: ApiPendingState = {
    toolProblems: [],
    sharedPorts: new Map(),
    needsConfig: null,
    agentConfigProvider: null,
    instructionProvider: null,
  };
  const ctrl: ApiLifecycleControl = {
    assertLive(reason) {
      if (invalidated) throw new PluginContextStaleError(pluginId, reason);
    },
    isActivated: () => activated,
    emitLog(level, message) {
      logger[level](`[plugin:${pluginId}] ${message}`);
      appendPluginLogLine(dataDir, pluginId, level, message);
    },
  };
  const {
    providerRegistry,
    aiServiceRegistry,
    providers,
    experimental_aiServices,
  } = buildProviderAndAiSurfaces(options, ctrl, bag);
  const api: Sdk.RoomPluginApi = {
    pluginId,
    log: {
      debug: (m) => ctrl.emitLog("debug", m),
      info: (m) => ctrl.emitLog("info", m),
      warn: (m) => ctrl.emitLog("warn", m),
      error: (m) => ctrl.emitLog("error", m),
    },
    settings: buildSettingsSurface(options, ctrl, bag.settings),
    storage: buildStorageSurface(options, ctrl, bag.databaseHandles),
    hosts: buildHostsSurface(options, ctrl, bag, pending),
    agents: buildAgentsSurface(options, ctrl, bag, pending),
    providers,
    experimental_aiServices,
    experimental_telemetry: buildTelemetrySurface(options, ctrl),
    ...buildCoreRuntimeSurfaces(options, ctrl, bag, pending),
    ...buildServerAndEventSurfaces(options, ctrl, bag),
    ...buildEnvironmentsAndMachines(options, ctrl, bag),
    get sdk(): Sdk.PluginRoomSdk {
      ctrl.assertLive();
      cachedSdk ??= resolveLivePluginSdk(options);
      return cachedSdk;
    },
    onDispose(hook) {
      ctrl.assertLive();
      bag.disposeHooks.push(hook);
    },
    onInstall(handler) {
      ctrl.assertLive();
      if (typeof handler !== "function") {
        throw new Error("onInstall expects a function");
      }
      bag.installHandlers.push(handler);
    },
  };
  return {
    api,
    ...bag,
    listProviderDeclarations: providerRegistry.values,
    get agentConfigurationProvider() {
      return pending.agentConfigProvider;
    },
    get instructionProvider() {
      return pending.instructionProvider;
    },
    activate() {
      if (activated) return;
      activatePluginCollections(
        options,
        ctrl,
        bag,
        pending,
        providerRegistry,
        aiServiceRegistry,
        () => {
          activated = true;
        },
      );
    },
    closeWebSockets() {
      for (const route of bag.websocketRoutes) {
        route.active = false;
        for (const ws of route.sockets) {
          try {
            ws.close(1012, "Plugin reloaded or disabled");
          } catch (err) {
            ctrl.emitLog(
              "warn",
              `websocket ${route.path} close failed: ${errorMessage(err)}`,
            );
          }
        }
      }
    },
    invalidate() {
      invalidated = true;
      options.rpcCaller.revoke();
    },
  };
}

export type PluginApiHandle = ReturnType<typeof createPluginApi>;
