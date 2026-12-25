import * as Db from "@cloudroom/db";
import * as semver from "@cloudroom/domain/semver";
import {
  pluginUpdateCheckEntrySchema,
  type PluginSourceDetail,
  type PluginUpdateCheckEntry,
} from "@cloudroom/server-contract";
import { MARKETPLACE_FETCH_TIMEOUT_MS } from "../plugin-catalog/marketplace-http.js";
import { gitSelectorForRow } from "./git-source-intent.js";
import * as Sources from "./install-sources.js";
import {
  createListedRegistryNpmResolverRun,
  type createManagedPluginArtifacts,
} from "./managed-plugin-artifacts.js";
import { readPluginManifest } from "./manifest.js";
import {
  PluginActivationRolledBackError,
  type createPluginActivation,
} from "./plugin-activation.js";
import type { PluginRegistration } from "./plugin-registration.js";
import type { PluginRuntime } from "./plugin-runtime.js";
import type {
  PluginApplyUpdateOutcome,
  PluginServiceDeps,
} from "./plugin-service-internal.js";
import * as Resolver from "./update-resolver.js";

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const MAX_PARALLEL_CHECKS = 4;

interface PluginUpdatesContext {
  deps: PluginServiceDeps;
  runtime: PluginRuntime;
  registration: Pick<
    PluginRegistration,
    "installedUpdateVersion" | "npmIntentForRow"
  >;
  notifyPluginsChanged: () => void;
  managedArtifacts: Pick<
    ReturnType<typeof createManagedPluginArtifacts>,
    "applyNpmCandidate" | "stageGitCandidate"
  >;
  runArtifactGc: ReturnType<typeof createPluginActivation>["runArtifactGc"];
}

interface UpdatesState extends PluginUpdatesContext {
  now: () => number;
  gitProbeCache: Map<string, Resolver.GitCandidateProbeResult>;
  scheduleCheck: (delayMs: number, cb: () => Promise<void>) => () => void;
  cancelScheduledCheck: (() => void) | null;
  periodicStopped: boolean;
  activeSweep: Promise<PluginUpdateCheckEntry[]> | null;
}

function buildNpmResolverForRow(
  row: Db.InstalledPluginRow,
): Resolver.NpmResolverRun {
  const listed = row.provenance === "catalog" ? row.sourceNpmRegistry : null;
  if (listed !== null) return createListedRegistryNpmResolverRun(listed);
  return Resolver.createNpmResolverRun({
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        signal: AbortSignal.timeout(MARKETPLACE_FETCH_TIMEOUT_MS),
      }),
  });
}

function formatProblems(
  problems: readonly Resolver.CompatibilityProblem[],
): string[] {
  return problems.map((p) => p.message);
}

function toCheckEntry(
  id: string,
  installed: Resolver.PluginResolvedUpdateVersion,
  resolution: Resolver.PluginUpdateResolution,
): PluginUpdateCheckEntry {
  const blocked =
    resolution.outcome === "incompatible"
      ? {
          version: resolution.newest.version,
          reasons: formatProblems(resolution.reasons),
        }
      : resolution.blocked !== undefined
        ? {
            version: resolution.blocked.version.version,
            reasons: formatProblems(resolution.blocked.reasons),
          }
        : undefined;
  const base = {
    id,
    outcome: resolution.outcome,
    installed,
    ...(resolution.devMode && { devMode: true as const }),
    ...(blocked && { blocked }),
  };
  if (resolution.outcome === "update-available") {
    return { ...base, candidate: resolution.candidate };
  }
  if (resolution.outcome === "unavailable") {
    return { ...base, detail: resolution.detail };
  }
  return base;
}

async function inspectCachedGitRefKind(args: {
  dataDir: string;
  url: string;
  commit: string | null;
  ref: string;
}): Promise<"tag" | "branch" | "unknown"> {
  if (args.commit === null) return "unknown";
  const parsed = Sources.parsePluginSource(`git:${args.url}@${args.commit}`);
  if (parsed.kind !== "git") return "unknown";
  let checkoutDir: string;
  try {
    checkoutDir = Sources.gitArtifactCacheDir(
      args.dataDir,
      parsed.cachePath,
      args.commit,
    );
  } catch {
    return "unknown";
  }
  const hasRef = async (fullRef: string) => {
    try {
      await Sources.runInstallCommand("git", [
        "-C",
        checkoutDir,
        "rev-parse",
        "--verify",
        "--quiet",
        fullRef,
      ]);
      return true;
    } catch {
      return false;
    }
  };
  if (await hasRef(`refs/tags/${args.ref}`)) return "tag";
  if (
    (await hasRef(`refs/remotes/origin/${args.ref}`)) ||
    (await hasRef(`refs/heads/${args.ref}`))
  ) {
    return "branch";
  }
  return "unknown";
}

function selectGitActivationSelector(
  selector: Db.PluginGitSelector,
  commit: string,
  tag: string | undefined,
): Db.PluginGitSelector {
  if (selector.kind === "ref") return selector;
  if (tag === undefined) {
    throw new Error(
      `git candidate for ${commit} carries no resolved release tag`,
    );
  }
  return { ...selector, resolvedTag: tag };
}

function parsePersistedUpdateEntry(
  row: Db.InstalledPluginRow,
  installed: Resolver.PluginResolvedUpdateVersion,
): PluginUpdateCheckEntry {
  if (row.lastUpdateCheckAt === null || row.updateStatusDetail === null) {
    return {
      id: row.id,
      outcome: "unavailable",
      installed,
      detail: "updates have not been checked yet",
    };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(row.updateStatusDetail);
  } catch {
    throw new Error(`plugin "${row.id}" has corrupt persisted update state`);
  }
  const parsed = pluginUpdateCheckEntrySchema.safeParse(decoded);
  if (!parsed.success || parsed.data.id !== row.id) {
    throw new Error(`plugin "${row.id}" has corrupt persisted update state`);
  }
  return parsed.data;
}

function saveUpdateEntry(
  state: UpdatesState,
  entry: PluginUpdateCheckEntry,
): void {
  const ok = Db.setInstalledPluginUpdateState(state.deps.db, entry.id, {
    lastCheckAt: state.now(),
    availableCompatibleVersion: entry.candidate?.version ?? null,
    newestIncompatibleVersion: entry.blocked?.version ?? null,
    statusDetail: JSON.stringify(entry),
  });
  if (!ok) {
    throw new Error(`plugin "${entry.id}" disappeared during update check`);
  }
}

async function classifyGitRowIntent(
  state: UpdatesState,
  row: Db.InstalledPluginRow,
): Promise<
  | { outcome: "resolved"; url: string; selector: Db.PluginGitSelector }
  | { outcome: "unavailable"; detail: string }
> {
  if (row.sourceGitUrl === null) {
    throw new Error(`plugin "${row.id}" has corrupt normalized git state`);
  }
  const url = row.sourceGitUrl;
  const selector = gitSelectorForRow(row);
  if (selector !== null) return { outcome: "resolved", url, selector };
  if (row.sourceGitRequestedRef === null) {
    throw new Error(`plugin "${row.id}" has corrupt normalized git state`);
  }
  const ref = row.sourceGitRequestedRef;
  const remote = await Resolver.resolveGitRef({ url, ref });
  if (remote.outcome === "unavailable") return remote;
  if (remote.refKind === "branch") {
    const localKind = await inspectCachedGitRefKind({
      dataDir: state.deps.dataDir,
      url,
      commit: row.gitResolvedCommit,
      ref,
    });
    if (localKind !== "branch") {
      const originNote =
        localKind === "tag"
          ? "recorded it as a tag"
          : "has no local record of its ref kind";
      return {
        outcome: "unavailable",
        detail:
          `security check failed: ${url} now publishes "${ref}" as a branch, but this install ` +
          `${originNote}. Cloudroom keeps the plugin pinned to ${row.gitResolvedCommit ?? "its recorded commit"} rather than ` +
          "tracking that branch. Remove the plugin and install it again to accept the new ref",
      };
    }
  }
  if (
    !Db.setInstalledPluginSourceClassification(state.deps.db, row.id, {
      kind: "git",
      refKind: remote.refKind,
    })
  ) {
    throw new Error(`plugin "${row.id}" disappeared during normalization`);
  }
  return {
    outcome: "resolved",
    url,
    selector: { kind: "ref", ref, refKind: remote.refKind },
  };
}

function makeGitProbe(
  state: UpdatesState,
  row: Db.InstalledPluginRow,
): Resolver.GitCandidateProbe {
  return async (candidate) => {
    const cacheKey = JSON.stringify([
      row.id,
      row.sourceGitUrl,
      row.sourceGitSubdirectory,
      candidate.commit,
      state.deps.appVersion,
    ]);
    const hit = state.gitProbeCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const staged = await state.managedArtifacts.stageGitCandidate({
      row,
      commit: candidate.commit,
      promote: false,
    });
    const result: Resolver.GitCandidateProbeResult =
      staged.outcome === "valid"
        ? { outcome: "compatible", devMode: staged.devMode }
        : staged;
    if (result.outcome !== "invalid") state.gitProbeCache.set(cacheKey, result);
    return result;
  };
}

async function resolveRowUpdate(
  state: UpdatesState,
  row: Db.InstalledPluginRow,
  npmRun: Resolver.NpmResolverRun,
): Promise<Resolver.PluginUpdateResolution> {
  const current = state.registration.installedUpdateVersion(row);
  if (row.sourceKind === "path" || row.sourceKind === "builtin") {
    return { outcome: "pinned", current };
  }
  if (row.sourceKind === "npm") {
    if (row.sourceNpmRegistry?.includes("bb-source=github-release")) {
      return {
        outcome: "unavailable",
        detail:
          "installed from the retired remote marketplace — remove it and reinstall from Plugins → Browse plugins to switch to the bundled copy",
      };
    }
    return Resolver.resolveNpmUpdate({
      intent: state.registration.npmIntentForRow(row),
      current,
      appVersion: state.deps.appVersion,
      run: npmRun,
    });
  }
  if (row.gitResolvedCommit === null) {
    throw new Error(`plugin "${row.id}" has corrupt normalized git state`);
  }
  const intent = await classifyGitRowIntent(state, row);
  if (intent.outcome === "unavailable") return intent;
  const remote = await Resolver.resolveGitUpdate({
    url: intent.url,
    intent: intent.selector,
    currentCommit: row.gitResolvedCommit,
    probeCandidate: makeGitProbe(state, row),
  });
  if (
    remote.outcome !== "update-available" ||
    intent.selector.kind === "range"
  ) {
    return remote;
  }
  const staged = await state.managedArtifacts.stageGitCandidate({
    row,
    commit: remote.candidate.version,
    promote: false,
  });
  if (staged.outcome === "invalid") {
    return { outcome: "unavailable", detail: staged.detail };
  }
  if (staged.outcome === "incompatible") {
    return {
      outcome: "incompatible",
      current: remote.current,
      newest: remote.candidate,
      reasons: staged.reasons,
      ...(staged.devMode && { devMode: true }),
    };
  }
  return { ...remote, ...(staged.devMode && { devMode: true }) };
}

async function checkBatch(
  state: UpdatesState,
  rows: Db.InstalledPluginRow[],
): Promise<PluginUpdateCheckEntry[]> {
  const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id));
  const entries: PluginUpdateCheckEntry[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < sorted.length) {
      const idx = cursor++;
      const row = sorted[idx]!;
      entries[idx] = await state.runtime.locks.withLifecycle(
        row.id,
        async () => {
          const fresh = Db.getInstalledPlugin(state.deps.db, row.id);
          if (!fresh) {
            throw new Error(
              `plugin "${row.id}" disappeared during update check`,
            );
          }
          const resolution = await resolveRowUpdate(
            state,
            fresh,
            buildNpmResolverForRow(fresh),
          );
          const entry = toCheckEntry(
            fresh.id,
            state.registration.installedUpdateVersion(fresh),
            resolution,
          );
          saveUpdateEntry(state, entry);
          return entry;
        },
      );
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(MAX_PARALLEL_CHECKS, sorted.length) },
      worker,
    ),
  );
  state.notifyPluginsChanged();
  return entries;
}

async function applyResolvedUpdate(
  state: UpdatesState,
  args: {
    id: string;
    row: Db.InstalledPluginRow;
    resolution: Extract<
      Resolver.PluginUpdateResolution,
      { outcome: "update-available" }
    >;
    npmRun: Resolver.NpmResolverRun;
    npmIntent: Resolver.NpmSourceIntentForResolution | undefined;
  },
): Promise<string | null> {
  const activationRow = Db.getInstalledPlugin(state.deps.db, args.id);
  if (!activationRow) {
    throw new Error(`plugin "${args.id}" disappeared before activation`);
  }
  if (args.row.sourceKind === "npm" && args.npmIntent !== undefined) {
    const pick = await Resolver.selectNpmCandidate({
      intent: args.npmIntent,
      appVersion: state.deps.appVersion,
      run: args.npmRun,
    });
    if (pick.outcome !== "selected") {
      throw new Error(`npm candidate changed during update: ${pick.outcome}`);
    }
    if (pick.candidate.version !== args.resolution.candidate.version) {
      throw new Error(
        `npm candidate changed during update: resolved ${args.resolution.candidate.version}, selected ${pick.candidate.version}`,
      );
    }
    await state.managedArtifacts.applyNpmCandidate({
      row: activationRow,
      selectionIntent: args.npmIntent,
      candidate: pick.candidate,
    });
    return null;
  }
  if (args.row.sourceKind === "git") {
    const intent = await classifyGitRowIntent(state, activationRow);
    if (intent.outcome === "unavailable") return intent.detail;
    const staged = await state.managedArtifacts.stageGitCandidate({
      row: activationRow,
      commit: args.resolution.candidate.version,
      promote: true,
      activationSelector: selectGitActivationSelector(
        intent.selector,
        args.resolution.candidate.version,
        args.resolution.candidateGitTag,
      ),
    });
    if (staged.outcome !== "valid") {
      const detail =
        staged.outcome === "invalid"
          ? staged.detail
          : formatProblems(staged.reasons).join("; ");
      return `update refused: ${detail}`;
    }
  }
  return null;
}

async function applyPluginUpdate(
  state: UpdatesState,
  id: string,
): Promise<PluginApplyUpdateOutcome> {
  return state.runtime.locks.withOperation(
    state.runtime.locks.registrationKey,
    async () => {
      const row = Db.getInstalledPlugin(state.deps.db, id);
      if (!row) return { ok: false, error: `unknown plugin "${id}"` };
      const safeModeError = state.runtime.safeModeActivationRefusal({
        pluginId: id,
        provenance: row.provenance,
        builtinName:
          row.sourceKind === "builtin" ? row.sourceBuiltinName : null,
        action: "update",
      });
      if (safeModeError !== null) return { ok: false, error: safeModeError };
      const from = state.registration.installedUpdateVersion(row);
      const npmRun = buildNpmResolverForRow(row);
      const npmIntent =
        row.sourceKind === "npm"
          ? state.registration.npmIntentForRow(row)
          : undefined;
      const resolution = await resolveRowUpdate(state, row, npmRun);
      saveUpdateEntry(state, toCheckEntry(id, from, resolution));
      if (resolution.outcome === "pinned") {
        return {
          ok: false,
          error:
            row.sourceKind === "path"
              ? `plugin "${id}" is a local path source with no update channel; edit it in place and run \`room-cli plugin reload ${id}\`, or move it with \`room-cli plugin install path:<new directory>\` (settings, secrets, and schedules are kept)`
              : `plugin "${id}" is pinned by its source intent; remove and reinstall it with an npm range, a git branch, or a git semver range to track updates`,
        };
      }
      if (resolution.outcome === "incompatible") {
        return {
          ok: false,
          error: `${resolution.newest.display} is incompatible: ${formatProblems(resolution.reasons).join("; ")}`,
        };
      }
      if (resolution.outcome === "unavailable") {
        return { ok: false, error: resolution.detail };
      }
      if (resolution.outcome === "current") {
        return {
          ok: true,
          result: { applied: false, from, outcome: "current" },
        };
      }
      const to = resolution.candidate;
      try {
        const refused = await applyResolvedUpdate(state, {
          id,
          row,
          resolution,
          npmRun,
          npmIntent,
        });
        if (refused !== null) return { ok: false, error: refused };
      } catch (err) {
        if (err instanceof PluginActivationRolledBackError) {
          return {
            ok: true,
            result: {
              applied: false,
              from,
              to,
              outcome: "rolled-back",
              detail: err.message,
            },
          };
        }
        throw err;
      }
      await state.runArtifactGc();
      const refreshed = Db.getInstalledPlugin(state.deps.db, id);
      if (!refreshed) {
        throw new Error(`plugin "${id}" disappeared after update`);
      }
      const currentAfter = state.registration.installedUpdateVersion(refreshed);
      const isDev = semver.coerce(state.deps.appVersion)?.version === "0.0.0";
      saveUpdateEntry(
        state,
        toCheckEntry(id, currentAfter, {
          outcome: "current",
          current: currentAfter,
          ...(isDev && { devMode: true }),
        }),
      );
      return {
        ok: true,
        result: { applied: true, from, to, outcome: "updated" },
      };
    },
  );
}

async function getPluginSourceDetail(
  state: UpdatesState,
  id: string,
): Promise<PluginSourceDetail | undefined> {
  const row = Db.getInstalledPlugin(state.deps.db, id);
  if (!row) return undefined;
  const manifest = await readPluginManifest(row.rootDir).catch(() => null);
  const recent = Db.listRecentPluginArtifacts(state.deps.db, id, 10);
  return {
    requested: row.source,
    resolved: state.registration.installedUpdateVersion(row).display,
    ...(row.sourceGitSubdirectory !== null && {
      subdirectory: row.sourceGitSubdirectory,
    }),
    ...(row.sourceGitRange !== null && { range: row.sourceGitRange }),
    ...(row.sourceGitTagPrefix && { tagPrefix: row.sourceGitTagPrefix }),
    ...(row.sourceGitResolvedTag !== null && {
      resolvedTag: row.sourceGitResolvedTag,
    }),
    ...(row.npmIntegrity !== null && { integrity: row.npmIntegrity }),
    ...(row.sourceNpmRegistry !== null && { registry: row.sourceNpmRegistry }),
    engines: {
      ...(manifest?.roomEngineRange !== undefined && {
        room: manifest.roomEngineRange,
      }),
      ...(manifest?.pluginSdkRange !== undefined && {
        roomPluginSdk: manifest.pluginSdkRange,
      }),
    },
    installedAt: row.installedAt,
    history: recent.map((art) => ({
      version:
        art.sourceKind === "npm"
          ? (art.npmResolvedVersion ?? "unknown")
          : (art.gitResolvedCommit ?? "unknown"),
      activatedAt: art.validatedAt ?? art.updatedAt,
    })),
  };
}

function computeInitialCheckDelay(state: UpdatesState): number {
  const checkable = Db.listInstalledPlugins(state.deps.db).filter(
    (row) => row.sourceKind !== "path" && row.sourceKind !== "builtin",
  );
  if (checkable.length === 0) return CHECK_INTERVAL_MS;
  let oldest = Number.POSITIVE_INFINITY;
  for (const row of checkable) {
    if (row.lastUpdateCheckAt === null) return 0;
    if (row.lastUpdateCheckAt < oldest) oldest = row.lastUpdateCheckAt;
  }
  return Math.max(0, CHECK_INTERVAL_MS - (state.now() - oldest));
}

export function createPluginUpdates(context: PluginUpdatesContext) {
  const state: UpdatesState = {
    ...context,
    now: context.deps.now ?? Date.now,
    gitProbeCache: new Map(),
    scheduleCheck:
      context.deps.scheduleUpdateCheck ??
      ((delayMs, cb) => {
        const handle = setTimeout(() => void cb(), delayMs);
        handle.unref();
        return () => clearTimeout(handle);
      }),
    cancelScheduledCheck: null,
    periodicStopped: true,
    activeSweep: null,
  };

  const checkForUpdates = (id?: string) => {
    if (id !== undefined) {
      const row = Db.getInstalledPlugin(state.deps.db, id);
      if (!row) throw new Error(`unknown plugin "${id}"`);
      return checkBatch(state, [row]);
    }
    state.activeSweep ??= checkBatch(
      state,
      Db.listInstalledPlugins(state.deps.db),
    ).finally(() => {
      state.activeSweep = null;
    });
    return state.activeSweep;
  };

  const runPeriodicSweep = async () => {
    if (state.periodicStopped) return;
    try {
      await checkForUpdates();
    } catch (err: unknown) {
      state.deps.logger.warn({ err }, "periodic plugin update check failed");
    } finally {
      if (!state.periodicStopped) {
        state.cancelScheduledCheck = state.scheduleCheck(
          CHECK_INTERVAL_MS,
          runPeriodicSweep,
        );
      }
    }
  };

  return {
    startPeriodicUpdateChecks() {
      if (!state.periodicStopped) return;
      state.periodicStopped = false;
      state.cancelScheduledCheck = state.scheduleCheck(
        computeInitialCheckDelay(state),
        runPeriodicSweep,
      );
    },
    async stopPeriodicUpdateChecks() {
      state.periodicStopped = true;
      state.cancelScheduledCheck?.();
      state.cancelScheduledCheck = null;
      await state.activeSweep?.catch(() => undefined);
    },
    checkForUpdates,
    listUpdateResults: () =>
      Db.listInstalledPlugins(state.deps.db)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((row) =>
          parsePersistedUpdateEntry(
            row,
            state.registration.installedUpdateVersion(row),
          ),
        ),
    getSource: (id: string) => getPluginSourceDetail(state, id),
    applyUpdate: (id: string) => applyPluginUpdate(state, id),
  };
}

export type PluginUpdates = ReturnType<typeof createPluginUpdates>;
