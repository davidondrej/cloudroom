import { resolve } from "node:path";
import {
  formatCatalogSnapshot,
  resolveModelsJsonPath,
  statFileStamp,
  type CatalogScope,
  type PiCatalogModelList,
  type PiCatalogSnapshot,
  type PiRpcModel,
} from "./catalog-metadata.js";
import { buildPiLocalProvidersEnv } from "./local-providers.js";
import {
  PiRpcChild,
  PiRpcChildExitedError,
  PiRpcRequestTimeoutError,
  buildPiChildEnv,
  formatPiStartupTimeoutError,
  piReadinessTimeoutMs,
} from "./rpc-child.js";
import {
  TRANSIENT_RETRY_LIMIT,
  isPiLockContention,
  sleepJitteredRetry,
} from "./session-bootstrap.js";

export {
  createLiveContextWindowResolver,
  currentPiModel,
  getSupportedThinkingLevels,
  piAgentDir,
  type PiCatalogModelList,
  type PiCatalogSnapshot,
  type PiRpcModel,
} from "./catalog-metadata.js";

const MODEL_SCOPE_TIMEOUT_MS = 2_000;
const DEFAULT_CATALOG_IDLE_MS = 5 * 60_000;
const MAX_GENERATION_RETRIES = 3;

export interface CatalogFetchOptions {
  fresh?: boolean;
  env?: Record<string, string>;
}

export interface PiCatalog {
  fetchSnapshot(options?: CatalogFetchOptions): Promise<PiCatalogSnapshot>;
  listModels(options?: CatalogFetchOptions): Promise<PiCatalogModelList>;
  rawModels(options?: CatalogFetchOptions): Promise<PiRpcModel[]>;
  probe(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

interface CatalogChildSlot {
  readonly child: PiRpcChild;
  readonly ready: Promise<Record<string, unknown>>;
  readonly modelsPath: string;
  readonly modelsStamp: string | null;
  readonly localProvidersEnv: string | undefined;
  readonly envSignature: string;
  readonly getScope: () => CatalogScope | undefined;
}

function serializeEnvOverrides(
  overrides: Record<string, string> | undefined,
): string {
  if (!overrides) return "";
  const entries = Object.entries(overrides).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return entries.length === 0 ? "" : JSON.stringify(entries);
}

function buildCatalogChildEnv(
  localProvidersEnv: string | undefined,
  envOverrides: Record<string, string> | undefined,
): NodeJS.ProcessEnv {
  const base = buildPiChildEnv(
    localProvidersEnv ? { ROOM_PI_LOCAL_PROVIDERS: localProvidersEnv } : {},
  );
  if (!envOverrides) return base;
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === "") {
      delete base[key];
    } else {
      base[key] = value;
    }
  }
  return base;
}

class PiCatalogWorker implements PiCatalog {
  private current: CatalogChildSlot | null = null;
  private readonly liveChildren = new Set<PiRpcChild>();
  private readonly stopController = new AbortController();
  private closingPromise: Promise<void> | null = null;
  private closed = false;
  private primedDiscovery: {
    localProvidersEnv: string | undefined;
    envSignature: string;
  } | null = null;

  constructor(
    private readonly cwd: string,
    private readonly extensionPath: string,
    private readonly markUsed: () => void,
  ) {}

  async init(envOverrides?: Record<string, string>): Promise<void> {
    const envSignature = serializeEnvOverrides(envOverrides);
    const localProvidersEnv = await buildPiLocalProvidersEnv();
    if (this.closed) throw new Error("Pi model catalog is closed");
    await this.runWithSlot(
      { localProvidersEnv, envOverrides, envSignature, fresh: false },
      (slot) => slot.ready,
      false,
    );
    if (!this.closed) {
      this.primedDiscovery = { localProvidersEnv, envSignature };
    }
  }

  probe = async (): Promise<Record<string, unknown>> => {
    const localProvidersEnv = await buildPiLocalProvidersEnv();
    const { value } = await this.runWithSlot(
      { localProvidersEnv, envSignature: "", fresh: false },
      (slot) => slot.ready,
      false,
    );
    return value;
  };

  fetchSnapshot = async (
    options?: CatalogFetchOptions,
  ): Promise<PiCatalogSnapshot> => {
    if (!this.closed) this.markUsed();
    const envOverrides = options?.env;
    const envSignature = serializeEnvOverrides(envOverrides);
    const fresh = options?.fresh === true;

    let localProvidersEnv: string | undefined;
    if (
      !fresh &&
      this.primedDiscovery !== null &&
      this.primedDiscovery.envSignature === envSignature &&
      this.current !== null &&
      !this.current.child.exited
    ) {
      localProvidersEnv = this.primedDiscovery.localProvidersEnv;
      this.primedDiscovery = null;
    } else {
      this.primedDiscovery = null;
      localProvidersEnv = await buildPiLocalProvidersEnv();
    }

    const { slot, value: raw } = await this.runWithSlot(
      { localProvidersEnv, envOverrides, envSignature, fresh },
      (active) => this.queryAvailableModels(active),
      true,
    );
    return formatCatalogSnapshot(raw, slot.modelsPath, slot.getScope());
  };

  listModels = async (
    options?: CatalogFetchOptions,
  ): Promise<PiCatalogModelList> =>
    (await this.fetchSnapshot(options)).available;

  rawModels = async (options?: CatalogFetchOptions): Promise<PiRpcModel[]> =>
    (await this.fetchSnapshot(options)).raw;

  close = async (): Promise<void> => {
    this.closed = true;
    this.primedDiscovery = null;
    this.stopController.abort();
    if (this.closingPromise) return this.closingPromise;
    this.current = null;
    const children = [...this.liveChildren];
    if (children.length === 0) return;
    this.closingPromise = Promise.all(
      children.map((child) => {
        child.kill();
        return child.waitForExit();
      }),
    ).then(() => undefined);
    return this.closingPromise;
  };

  private retireSlot(slot: CatalogChildSlot): void {
    if (this.current === slot) this.current = null;
    slot.child.kill();
  }

  private spawnSlot(
    localProvidersEnv: string | undefined,
    envOverrides: Record<string, string> | undefined,
    envSignature: string,
  ): CatalogChildSlot {
    const childEnv = buildCatalogChildEnv(localProvidersEnv, envOverrides);
    const modelsPath = resolveModelsJsonPath(this.cwd, childEnv);
    const modelsStamp = statFileStamp(modelsPath);

    let scope: CatalogScope | undefined;
    let resolveScope: (() => void) | undefined;

    const recordScope = (payload: Record<string, unknown>): void => {
      const ids = Array.isArray(payload["scopedModelIds"])
        ? payload["scopedModelIds"].filter(
            (id): id is string => typeof id === "string",
          )
        : [];
      scope = {
        scopedModelIds: ids,
        defaultModelId:
          typeof payload["defaultModelId"] === "string"
            ? payload["defaultModelId"]
            : undefined,
      };
    };

    const child = new PiRpcChild({
      cwd: this.cwd,
      env: childEnv,
      args: [
        "--mode",
        "rpc",
        "--no-session",
        "--extension",
        this.extensionPath,
      ],
      recordThreadId: null,
      onEvent: () => undefined,
      onChannelMessage: (message) => {
        if (message["kind"] === "model-scope") {
          recordScope(message);
          return;
        }
        if (
          message["kind"] === "reply" &&
          message["id"] === "catalog-model-scope" &&
          typeof message["result"] === "object" &&
          message["result"] !== null
        ) {
          recordScope(message["result"] as Record<string, unknown>);
          resolveScope?.();
          resolveScope = undefined;
        }
      },
      onExit: () => {
        this.liveChildren.delete(child);
        resolveScope?.();
        resolveScope = undefined;
      },
    });
    this.liveChildren.add(child);

    const ready = (async (): Promise<Record<string, unknown>> => {
      const budgetMs = piReadinessTimeoutMs();
      const stateData = await child
        .requestOk({ type: "get_state" }, budgetMs)
        .catch((error: unknown) => {
          if (error instanceof PiRpcRequestTimeoutError) {
            throw formatPiStartupTimeoutError(budgetMs, child.recentStderr);
          }
          throw error;
        });

      if (!child.exited && !this.closed) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, MODEL_SCOPE_TIMEOUT_MS);
          timer.unref?.();
          resolveScope = () => {
            clearTimeout(timer);
            done();
          };
          child.sendChannel({
            kind: "request",
            id: "catalog-model-scope",
            method: "model-scope",
          });
        });
      }
      return typeof stateData === "object" && stateData !== null
        ? (stateData as Record<string, unknown>)
        : {};
    })();

    const slot: CatalogChildSlot = {
      child,
      ready,
      modelsPath,
      modelsStamp,
      localProvidersEnv,
      envSignature,
      getScope: () => scope,
    };
    ready.catch((error: unknown) => {
      if (!(error instanceof PiRpcChildExitedError)) {
        this.retireSlot(slot);
      }
    });
    return slot;
  }

  private ensureActiveSlot(params: {
    localProvidersEnv: string | undefined;
    envOverrides: Record<string, string> | undefined;
    envSignature: string;
    fresh: boolean;
  }): CatalogChildSlot {
    if (this.closed) throw new Error("Pi model catalog is closed");
    if (this.current !== null && !this.current.child.exited) {
      const stamp = statFileStamp(this.current.modelsPath);
      const stale =
        params.fresh ||
        (stamp !== null && stamp !== this.current.modelsStamp) ||
        this.current.localProvidersEnv !== params.localProvidersEnv ||
        this.current.envSignature !== params.envSignature;
      if (stale) this.retireSlot(this.current);
    }
    if (this.current === null || this.current.child.exited) {
      this.current = this.spawnSlot(
        params.localProvidersEnv,
        params.envOverrides,
        params.envSignature,
      );
    }
    return this.current;
  }

  private async queryAvailableModels(
    slot: CatalogChildSlot,
  ): Promise<PiRpcModel[]> {
    await slot.ready;
    let reply: { models?: unknown[] } | undefined;
    try {
      reply = (await slot.child.requestOk({
        type: "get_available_models",
      })) as { models?: unknown[] } | undefined;
    } catch (error) {
      if (!(error instanceof PiRpcChildExitedError)) {
        this.retireSlot(slot);
      }
      throw error;
    }

    if (!this.closed) this.markUsed();
    const models = (reply?.models ?? []).filter(
      (entry): entry is PiRpcModel =>
        typeof entry === "object" && entry !== null,
    );
    if (models.length === 0 && this.current === slot) {
      this.retireSlot(slot);
    }
    return models;
  }

  private async runWithSlot<T>(
    params: {
      localProvidersEnv: string | undefined;
      envOverrides?: Record<string, string>;
      envSignature: string;
      fresh: boolean;
    },
    execute: (slot: CatalogChildSlot) => Promise<T>,
    allowSingleSelfExitRetry: boolean,
  ): Promise<{ slot: CatalogChildSlot; value: T }> {
    let slot = this.ensureActiveSlot({
      localProvidersEnv: params.localProvidersEnv,
      envOverrides: params.envOverrides,
      envSignature: params.envSignature,
      fresh: params.fresh,
    });
    let generationRetries = 0;
    let lockRetries = 0;

    for (;;) {
      try {
        return { slot, value: await execute(slot) };
      } catch (error) {
        if (this.closed) throw new Error("Pi model catalog is closed");
        const isExit = error instanceof PiRpcChildExitedError;
        if (!isExit) throw error;

        if (
          isPiLockContention(error.message) &&
          lockRetries < TRANSIENT_RETRY_LIMIT
        ) {
          lockRetries += 1;
          this.retireSlot(slot);
          await sleepJitteredRetry(this.stopController.signal);
          slot = this.ensureActiveSlot({
            localProvidersEnv: params.localProvidersEnv,
            envOverrides: params.envOverrides,
            envSignature: params.envSignature,
            fresh: false,
          });
          continue;
        }

        const canRetryOwn = allowSingleSelfExitRetry && generationRetries === 0;
        if (
          generationRetries >= MAX_GENERATION_RETRIES ||
          (this.current === slot && !canRetryOwn)
        ) {
          throw error;
        }
        generationRetries += 1;
        slot = this.ensureActiveSlot({
          localProvidersEnv: params.localProvidersEnv,
          envOverrides: params.envOverrides,
          envSignature: params.envSignature,
          fresh: false,
        });
      }
    }
  }
}

interface PoolEntry {
  readonly worker: PiCatalogWorker;
  readonly promise: Promise<PiCatalog>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const catalogPool = new Map<string, PoolEntry>();

function readIdleTimeoutMs(): number {
  const configured = Number(process.env.ROOM_PI_CATALOG_IDLE_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_CATALOG_IDLE_MS;
}

function scheduleIdleEviction(key: string): void {
  const entry = catalogPool.get(key);
  if (!entry) return;
  if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    if (catalogPool.get(key) !== entry) return;
    catalogPool.delete(key);
    void entry.worker.close().catch(() => undefined);
  }, readIdleTimeoutMs());
  entry.idleTimer.unref?.();
}

export function peekPiCatalog(cwd: string): Promise<PiCatalog> | null {
  return catalogPool.get(resolve(cwd))?.promise ?? null;
}

export function getPiCatalog(
  cwd: string,
  extensionPath: string,
  envOverrides?: Record<string, string>,
): Promise<PiCatalog> {
  const key = resolve(cwd);
  const existing = catalogPool.get(key);
  if (existing) return existing.promise;

  const worker = new PiCatalogWorker(key, extensionPath, () =>
    scheduleIdleEviction(key),
  );
  const promise = worker
    .init(envOverrides)
    .then((): PiCatalog => worker)
    .catch((error: unknown) => {
      const current = catalogPool.get(key);
      if (current?.promise === promise) {
        if (current.idleTimer !== null) clearTimeout(current.idleTimer);
        catalogPool.delete(key);
      }
      throw error;
    });

  catalogPool.set(key, { worker, promise, idleTimer: null });
  return promise;
}

export async function closeAllPiCatalogs(): Promise<void> {
  const entries = [...catalogPool.values()];
  catalogPool.clear();
  for (const entry of entries) {
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
  }
  await Promise.all(
    entries.map((entry) => entry.worker.close().catch(() => undefined)),
  );
}
