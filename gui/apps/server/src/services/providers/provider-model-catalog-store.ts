import { createHash } from "node:crypto";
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
  versionsOf,
  withVersions,
  type AvailableModel,
  type ProviderInfo,
} from "@cloudroom/domain";
import type {
  HostDaemonBridgeLaunch,
  ProviderCliStatus,
} from "@cloudroom/host-daemon-contract";
import { cliChangedAt } from "@cloudroom/process-utils";
import type { SystemExecutionOptionsModelLoadErrorCode } from "@cloudroom/server-contract";
import { z } from "zod";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import { macCodexCatalogLogin } from "../cloudroom/sandboxes.js";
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
// Re-read after the CLI has loaded the account and again past its one-minute model cache.
const RECHECK_MS = [5_000, 60_000];
const FRESH_MS = 10 * 60_000;
// Pi lists this computer's local servers (Ollama, llama.cpp...), which can switch models at any time (#3978).
const LOCAL_SERVERS_FRESH_MS = 5_000;
const EMPTY_FRESH_MS = 60_000;
const VALIDATION_MIN_AGE_MS = 60_000;
const FAILURE_TTL_MS = 30_000;
const PREWARM_MIN_AGE_MS = 4 * 60 * 60_000;
/** Above the host's own 90 s, so its error arrives instead of a bare timeout. */
const HERMES_LIST_TIMEOUT_MS = 100_000;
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
      /** A thread of this agent works in the folder, or a switch to it passed its access check: a per-folder list
       *  may start the agent there. Without it, see execution-options' `wouldRunFolderCode`. */
      agentRunsHere?: boolean;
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
  /** The folder's list if a listing there is current, else null. It never starts one (execution-options' `wouldRunFolderCode`). */
  storedList(
    deps: WorkSessionDeps,
    args: { hostId: string; provider: ProviderInfo; cwd: string },
  ): Promise<ProviderModelCatalogReadResult | null>;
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
  afterClaudeTurn(deps: WorkSessionDeps, hostId: string, startedAt: number): void;
  /** The CLI a host's installation status found: a new path or version lists again on the next read (#5223). */
  noteCli(
    deps: WorkSessionDeps,
    hostId: string,
    providerId: string,
    status: Pick<ProviderCliStatus, "currentVersion" | "executablePath">,
  ): void;
  markProviderStale(hostId: string, providerId: string): void;
  markAllStale(): void;
  /** `settings reload`: every list is listed again, as after a CLI upgrade (#5223). */
  relistAll(): void;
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
  attempt: number;
  /** An empty listing keeps the models already listed: a busy local server can answer too late to be listed (#3978). */
  keepNonEmpty: boolean;
  /** Started after a CLI change: a picker that asks meanwhile waits for it (#5223). */
  relist: boolean;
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
  revision?: string;
  loginRead?: number;
  /** Inactive logins, bounded by the Accounts plugin’s 30 additional accounts. */
  previous?: Map<string, CatalogGood>;
  recheck?: ReturnType<typeof setTimeout>;
  switched?: boolean;
  claudeLoginSince?: number;
  /** The CLI changed since the last listing started: a picker read waits for a new one, other reads list in the background (#5223). */
  relist?: true;
  /** When the last listing started, whatever its result. */
  listedAt?: number;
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

interface CatalogLogin {
  env: Record<string, string>;
  /** Only the account key is persisted. A credential renewal just requests a fresh listing. */
  id: string;
  revision: string;
}

function loginDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const emptyLoginId = loginDigest([null, {}]);
const EMPTY_CATALOG_LOGIN: CatalogLogin = {
  env: {},
  id: emptyLoginId,
  revision: emptyLoginId,
};

/** The login this provider's threads run on, so its list offers what they can use. */
async function catalogLogin(
  deps: WorkSessionDeps,
  hostId: string,
  providerId: string,
): Promise<CatalogLogin> {
  // A login that can't be prepared fails the turn with its reason; here the machine's own answers.
  let inferenceAccount: string | undefined;
  const env: Record<string, string> = await providerLoginEnv(deps, { hostId, providerId }, (id) => {
    inferenceAccount = id;
  }).catch(() => ({}));
  const local = providerId === "codex" && !env.CLOUDROOM_CODEX_ACCESS_TOKEN &&
    readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) === hostId
    ? await macCodexCatalogLogin().catch(() => null) : null;
  const revision = loginDigest([local?.mtimeMs ?? null, env]);
  // With only an opaque key there is no evidence that two logins belong to the same account.
  const account = env.CLOUDROOM_CODEX_ACCOUNT_ID || env.CLAUDE_CONFIG_DIR ||
    env.CLOUDROOM_ANTIGRAVITY_ACCOUNT || local?.accountId || inferenceAccount;
  const id = account ? loginDigest([providerId, account]) : revision;
  return { env, id, revision };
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

/** A model an account refused moves under "More": the default, new threads, and loops skip it (#4366). */
function withoutRefused(
  { models, selectedOnlyModels }: Pick<CatalogGood, "models" | "selectedOnlyModels">,
  refused: ReadonlySet<string>,
) {
  const kept = models.filter((model) => !refused.has(model.model));
  if (kept.length === 0 || kept.length === models.length) return { models, selectedOnlyModels };
  const next = kept.find((model) => model.isDefault) ?? kept[0];
  return {
    models: kept.map((model) => (model === next ? { ...model, isDefault: true } : model)),
    selectedOnlyModels: [
      ...models.filter((model) => refused.has(model.model)).map((model) => ({ ...model, isDefault: false })),
      ...selectedOnlyModels,
    ],
  };
}

/** Cloudroom's list keeps older versions for chats already on them. They stay valid, but no picker offers them. */
function hideOldVersions({ models, selectedOnlyModels }: Pick<CatalogGood, "models" | "selectedOnlyModels">) {
  // Pi and OpenCode also list other providers' models: those are never a newer version of ours.
  const ours = models.filter((model) => model.id.startsWith("cloudroom/"));
  const isOld = (model: AvailableModel) => ours.includes(model) && versionsOf(model.id, ours)[0] !== model;
  return {
    models: models.filter((model) => !isOld(model)),
    selectedOnlyModels: [...selectedOnlyModels, ...models.filter(isOld)],
  };
}

/** Claude Code lists only the versions it shipped with. The Cloudroom agent's list comes from our website, which looks
 *  for new versions every hour: each newer Claude there joins, above the older one of its family. So a new model needs
 *  neither a new CLI nor an app release (docs/scopes/cloudroom-agent.md#newest-versions). */
function withNewerClaude(listed: readonly AvailableModel[], ours: readonly AvailableModel[]): AvailableModel[] {
  return withVersions(listed, ours.flatMap(({ id, displayName }) => {
    const model = id.slice(id.lastIndexOf("/") + 1).replace(".", "-");
    return versionsOf(model, listed).slice(0, 1).map((older) => (
      { ...older, id: model, model, displayName: displayName.replace("Claude ", ""), description: "", isDefault: false }
    ));
  }));
}

// Claude accepts exact versions it omits until the first turn. Offer only public version IDs
// while the new profile warms, never another login's default, private models or aliases.
function pickerModels(entry: CatalogEntry, current: AvailableModel[]): AvailableModel[] {
  if (entry.claudeLoginSince === undefined || !entry.previous?.size || !current.length) return current;
  const models = [...current];
  const known = new Set(current.map((m) => m.model));
  for (const prior of entry.previous.values()) {
    for (const m of prior.models) {
      if (m.private || known.has(m.model)) continue;
      if (!/^claude-(opus|sonnet|haiku|fable)-\d+(-\d+)?(\[1m\])?$/u.test(m.model)) continue;
      known.add(m.model);
      models.push({ ...m, isDefault: false });
    }
  }
  return models;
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
  // A picker waits for a listing after a CLI change, also one already running; after waiting once it serves.
  if (
    access.kind === "picker" &&
    (entry.relist || (!refreshed && entry.refresh?.relist))
  ) {
    return { kind: "wait" };
  }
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
        ...withoutRefused(
          {
            models: access.kind === "picker" ? pickerModels(entry, servable.models) : servable.models,
            selectedOnlyModels: servable.selectedOnlyModels,
          },
          entry.refused,
        ),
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
  clearTimeout(entry.recheck);
  entry.recheck = undefined;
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
  /** Each host's CLI per provider, from its installation status; dropped with the host. */
  const clis = new Map<
    string,
    { path: string | null; version: string | null }
  >();
  const startedAt = options.now();
  let loginRead = 0;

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

  // Login preparation can finish out of order. An older reader cannot switch the picker back.
  function loadEntryForLogin(
    deps: WorkSessionDeps,
    key: ProviderModelCatalogRowKey,
    login: CatalogLogin,
    read: number,
  ): CatalogEntry | null {
    const entry = loadEntry(deps, key);
    if ((entry.loginRead ?? 0) > read &&
      (entry.login !== login.id || entry.revision !== login.revision)) return null;
    entry.loginRead = Math.max(read, entry.loginRead ?? 0);
    // Older builds stored the credential digest instead of the account key.
    if (!entry.revision && entry.login === login.revision) entry.login = login.id;
    if (entry.login !== undefined && entry.login !== login.id) {
      const previous = (entry.previous ??= new Map<string, CatalogGood>());
      if (entry.login && entry.good) previous.set(entry.login, entry.good);
      entry.good = previous.get(login.id) ?? null;
      previous.delete(login.id);
      if (previous.size > 30) previous.delete(previous.keys().next().value!);
      markStale(entry);
      entry.refresh = null;
      entry.switched = true;
      schedulePush(deps, key.hostId);
    } else if (entry.revision && entry.revision !== login.revision) {
      if (entry.good) entry.good.fetchedAt = 0;
      entry.failure = null;
      entry.refresh = null;
    }
    if (key.providerId === "claude-code" && entry.login !== login.id) {
      entry.claudeLoginSince = options.now();
    }
    entry.login = login.id;
    entry.revision = login.revision;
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
    const good = machineOnly ? null : loadStoredGood(deps, key);
    const entry: CatalogEntry = {
      key,
      good,
      failure: null,
      refresh: null,
      ...(machineOnly ? { machineOnly: true as const } : {}),
      refused: new Set(),
    };
    if (good) {
      // An untagged pre-upgrade row remains a fallback until the first successful listing.
      const [fingerprint, login] = good.fingerprint.split(":");
      good.fingerprint = fingerprint!;
      entry.login = login;
    }
    store.set(mapKey, entry);
    for (const [victimKey, victim] of store) {
      if (store.size <= options.memoryEntryLimit) {
        break;
      }
      if (victim !== entry && victim.refresh === null) {
        clearTimeout(victim.recheck);
        victim.recheck = undefined;
        store.delete(victimKey);
      }
    }
    return entry;
  }

  /** Reuses a fresh owner catalog only when it is known to have been listed with `env: {}` (no owner login override). */
  function reuseFreshOwnerCatalogWithoutLogin(
    deps: WorkSessionDeps,
    key: ProviderModelCatalogRowKey,
    fingerprint: string,
    now: number,
  ): ProviderModelCatalogReadResult | null {
    const mapKey = JSON.stringify([key.hostId, key.providerId, key.scopeKey]);
    const ownerEntry = entries.get(mapKey);
    if (ownerEntry === undefined || ownerEntry.login !== EMPTY_CATALOG_LOGIN.id) {
      return null;
    }
    noteCliFile(deps, ownerEntry);
    if (ownerEntry.relist || ownerEntry.refresh?.relist) return null;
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
      ...withoutRefused(servable, ownerEntry.refused),
    };
  }

  // This computer's CLI changed on disk after the last listing started (an upgrade in a terminal): a stat, no process (#5223).
  function noteCliFile(deps: WorkSessionDeps, entry: CatalogEntry): void {
    const { hostId, providerId } = entry.key;
    const cliPath = clis.get(`${hostId}\0${providerId}`)?.path;
    const listedAt = entry.listedAt ?? entry.good?.fetchedAt ?? 0;
    if (
      cliPath &&
      listedAt > 0 &&
      readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) ===
        hostId &&
      (cliChangedAt(cliPath) ?? 0) > listedAt
    ) {
      entry.relist = true;
    }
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
    login: string,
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
          fingerprint: `${good.fingerprint}:${login}`,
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

  function scheduleRecheck(
    deps: WorkSessionDeps,
    entry: CatalogEntry,
    refresh: CatalogRefresh,
  ) {
    const delay = RECHECK_MS[refresh.attempt];
    if (delay === undefined || entry.machineOnly || refresh.markedStale) return;
    const { hostId, providerId } = entry.key;
    const check = async () => {
      if (entry.recheck !== timer || entry.refresh) return;
      const login = await catalogLogin(deps, hostId, providerId);
      if (
        entry.recheck !== timer || entry.refresh || entry.login !== login.id ||
        deps.hub.getDaemonSessionIdForHost(hostId) !== refresh.sessionId
      ) return;
      const launch = resolveBridgeLaunchForProviderId(deps, providerId);
      if (!launch || catalogFingerprint(providerId, launch) !== refresh.fingerprint) return;
      await startRefresh(deps, entry, refresh.fingerprint, launch, login, {
        fresh: true,
        attempt: refresh.attempt + 1,
      });
    };
    const timer = setTimeout(() => {
      void check().catch(() => deps.logger.warn({ hostId, providerId }, "Model recheck failed"));
    }, delay);
    timer.unref?.();
    entry.recheck = timer;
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
    const warming = entry.switched || refresh.attempt > 0;
    entry.switched = false;
    if (warming) scheduleRecheck(deps, entry, refresh);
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
      const listed = hideOldVersions(settlement.signedOut && existingGood ? existingGood : settlement);
      const { selectedOnlyModels } = listed;
      let { models } = listed;
      if (providerId === "claude-code") {
        // Every machine gets this computer's copy: only its list is always kept fresh.
        const primary = readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) ?? hostId;
        const ours = loadEntry(deps, { hostId: primary, providerId: "cloudroom-agent", scopeKey: "" }).good;
        models = withNewerClaude(models, ours?.models ?? []);
      }
      // Pi rechecks its local servers separately. Honor direct refusals and manual rescans.
      if (
        existingGood && providerId !== "pi" && !entry.machineOnly && !refresh.restart &&
        (!refresh.fresh || warming) && refresh.attempt < RECHECK_MS.length
      ) {
        const ids = new Set(models.map((m) => m.model));
        const old = existingGood.models;
        const lost = old.filter((m) => !ids.has(m.model) && !entry.refused.has(m.model));
        if (lost.length && (models.length < old.length || lost.length < old.length)) {
          if (!warming) scheduleRecheck(deps, entry, refresh);
          // Keep the previous default during verification. Publish additions immediately.
          const known = new Set(old.map((m) => m.model));
          const added = models.filter((m) => !known.has(m.model));
          models = [...old, ...added.map((m) => ({ ...m, isDefault: false }))];
        }
      }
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
        persistGood(deps, entry.key, entry.good, entry.login!);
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
      if (providerId === "cloudroom-agent") {
        // Claude Code's list takes its newer versions from this one, so its next read lists again.
        for (const { key, good } of entries.values()) {
          if (key.providerId === "claude-code" && good) good.fetchedAt = 0;
        }
      }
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
    { restart = false, fresh = false, keepNonEmpty = false, attempt = 0 } = {},
  ): Promise<HostUnavailable | null> {
    const { hostId, providerId, scopeKey } = entry.key;
    clearTimeout(entry.recheck);
    entry.recheck = undefined;
    fresh ||= Boolean(entry.switched);
    // A listing after a CLI change never empties a list: a busy CLI or local server can answer with nothing.
    const relist = Boolean(entry.relist);
    keepNonEmpty ||= relist && !restart;
    delete entry.relist;
    const refresh: CatalogRefresh = {
      attempt,
      fingerprint,
      sessionId: deps.hub.getDaemonSessionIdForHost(hostId),
      startedAt: options.now(),
      markedStale: false,
      restart,
      fresh,
      keepNonEmpty,
      relist,
      promise: Promise.resolve(null),
    };
    entry.refresh = refresh;
    entry.listedAt = refresh.startedAt;
    refresh.promise = callHostOnlineRpc(deps, {
      hostId,
      timeoutMs:
        providerId === "acp-hermes-agent"
          ? HERMES_LIST_TIMEOUT_MS
          : COMMAND_TIMEOUT_MS,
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
          deps,
          key,
          fingerprint,
          options.now(),
        );
        if (reused !== null) {
          return reused;
        }
      }
      const read = ++loginRead;
      const login = omitLogin
        ? EMPTY_CATALOG_LOGIN
        : await catalogLogin(deps, args.hostId, args.provider.id);
      const entry = omitLogin
        ? loadEntry(deps, key, { machineOnly: true })
        : loadEntryForLogin(deps, key, login, read);
      if (!entry) return errorResult(null);
      noteCliFile(deps, entry);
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
          ...withoutRefused(entry.good, entry.refused),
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
          if (decision.backgroundRefresh || entry.relist) {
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
      const read = ++loginRead;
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
        read,
      );
      if (!entry) return;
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
      const read = ++loginRead;
      const login = await catalogLogin(deps, args.hostId, args.provider.id);
      const entry = loadEntryForLogin(
        deps,
        catalogKey({ ...args, cwd: args.cwd ?? null }),
        login,
        read,
      );
      if (!entry) return;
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
      if (entry.login !== login.id) return;
      const listed = currentState(entry, fingerprint).good;
      if (model === null || listed === null) return;
      if (!lacksRequiredModel(listed, model)) {
        // Still offered, as by a listing seconds old: the picker and new threads must stop starting on it (#4366).
        if (entry.refused.has(model)) return;
        entry.refused.add(model);
        if (listed.models.some((m) => m.model === model)) schedulePush(deps, args.hostId);
      } else if (
        // The other folders' lists (a worktree, the new-thread picker) likely still offer it: list them on next read.
        listed !== before &&
        fresh &&
        markProviderEntriesStale(args.hostId, args.provider.id, entry)
      ) {
        schedulePush(deps, args.hostId);
      }
    },

    async storedList(deps, args) {
      const bridgeLaunch = resolveBridgeLaunchForProviderId(deps, args.provider.id);
      if (bridgeLaunch === null) return null;
      const read = ++loginRead;
      const login = await catalogLogin(deps, args.hostId, args.provider.id);
      const entry = loadEntryForLogin(deps, catalogKey(args), login, read);
      if (!entry) return null;
      noteCliFile(deps, entry);
      if (entry.relist || entry.refresh?.relist) return null;
      const { servable } = currentState(entry, catalogFingerprint(args.provider.id, bridgeLaunch));
      // A list marked stale (Restart, a refusal in another folder, a new login) waits for the folder's next listing.
      return servable !== null && servable.fetchedAt > 0
        ? { kind: "catalog", ...withoutRefused(servable, entry.refused) }
        : null;
    },

    lastListedModels(deps, args) {
      const entry = loadEntry(deps, catalogKey(args));
      return entry.good ? withoutRefused(entry.good, entry.refused).models : [];
    },

    findKnownModel(deps, args) {
      // A cold worktree catalog answers nothing, so effort keeps the provider's levels until it loads (#2692).
      return findInGood(loadEntry(deps, catalogKey(args)).good, args.model);
    },

    afterClaudeTurn(deps, hostId, startedAt) {
      // A listing alone can keep returning the profile's old data until Claude finishes a turn.
      const entry = entries.get(JSON.stringify([hostId, "claude-code", ""]));
      if (entry?.claudeLoginSince === undefined || startedAt <= entry.claudeLoginSince) return;
      entry.claudeLoginSince = undefined;
      if (entry.previous?.size) schedulePush(deps, hostId);
      const provider = deps.providerRegistry.get("claude-code")?.info;
      if (!provider) return;
      if (entry.good) entry.good.fetchedAt = 0;
      entry.refresh = null;
      void this.read(deps, { hostId, provider, cwd: null, access: { kind: "picker" } })
        .catch(() => deps.logger.warn({ hostId }, "Claude model refresh after turn failed"));
    },

    noteCli(deps, hostId, providerId, status) {
      const key = `${hostId}\0${providerId}`;
      const before = clis.get(key);
      const { executablePath: path, currentVersion: version } = status;
      clis.set(key, { path, version });
      if (
        before === undefined ||
        (before.path === path && before.version === version)
      ) {
        return;
      }
      // On this computer a read compares the same CLI file with the last listing instead, so one upgrade lists once.
      if (
        path === null ||
        path !== before.path ||
        readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) !==
          hostId
      ) {
        for (const entry of [...entries.values(), ...machineEntries.values()]) {
          if (
            entry.key.hostId === hostId &&
            entry.key.providerId === providerId
          ) {
            entry.relist = true;
          }
        }
      }
      schedulePush(deps, hostId);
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

    relistAll() {
      for (const entry of [...entries.values(), ...machineEntries.values()]) {
        entry.relist = true;
      }
    },

    forgetHost(deps, hostId) {
      for (const store of [entries, machineEntries]) {
        for (const [mapKey, entry] of store) {
          if (entry.key.hostId === hostId) {
            clearTimeout(entry.recheck);
            entry.recheck = undefined;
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
      for (const key of clis.keys()) {
        if (key.startsWith(`${hostId}\0`)) clis.delete(key);
      }
      deleteStoredProviderModelCatalogsForHost(deps.db, hostId);
    },
  };
}
