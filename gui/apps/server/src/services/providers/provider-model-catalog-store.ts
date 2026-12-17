import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  deleteStoredProviderModelCatalogsForHost,
  getHost,
  getStoredProviderModelCatalog,
  replaceStoredProviderModelCatalog,
  type ProviderModelCatalogRowKey,
} from "@cloudroom/db";
import {
  availableModelSchema,
  followModel,
  providerModelCatalogDependsOnWorkspace,
  type AvailableModel,
  type ProviderInfo,
} from "@cloudroom/domain";
import type { HostDaemonBridgeLaunch } from "@cloudroom/host-daemon-contract";
import type { SystemExecutionOptionsModelLoadErrorCode } from "@cloudroom/server-contract";
import { z } from "zod";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import { scrub } from "../cloudroom/setup-telemetry.js";
import type { WorkSessionDeps } from "../../types.js";
import {
  callHostOnlineRpc,
  hostUnavailableReason,
  isHostUnavailableApiError,
} from "../hosts/online-rpc.js";
import { providerLoginEnv } from "../hosts/host-environment.js";
import { readPrimaryHostIdFromDataDir } from "../hosts/primary-host.js";
import {
  expectedFallbackErrorLogFields,
  runtimeErrorLogFields,
} from "../lib/error-log-fields.js";
import {
  requireBridgeLaunchForProviderId,
  resolveBridgeLaunchForProviderId,
} from "../system/provider-bridge-launch.js";

export const PROVIDER_MODEL_CATALOG_PUSH_COALESCE_MS = 250;
export const PROVIDER_MODEL_CATALOG_MEMORY_ENTRY_LIMIT = 256;
const FRESH_MS = 10 * 60_000;
// Pi lists this computer's local servers (Ollama, llama.cpp...), which can switch models at any time (#3978).
const LOCAL_SERVERS_FRESH_MS = 5_000;
const EMPTY_FRESH_MS = 60_000;
const VALIDATION_MIN_AGE_MS = 60_000;
const FAILURE_TTL_MS = 30_000;
const PREWARM_MIN_AGE_MS = 4 * 60 * 60_000;
const WORKSPACE_ROW_RETENTION_MS = 7 * 24 * 60 * 60_000;

type ProviderModelCatalogFailureCode = Exclude<
  SystemExecutionOptionsModelLoadErrorCode,
  "provider_unavailable"
>;
type HostUnavailable = NonNullable<ReturnType<typeof hostUnavailableReason>>;

export type ProviderModelCatalogAccess =
  | { kind: "picker"; omitProviderLoginEnv?: boolean }
  | { kind: "restart" }
  | {
      kind: "validation";
      requiredModel: string | null;
      failOnUnverifiedRefresh?: boolean;
    };

type ProviderModelCatalogReadResult =
  | {
      kind: "catalog";
      models: AvailableModel[];
      selectedOnlyModels: AvailableModel[];
    }
  | {
      kind: "error";
      code: ProviderModelCatalogFailureCode;
      updateHint?: string;
      detail?: string;
      hostUnavailable?: HostUnavailable;
    };

export interface ProviderModelCatalogStore {
  read(
    deps: WorkSessionDeps,
    args: {
      hostId: string;
      provider: ProviderInfo;
      cwd: string | null;
      access: ProviderModelCatalogAccess;
    },
  ): Promise<ProviderModelCatalogReadResult>;
  refreshForPrewarm(
    deps: WorkSessionDeps,
    args: { hostId: string; provider: ProviderInfo },
  ): Promise<void>;
  /**
   * Lists the host's models again after the account refused `model` (#2009), unless they no longer offer it.
   * `fresh` (an ACP agent's refusal, #1236) lists the thread's folder at once, past the agent bridge's cache.
   */
  refreshRefusedModel(
    deps: WorkSessionDeps,
    args: {
      hostId: string;
      provider: ProviderInfo;
      model: string | null;
      cwd?: string | null;
      fresh?: boolean;
    },
  ): Promise<void>;
  /** Models this host last listed, even under an older fingerprint (#1399). */
  lastListedModels(
    deps: WorkSessionDeps,
    args: { hostId: string; provider: ProviderInfo; cwd: string | null },
  ): AvailableModel[];
  /** Synchronously looks up one known model from the in-memory catalog (including selected-only and ephemeral hosts), loading SQLite once on cold miss. */
  findKnownModel(
    deps: Pick<WorkSessionDeps, "db">,
    args: {
      hostId: string;
      provider: ProviderInfo;
      cwd: string | null;
      model: string;
    },
  ): AvailableModel | undefined;
  markProviderStale(hostId: string, providerId: string): void;
  markAllStale(): void;
  forgetHost(deps: WorkSessionDeps, hostId: string): void;
}

interface CatalogGood {
  fingerprint: string;
  models: AvailableModel[];
  selectedOnlyModels: AvailableModel[];
  modelsJson: string;
  selectedOnlyModelsJson: string;
  fetchedAt: number;
}

interface CatalogFailure {
  fingerprint: string;
  code: ProviderModelCatalogFailureCode;
  /** The agent's own update steps when it says its CLI is out of date (`cli_outdated`, #3177). */
  updateHint?: string;
  /** The host's scrubbed error for `failed` or `timeout`, so a broken CLI isn't read as signed out (#3519). */
  detail?: string;
  failedAt: number;
}

interface CatalogRefresh {
  fingerprint: string;
  sessionId: string | null;
  startedAt: number;
  markedStale: boolean;
  restart: boolean;
  fresh: boolean;
  /** An empty listing keeps the models already listed: a busy local server can answer too late to be listed (#3978). */
  keepNonEmpty: boolean;
  /** Resolves to the machine's state when it was offline or suspended: told to those waiting, never cached (#3519). */
  promise: Promise<HostUnavailable | null>;
}

interface CatalogEntry {
  key: ProviderModelCatalogRowKey;
  good: CatalogGood | null;
  failure: CatalogFailure | null;
  refresh: CatalogRefresh | null;
  /** `CatalogLogin.id` it was last read with. */
  login?: string;
  /** Machine-originated lookup with `env: {}`: stays in memory only, never writes SQLite or notifies the owner picker. */
  readonly machineOnly?: true;
  /**
   * Refused models a listing still offered, as when the thread's account isn't the login Codex lists with (#2009).
   * They stay offered, but never as the default (#4366).
   */
  refused: Set<string>;
}

type RefreshSettlement =
  | {
      ok: true;
      models: AvailableModel[];
      selectedOnlyModels: AvailableModel[];
      signedOut?: boolean;
    }
  | { ok: false; error: unknown };

type CatalogDecision =
  | {
      kind: "serve";
      result: ProviderModelCatalogReadResult;
      backgroundRefresh: boolean;
    }
  | { kind: "wait"; keepNonEmpty?: boolean };

const storedModelListSchema = z.array(availableModelSchema);

export function toProviderModelCatalogFailureCode(
  error: ApiError,
): ProviderModelCatalogFailureCode {
  switch (error.body.code) {
    case "command_timeout":
      return "timeout";
    case "missing_executable":
      return "missing_executable";
    case "auth_required":
      return "auth_required";
    default:
      return "failed";
  }
}

function errorResult(
  failure: CatalogFailure | null,
  hostUnavailable: HostUnavailable | null = null,
): ProviderModelCatalogReadResult {
  if (hostUnavailable !== null) {
    return { kind: "error", code: "failed", hostUnavailable };
  }
  return {
    kind: "error",
    code: failure?.code ?? "failed",
    ...(failure?.updateHint === undefined
      ? {}
      : { updateHint: failure.updateHint }),
    ...(failure?.detail === undefined ? {} : { detail: failure.detail }),
  };
}

function localCodexAuthMtimeMs(
  deps: Pick<WorkSessionDeps, "config">,
  hostId: string,
  providerId: string,
): number | null {
  if (
    providerId !== "codex" ||
    readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) !== hostId
  ) {
    return null;
  }
  try {
    return statSync(
      join(
        process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"),
        "auth.json",
      ),
    ).mtimeMs;
  } catch {
    return null;
  }
}

interface CatalogLogin {
  env: Record<string, string>;
  /** Changes when the login does: Codex signs in to a file, other agents get theirs as `env`. */
  id: string;
}

function catalogLoginId(
  codexAuthMtimeMs: number | null,
  env: Record<string, string>,
): string {
  return createHash("sha256")
    .update(JSON.stringify([codexAuthMtimeMs, env]))
    .digest("hex");
}

const EMPTY_CATALOG_LOGIN: CatalogLogin = {
  env: {},
  id: catalogLoginId(null, {}),
};

/** The login this provider's threads run on, so its list offers what they can use. */
async function catalogLogin(
  deps: WorkSessionDeps,
  hostId: string,
  providerId: string,
): Promise<CatalogLogin> {
  // A login that can't be prepared fails the turn with its reason; here the machine's own answers.
  const env = await providerLoginEnv(deps, { hostId, providerId }).catch(
    () => ({}),
  );
  const id = catalogLoginId(localCodexAuthMtimeMs(deps, hostId, providerId), env);
  return { env, id };
}

function catalogFingerprint(
  providerId: string,
  bridgeLaunch: HostDaemonBridgeLaunch,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        providerId,
        bridgeLaunch.pluginId,
        bridgeLaunch.source,
        bridgeLaunch.providerOptions,
        bridgeLaunch.envPassthrough,
      ]),
    )
    .digest("hex");
}

function parseStoredModels(json: string): AvailableModel[] | null {
  try {
    const parsed = storedModelListSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function catalogKey(args: {
  hostId: string;
  provider: ProviderInfo;
  cwd: string | null;
}): ProviderModelCatalogRowKey {
  return {
    hostId: args.hostId,
    providerId: args.provider.id,
    scopeKey:
      args.cwd !== null &&
      providerModelCatalogDependsOnWorkspace(
        args.provider.capabilities.modelCatalogScope,
      )
        ? args.cwd
        : "",
  };
}

function currentState(entry: CatalogEntry, fingerprint: string) {
  const good = entry.good?.fingerprint === fingerprint ? entry.good : null;
  const failure =
    entry.failure?.fingerprint === fingerprint ? entry.failure : null;
  const servable =
    failure === null || failure.code === "timeout" || failure.code === "failed"
      ? good
      : null;
  return { good, failure, servable };
}

function pickerView(entry: CatalogEntry, fingerprint: string): string {
  const { failure, servable } = currentState(entry, fingerprint);
  if (servable !== null) {
    return `catalog:${servable.modelsJson}\0${servable.selectedOnlyModelsJson}`;
  }
  return failure === null
    ? "none"
    : `error:${failure.code}\0${failure.updateHint ?? ""}\0${failure.detail ?? ""}`;
}

function isPlaceholderOnlyCatalog(
  models: readonly AvailableModel[],
  selectedOnlyModels: readonly AvailableModel[],
): boolean {
  return (
    selectedOnlyModels.length === 0 &&
    models.length > 0 &&
    models.every((entry) => entry.model === "acp-default")
  );
}

function hasRealModels(
  models: readonly AvailableModel[],
  selectedOnlyModels: readonly AvailableModel[],
): boolean {
  return [...models, ...selectedOnlyModels].some(
    (entry) => entry.model !== "acp-default",
  );
}

function lacksRequiredModel(
  good: CatalogGood,
  requiredModel: string | null,
): boolean {
  if (requiredModel === null) {
    return good.models.length === 0;
  }
  return ![...good.models, ...good.selectedOnlyModels].some(
    (entry) => entry.model === requiredModel,
  );
}

function needsValidationRefresh(
  providerId: string,
  servable: CatalogGood,
  requiredModel: string | null,
  now: number,
): boolean {
  if (
    requiredModel !== null &&
    (providerId === "codex" || providerId === "acp-antigravity") &&
    /^[a-z]+$/u.test(requiredModel)
  ) {
    if (servable.fetchedAt === 0) return true;
    return (
      now - servable.fetchedAt >= VALIDATION_MIN_AGE_MS &&
      followModel(
        requiredModel,
        servable.models.map((entry) => entry.model),
      ) === requiredModel
    );
  }
  return (
    now - servable.fetchedAt >= VALIDATION_MIN_AGE_MS &&
    lacksRequiredModel(servable, requiredModel)
  );
}

/** A model an account refused isn't the default: the first one no account refused is (#4366). */
function withoutRefusedDefault(
  models: AvailableModel[],
  refused: ReadonlySet<string>,
): AvailableModel[] {
  if (!models.some((model) => model.isDefault && refused.has(model.model))) {
    return models;
  }
  const next = models.find((model) => !refused.has(model.model));
  return models.map((model) =>
    model.isDefault || model === next
      ? { ...model, isDefault: model === next }
      : model,
  );
}

function evaluate(
  entry: CatalogEntry,
  fingerprint: string,
  access: ProviderModelCatalogAccess,
  now: number,
  refreshed: boolean,
  listsLocalServers: boolean,
  hostUnavailable: HostUnavailable | null,
): CatalogDecision {
  const { failure, servable } = currentState(entry, fingerprint);
  const active = failure !== null && now - failure.failedAt < FAILURE_TTL_MS;
  if (servable !== null) {
    const age = now - servable.fetchedAt;
    if (
      listsLocalServers &&
      !refreshed &&
      !active &&
      age >= LOCAL_SERVERS_FRESH_MS
    ) {
      // Until the usual refresh is due, servers that all look gone keep their list; then it shows as on any refresh.
      return { kind: "wait", keepNonEmpty: age < FRESH_MS };
    }
    if (
      access.kind === "validation" &&
      needsValidationRefresh(
        entry.key.providerId,
        servable,
        access.requiredModel,
        now,
      )
    ) {
      if (!refreshed && !active) {
        return { kind: "wait" };
      }
      if (
        access.failOnUnverifiedRefresh &&
        ((refreshed && (failure !== null || hostUnavailable !== null)) ||
          active)
      ) {
        return {
          kind: "serve",
          result: errorResult(failure, hostUnavailable),
          backgroundRefresh: false,
        };
      }
    }
    return {
      kind: "serve",
      result: {
        kind: "catalog",
        models: withoutRefusedDefault(servable.models, entry.refused),
        selectedOnlyModels: servable.selectedOnlyModels,
      },
      backgroundRefresh:
        !refreshed &&
        !active &&
        age >=
          (servable.models.length === 0 ||
          isPlaceholderOnlyCatalog(
            servable.models,
            servable.selectedOnlyModels,
          )
            ? EMPTY_FRESH_MS
            : FRESH_MS),
    };
  }
  if (refreshed) {
    return {
      kind: "serve",
      result: errorResult(failure),
      backgroundRefresh: false,
    };
  }
  if (access.kind === "validation" || failure === null) {
    return { kind: "wait" };
  }
  if (active || failure.code === "timeout") {
    return {
      kind: "serve",
      result: errorResult(failure),
      backgroundRefresh: !active,
    };
  }
  return { kind: "wait" };
}

function markStale(entry: CatalogEntry): void {
  entry.failure = null;
  entry.refused.clear();
  if (entry.good !== null) {
    entry.good.fetchedAt = 0;
  }
  if (entry.refresh !== null) {
    entry.refresh.markedStale = true;
  }
}

export function createProviderModelCatalogStore(options: {
  now: () => number;
  pushCoalesceMs: number;
  memoryEntryLimit: number;
}): ProviderModelCatalogStore {
  const entries = new Map<string, CatalogEntry>();
  const machineEntries = new Map<string, CatalogEntry>();
  const pendingPushByHost = new Map<string, ReturnType<typeof setTimeout>>();
  const startedAt = options.now();

  function loadStoredGood(
    deps: Pick<WorkSessionDeps, "db">,
    key: ProviderModelCatalogRowKey,
  ): CatalogGood | null {
    const row = getStoredProviderModelCatalog(deps.db, key);
    if (row === null) {
      return null;
    }
    const models = parseStoredModels(row.modelsJson);
    const selectedOnlyModels = parseStoredModels(row.selectedOnlyModelsJson);
    if (models === null || selectedOnlyModels === null) {
      return null;
    }
    return {
      fingerprint: row.fingerprint,
      models,
      selectedOnlyModels,
      modelsJson: row.modelsJson,
      selectedOnlyModelsJson: row.selectedOnlyModelsJson,
      fetchedAt: row.fetchedAt < startedAt ? 0 : row.fetchedAt,
    };
  }

  function findInGood(
    good: CatalogGood | null,
    modelId: string,
  ): AvailableModel | undefined {
    if (good === null) return undefined;
    return (
      good.models.find((candidate) => candidate.model === modelId) ??
      good.selectedOnlyModels.find((candidate) => candidate.model === modelId)
    );
  }

  /** The entry for `key`. Read with another login than last time, its list is due again. */
  function loadEntryForLogin(
    deps: Pick<WorkSessionDeps, "db">,
    key: ProviderModelCatalogRowKey,
    login: CatalogLogin,
  ): CatalogEntry {
    const entry = loadEntry(deps, key);
    if (entry.login !== undefined && entry.login !== login.id) {
      markStale(entry);
      entry.refresh = null;
    }
    entry.login = login.id;
    return entry;
  }

  function loadEntry(
    deps: Pick<WorkSessionDeps, "db">,
    key: ProviderModelCatalogRowKey,
    { machineOnly = false } = {},
  ): CatalogEntry {
    const store = machineOnly ? machineEntries : entries;
    const mapKey = JSON.stringify([key.hostId, key.providerId, key.scopeKey]);
    const existing = store.get(mapKey);
    if (existing !== undefined) {
      store.delete(mapKey);
      store.set(mapKey, existing);
      return existing;
    }
    const entry: CatalogEntry = {
      key,
      good: machineOnly ? null : loadStoredGood(deps, key),
      failure: null,
      refresh: null,
      ...(machineOnly ? { machineOnly: true as const } : {}),
      refused: new Set(),
    };
    store.set(mapKey, entry);
    for (const [victimKey, victim] of store) {
      if (store.size <= options.memoryEntryLimit) {
        break;
      }
      if (victim !== entry && victim.refresh === null) {
        store.delete(victimKey);
      }
    }
    return entry;
  }

  /** Reuses a fresh owner catalog only when it is known to have been listed with `env: {}` (no owner login override). */
  function reuseFreshOwnerCatalogWithoutLogin(
    key: ProviderModelCatalogRowKey,
    fingerprint: string,
    now: number,
  ): ProviderModelCatalogReadResult | null {
    const mapKey = JSON.stringify([key.hostId, key.providerId, key.scopeKey]);
    const ownerEntry = entries.get(mapKey);
    if (ownerEntry === undefined || ownerEntry.login !== EMPTY_CATALOG_LOGIN.id) {
      return null;
    }
    const { failure, servable } = currentState(ownerEntry, fingerprint);
    if (servable === null) return null;
    if (failure !== null && now - failure.failedAt < FAILURE_TTL_MS) {
      return null;
    }
    const freshMs =
      servable.models.length === 0 ||
      isPlaceholderOnlyCatalog(servable.models, servable.selectedOnlyModels)
        ? EMPTY_FRESH_MS
        : FRESH_MS;
    if (now - servable.fetchedAt >= freshMs) return null;
    return {
      kind: "catalog",
      models: withoutRefusedDefault(servable.models, ownerEntry.refused),
      selectedOnlyModels: servable.selectedOnlyModels,
    };
  }

  function schedulePush(deps: WorkSessionDeps, hostId: string): void {
    if (pendingPushByHost.has(hostId)) {
      return;
    }
    const timer = setTimeout(() => {
      pendingPushByHost.delete(hostId);
      deps.hub.notifyHost(hostId, ["provider-model-catalog-changed"]);
    }, options.pushCoalesceMs);
    timer.unref?.();
    pendingPushByHost.set(hostId, timer);
  }

  function markProviderEntriesStale(
    hostId: string,
    providerId: string,
    except: CatalogEntry | null,
  ): boolean {
    let marked = false;
    for (const entry of entries.values()) {
      if (
        entry !== except &&
        entry.key.hostId === hostId &&
        entry.key.providerId === providerId
      ) {
        markStale(entry);
        marked = true;
      }
    }
    for (const entry of machineEntries.values()) {
      if (
        entry !== except &&
        entry.key.hostId === hostId &&
        entry.key.providerId === providerId
      ) {
        markStale(entry);
      }
    }
    return marked;
  }

  function persistGood(
    deps: WorkSessionDeps,
    key: ProviderModelCatalogRowKey,
    good: CatalogGood,
  ): void {
    try {
      const host = getHost(deps.db, key.hostId);
      if (
        host === null ||
        host.destroyedAt !== null ||
        host.type === "ephemeral"
      ) {
        return;
      }
      replaceStoredProviderModelCatalog(deps.db, {
        row: {
          ...key,
          fingerprint: good.fingerprint,
          modelsJson: good.modelsJson,
          selectedOnlyModelsJson: good.selectedOnlyModelsJson,
          fetchedAt: good.fetchedAt,
        },
        pruneWorkspaceRowsFetchedBefore:
          key.scopeKey === ""
            ? null
            : good.fetchedAt - WORKSPACE_ROW_RETENTION_MS,
      });
    } catch (error) {
      deps.logger.warn(
        {
          hostId: key.hostId,
          providerId: key.providerId,
          ...runtimeErrorLogFields(deps.config, error),
        },
        "Failed to persist provider model catalog",
      );
    }
  }

  function settle(
    deps: WorkSessionDeps,
    entry: CatalogEntry,
    refresh: CatalogRefresh,
    settlement: RefreshSettlement,
  ): HostUnavailable | null | Promise<HostUnavailable | null> {
    const { hostId, providerId, scopeKey } = entry.key;
    const now = options.now();
    const log = (
      level: "info" | "warn" | "error",
      fields: Record<string, unknown>,
    ): void => {
      deps.logger[level](
        {
          hostId,
          providerId,
          scope: scopeKey === "" ? "host" : "workspace",
          durationMs: now - refresh.startedAt,
          ...fields,
        },
        "Provider model catalog refresh settled",
      );
    };
    if (entry.refresh !== refresh) {
      log("info", { outcome: "superseded", changed: false });
      return entry.refresh?.promise ?? null;
    }
    entry.refresh = null;
    if (
      settlement.ok &&
      refresh.keepNonEmpty &&
      settlement.models.length === 0 &&
      (currentState(entry, refresh.fingerprint).good?.models.length ?? 0) > 0
    ) {
      log("info", { outcome: "empty_kept", changed: false });
      return null;
    }
    const { good: existingGood, failure: existingFailure } = currentState(
      entry,
      refresh.fingerprint,
    );
    if (
      settlement.ok &&
      isPlaceholderOnlyCatalog(
        settlement.models,
        settlement.selectedOnlyModels,
      ) &&
      existingGood !== null &&
      hasRealModels(existingGood.models, existingGood.selectedOnlyModels)
    ) {
      entry.failure =
        existingFailure !== null &&
        existingFailure.code !== "failed" &&
        existingFailure.code !== "timeout"
          ? {
              ...existingFailure,
              failedAt: now,
            }
          : {
              fingerprint: refresh.fingerprint,
              code: "failed",
              failedAt: now,
            };
      log("warn", { outcome: "placeholder_kept", changed: false });
      return null;
    }
    const before = pickerView(entry, refresh.fingerprint);
    let level: "info" | "warn" | "error" = "info";
    let fields: Record<string, unknown>;
    if (settlement.ok) {
      // A signed-out list lacks the plan's models: it never replaces one, and is due again within a minute.
      const { models, selectedOnlyModels } =
        (settlement.signedOut && existingGood) || settlement;
      const fetchedAt = settlement.signedOut
        ? now - FRESH_MS + EMPTY_FRESH_MS
        : now;
      entry.good = {
        fingerprint: refresh.fingerprint,
        models,
        selectedOnlyModels,
        modelsJson: JSON.stringify(models),
        selectedOnlyModelsJson: JSON.stringify(selectedOnlyModels),
        fetchedAt: refresh.markedStale ? 0 : fetchedAt,
      };
      entry.failure = null;
      for (const model of entry.refused) {
        if (lacksRequiredModel(entry.good, model)) entry.refused.delete(model);
      }
      if (!entry.machineOnly) {
        persistGood(deps, entry.key, entry.good);
      }
      fields = {
        outcome: settlement.signedOut ? "signed_out" : "success",
        modelCount: models.length + selectedOnlyModels.length,
      };
    } else {
      const { error } = settlement;
      const errorFields =
        error instanceof ApiError
          ? expectedFallbackErrorLogFields(error)
          : runtimeErrorLogFields(deps.config, error);
      if (
        isHostUnavailableApiError(error) ||
        refresh.sessionId !== deps.hub.getDaemonSessionIdForHost(hostId)
      ) {
        log("info", {
          outcome: "host_unavailable",
          changed: false,
          ...errorFields,
        });
        return hostUnavailableReason(error);
      }
      const code =
        error instanceof ApiError &&
        (error.status === 502 || error.status === 504)
          ? toProviderModelCatalogFailureCode(error)
          : null;
      // The host's own error (502) says what failed, e.g. a broken shim, not a sign-out (#3519); a 504 is our timeout text.
      const detail =
        error instanceof ApiError &&
        error.status === 502 &&
        (code === "failed" || code === "timeout")
          ? scrub(error.body.message)
          : null;
      entry.failure = {
        fingerprint: refresh.fingerprint,
        code: code ?? "failed",
        ...(error instanceof ApiError &&
        error.status === 502 &&
        error.body.code === "cli_outdated" &&
        error.body.message !== ""
          ? { updateHint: error.body.message }
          : detail === null
            ? {}
            : { detail }),
        failedAt: now,
      };
      level = code === null ? "error" : "warn";
      fields = { outcome: code ?? "failed", ...errorFields };
    }
    const changed = before !== pickerView(entry, refresh.fingerprint);
    if (changed && !entry.machineOnly) {
      schedulePush(deps, hostId);
    }
    log(level, { ...fields, changed });
    return null;
  }

  function startRefresh(
    deps: WorkSessionDeps,
    entry: CatalogEntry,
    fingerprint: string,
    bridgeLaunch: HostDaemonBridgeLaunch,
    login: CatalogLogin,
    { restart = false, fresh = false, keepNonEmpty = false } = {},
  ): Promise<HostUnavailable | null> {
    const { hostId, providerId, scopeKey } = entry.key;
    const refresh: CatalogRefresh = {
      fingerprint,
      sessionId: deps.hub.getDaemonSessionIdForHost(hostId),
      startedAt: options.now(),
      markedStale: false,
      restart,
      fresh,
      keepNonEmpty,
      promise: Promise.resolve(null),
    };
    entry.refresh = refresh;
    refresh.promise = callHostOnlineRpc(deps, {
      hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: {
        type: "provider.list_models",
        providerId,
        ...(scopeKey === "" ? {} : { cwd: scopeKey }),
        ...(restart ? { restart: true } : {}),
        ...(fresh ? { fresh: true } : {}),
        env: login.env,
        bridgeLaunch,
      },
    }).then(
      (result) =>
        settle(deps, entry, refresh, {
          ok: true,
          models: result.models,
          selectedOnlyModels: result.selectedOnlyModels,
          signedOut: result.signedOut,
        }),
      (error: unknown) => settle(deps, entry, refresh, { ok: false, error }),
    );
    return refresh.promise;
  }

  function joinOrStartRefresh(
    deps: WorkSessionDeps,
    entry: CatalogEntry,
    fingerprint: string,
    bridgeLaunch: HostDaemonBridgeLaunch,
    login: CatalogLogin,
    keepNonEmpty = false,
  ): Promise<HostUnavailable | null> {
    return entry.refresh?.fingerprint === fingerprint
      ? entry.refresh.promise
      : startRefresh(deps, entry, fingerprint, bridgeLaunch, login, {
          keepNonEmpty,
        });
  }

  return {
    async read(deps, args) {
      const bridgeLaunch = requireBridgeLaunchForProviderId(
        deps,
        args.provider.id,
      );
      const fingerprint = catalogFingerprint(args.provider.id, bridgeLaunch);
      const omitLogin =
        args.access.kind === "picker" &&
        args.access.omitProviderLoginEnv === true;
      const key = catalogKey(args);
      if (omitLogin) {
        const reused = reuseFreshOwnerCatalogWithoutLogin(
          key,
          fingerprint,
          options.now(),
        );
        if (reused !== null) {
          return reused;
        }
      }
      const login = omitLogin
        ? EMPTY_CATALOG_LOGIN
        : await catalogLogin(deps, args.hostId, args.provider.id);
      const entry = omitLogin
        ? loadEntry(deps, key, { machineOnly: true })
        : loadEntryForLogin(deps, key, login);
      if (args.access.kind === "restart") {
        const previousGood = entry.good;
        const hostUnavailable = await (entry.refresh?.restart &&
        entry.refresh.fingerprint === fingerprint
          ? entry.refresh.promise
          : startRefresh(deps, entry, fingerprint, bridgeLaunch, login, {
              restart: true,
            }));
        if (
          entry.failure ||
          !entry.good ||
          entry.good === previousGood ||
          entry.good.fingerprint !== fingerprint
        ) {
          return errorResult(entry.failure, hostUnavailable);
        }
        if (
          markProviderEntriesStale(
            entry.key.hostId,
            entry.key.providerId,
            entry,
          )
        ) {
          schedulePush(deps, entry.key.hostId);
        }
        return {
          kind: "catalog",
          models: withoutRefusedDefault(entry.good.models, entry.refused),
          selectedOnlyModels: entry.good.selectedOnlyModels,
        };
      }
      // A model list read (picker, `provider models`) of Pi here lists again, so a local model switch shows (#3978).
      // Thread starts, other hosts and other providers keep the cached list.
      const listsLocalServers =
        !omitLogin &&
        args.access.kind === "picker" &&
        args.provider.id === "pi" &&
        readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) ===
          args.hostId;
      let hostUnavailable: HostUnavailable | null = null;
      for (let refreshed = false; ; refreshed = true) {
        const decision = evaluate(
          entry,
          fingerprint,
          args.access,
          options.now(),
          refreshed,
          listsLocalServers,
          hostUnavailable,
        );
        if (decision.kind === "serve") {
          if (decision.backgroundRefresh) {
            void joinOrStartRefresh(
              deps,
              entry,
              fingerprint,
              bridgeLaunch,
              login,
            );
          }
          // A machine that went offline while listing says so, not that its CLI failed (#3519).
          return decision.result.kind === "error" && hostUnavailable !== null
            ? errorResult(null, hostUnavailable)
            : decision.result;
        }
        hostUnavailable = await joinOrStartRefresh(
          deps,
          entry,
          fingerprint,
          bridgeLaunch,
          login,
          decision.keepNonEmpty,
        );
      }
    },

    async refreshForPrewarm(deps, args) {
      const bridgeLaunch = resolveBridgeLaunchForProviderId(
        deps,
        args.provider.id,
      );
      if (bridgeLaunch === null) {
        return;
      }
      const fingerprint = catalogFingerprint(args.provider.id, bridgeLaunch);
      const login = await catalogLogin(deps, args.hostId, args.provider.id);
      // Another machine gets a login only once the user opens its picker or runs a thread there.
      if (
        Object.keys(login.env).length > 0 &&
        readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) !==
          args.hostId
      ) {
        return;
      }
      const entry = loadEntryForLogin(
        deps,
        { hostId: args.hostId, providerId: args.provider.id, scopeKey: "" },
        login,
      );
      if (entry.refresh?.fingerprint === fingerprint) {
        return;
      }
      const { good, failure } = currentState(entry, fingerprint);
      const lastAttemptAt = Math.max(
        good?.fetchedAt ?? Number.NEGATIVE_INFINITY,
        failure?.failedAt ?? Number.NEGATIVE_INFINITY,
      );
      if (options.now() - lastAttemptAt < PREWARM_MIN_AGE_MS) {
        return;
      }
      await startRefresh(deps, entry, fingerprint, bridgeLaunch, login);
    },

    async refreshRefusedModel(deps, args) {
      const bridgeLaunch = resolveBridgeLaunchForProviderId(
        deps,
        args.provider.id,
      );
      if (bridgeLaunch === null) {
        return;
      }
      const fingerprint = catalogFingerprint(args.provider.id, bridgeLaunch);
      const login = await catalogLogin(deps, args.hostId, args.provider.id);
      const entry = loadEntryForLogin(
        deps,
        catalogKey({ ...args, cwd: args.cwd ?? null }),
        login,
      );
      const { model, fresh = false } = args;
      // One listing at a time; its result stays fresh. A fresh one only joins another fresh one.
      const running =
        entry.refresh?.fingerprint === fingerprint &&
        (!fresh || entry.refresh.fresh)
          ? entry.refresh.promise
          : null;
      let answered = false;
      if (running === null) {
        const { good, failure } = currentState(entry, fingerprint);
        const now = options.now();
        // A failed listing keeps its backoff. A recent listing (unless fresh), one that dropped the model, or one
        // that still offered it after a refusal answers until it's older than FRESH_MS.
        answered =
          (failure !== null && now - failure.failedAt < FAILURE_TTL_MS) ||
          (good !== null &&
            ((!fresh && now - good.fetchedAt < VALIDATION_MIN_AGE_MS) ||
              (model !== null &&
                (lacksRequiredModel(good, model) ||
                  (now - good.fetchedAt < FRESH_MS &&
                    entry.refused.has(model))))));
      }
      const before = entry.good;
      if (!answered) {
        await (running ??
          startRefresh(deps, entry, fingerprint, bridgeLaunch, login, {
            fresh,
          }));
      }
      const listed = currentState(entry, fingerprint).good;
      if (model === null || listed === null) return;
      if (!lacksRequiredModel(listed, model)) {
        // Still offered, as by a listing seconds old: the picker and new threads must stop defaulting to it (#4366).
        if (entry.refused.has(model)) return;
        entry.refused.add(model);
        if (listed.models.some((m) => m.isDefault && m.model === model)) {
          schedulePush(deps, args.hostId);
        }
      } else if (
        // The other folders' lists (a worktree, the new-thread picker) likely still offer it: list them on next read.
        listed !== before &&
        fresh &&
        markProviderEntriesStale(args.hostId, args.provider.id, entry)
      ) {
        schedulePush(deps, args.hostId);
      }
    },

    lastListedModels(deps, args) {
      const entry = loadEntry(deps, catalogKey(args));
      return withoutRefusedDefault(entry.good?.models ?? [], entry.refused);
    },

    findKnownModel(deps, args) {
      // A cold worktree catalog answers nothing, so effort keeps the provider's levels until it loads (#2692).
      return findInGood(loadEntry(deps, catalogKey(args)).good, args.model);
    },

    markProviderStale(hostId, providerId) {
      markProviderEntriesStale(hostId, providerId, null);
    },

    markAllStale() {
      for (const entry of entries.values()) {
        markStale(entry);
      }
      for (const entry of machineEntries.values()) {
        markStale(entry);
      }
    },

    forgetHost(deps, hostId) {
      for (const store of [entries, machineEntries]) {
        for (const [mapKey, entry] of store) {
          if (entry.key.hostId === hostId) {
            entry.refresh = null;
            store.delete(mapKey);
          }
        }
      }
      const timer = pendingPushByHost.get(hostId);
      if (timer !== undefined) {
        clearTimeout(timer);
        pendingPushByHost.delete(hostId);
      }
      deleteStoredProviderModelCatalogsForHost(deps.db, hostId);
    },
  };
}
