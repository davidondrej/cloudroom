import * as semver from "@cloudroom/domain/semver";
import { z } from "zod";
import { PLUGIN_SDK_VERSION } from "@cloudroom/domain";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  DEFAULT_GIT_REF,
  gitSemverTagName,
  gitSemverTagVersion,
  isCommitSha,
  runInstallCommand,
} from "./install-sources.js";
import {
  isPluginSdkRangeSatisfied,
  pluginSdkRangeProblem,
} from "./sdk-compat.js";

export type NpmSpecKind = "default" | "exact" | "tag" | "range";
export type GitRefKind = "branch" | "tag" | "commit";

export interface CompatibilityProblem {
  engine: "roomPluginSdk";
  required: string;
  actual: string;
  message: string;
}

export interface PluginResolvedUpdateVersion {
  version: string;
  display: string;
}

interface ResolutionMetadata {
  devMode?: true;
  blocked?: {
    version: PluginResolvedUpdateVersion;
    reasons: CompatibilityProblem[];
  };
}

export type PluginUpdateResolution =
  | ({
      outcome: "current";
      current: PluginResolvedUpdateVersion;
    } & ResolutionMetadata)
  | ({
      outcome: "update-available";
      current: PluginResolvedUpdateVersion;
      candidate: PluginResolvedUpdateVersion;
      candidateGitTag?: string;
    } & ResolutionMetadata)
  | ({
      outcome: "pinned";
      current: PluginResolvedUpdateVersion;
    } & ResolutionMetadata)
  | ({
      outcome: "incompatible";
      current?: PluginResolvedUpdateVersion;
      newest: PluginResolvedUpdateVersion;
      reasons: CompatibilityProblem[];
    } & ResolutionMetadata)
  | ({ outcome: "unavailable"; detail: string } & ResolutionMetadata);

export interface NpmSourceIntentForResolution {
  packageName: string;
  registry: string;
  requestedSpec: string;
  specKind: NpmSpecKind;
}

export interface NpmResolvedCandidate extends PluginResolvedUpdateVersion {
  integrity: string;
  engines: {
    room: string | undefined;
    roomPluginSdk: string | undefined;
  };
}

export interface GitSemverTag {
  tag: string;
  version: string;
  commit: string;
}

export type GitCandidateProbeResult =
  | { outcome: "compatible"; devMode: boolean }
  | {
      outcome: "incompatible";
      reasons: CompatibilityProblem[];
      devMode: boolean;
    }
  | { outcome: "invalid"; detail: string };

export type GitCandidateProbe = (
  candidate: GitSemverTag,
) => Promise<GitCandidateProbeResult>;

const versionMetaSchema = z.object({
  version: z.string(),
  engines: z
    .object({
      room: z.string().optional(),
      roomPluginSdk: z.string().optional(),
      bb: z.string().optional(),
      bbPluginSdk: z.string().optional(),
    })
    .optional(),
  dist: z
    .object({
      integrity: z.string().optional(),
      tarball: z.string().url().optional(),
    })
    .optional(),
});

const registryPackumentSchema = z.object({
  versions: z.record(z.string(), versionMetaSchema),
  "dist-tags": z.record(z.string(), z.string()).default({}),
});

type RegistryPackument = z.infer<typeof registryPackumentSchema>;

export interface NpmResolverRun {
  getPackument(
    intent: NpmSourceIntentForResolution,
  ): Promise<RegistryPackument>;
}

class RegistryUnavailableError extends Error {}

const FULL_OID_RE = /^[0-9a-f]{40}$/i;
const MAX_LS_REMOTE_BYTES = 8 * 1024 * 1024;
const MAX_PROBED_RELEASES = 10;
const GIT_MISSING_HINT =
  '"git" was not found on PATH — git plugin updates require git';

function isDevAppVersion(appVersion: string): boolean {
  return semver.coerce(appVersion)?.version === "0.0.0";
}

function rangeAllowsPrerelease(spec: string): boolean {
  const parsed = new semver.Range(spec);
  return parsed.set.some((clause) =>
    clause.some((comp) => {
      const sv: unknown = comp.semver;
      return sv instanceof semver.SemVer && sv.prerelease.length > 0;
    }),
  );
}

export function createNpmResolverRun(options?: {
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  readJson?: (response: Response) => Promise<unknown>;
}): NpmResolverRun {
  const doFetch = options?.fetch ?? fetch;
  const readJson = options?.readJson ?? ((res: Response) => res.json());
  const inflight = new Map<string, Promise<RegistryPackument>>();
  const loadPackument = async (base: string, pkg: string) => {
    let response: Response;
    try {
      response = await doFetch(`${base}/${encodeURIComponent(pkg)}`, {
        headers: {
          accept: "application/vnd.npm.install-v1+json, application/json",
        },
      });
    } catch (err) {
      throw new RegistryUnavailableError(
        `${pkg} registry request failed: ${errorMessage(err)}`,
      );
    }
    if (!response.ok) {
      throw new RegistryUnavailableError(
        `${pkg} registry request failed: ${response.status} ${response.statusText}`,
      );
    }
    const parsed = registryPackumentSchema.safeParse(await readJson(response));
    if (!parsed.success) {
      const reason = parsed.error.issues[0]?.message ?? "invalid packument";
      throw new Error(
        `registry returned malformed metadata for ${pkg}: ${reason}`,
      );
    }
    return parsed.data;
  };
  return {
    getPackument(intent) {
      const base = intent.registry.replace(/\/+$/, "");
      const key = `${base}\n${intent.packageName}`;
      const existing = inflight.get(key);
      if (existing) return existing;
      const pending = loadPackument(base, intent.packageName);
      inflight.set(key, pending);
      return pending;
    },
  };
}

function filterNpmCandidateVersions(
  packument: RegistryPackument,
  intent: NpmSourceIntentForResolution,
): string[] | { unavailable: string } {
  let pool: string[];
  if (intent.specKind === "exact") {
    pool = [intent.requestedSpec];
  } else if (intent.specKind === "tag") {
    const tagged = packument["dist-tags"][intent.requestedSpec];
    if (tagged === undefined) {
      return {
        unavailable: `npm dist-tag "${intent.requestedSpec}" does not exist for ${intent.packageName}`,
      };
    }
    pool = [tagged];
  } else if (intent.specKind === "range") {
    pool = Object.keys(packument.versions).filter((v) =>
      semver.satisfies(v, intent.requestedSpec),
    );
  } else {
    pool = Object.keys(packument.versions);
  }
  const allowPre =
    (intent.specKind === "exact" &&
      semver.prerelease(intent.requestedSpec) !== null) ||
    (intent.specKind === "range" &&
      rangeAllowsPrerelease(intent.requestedSpec));
  return pool
    .filter(
      (v) =>
        semver.valid(v) !== null && (allowPre || semver.prerelease(v) === null),
    )
    .sort(semver.rcompare);
}

export function evaluateCompatibility(args: {
  sdkRange: string | undefined;
  appVersion: string;
}): { effective: CompatibilityProblem[]; devMode: boolean } {
  const coerced = semver.coerce(args.appVersion);
  if (!coerced) {
    throw new Error(
      `cannot parse running Cloudroom version "${args.appVersion}"`,
    );
  }
  const problems: CompatibilityProblem[] = [];
  if (args.sdkRange !== undefined) {
    const message =
      semver.validRange(args.sdkRange) === null
        ? `declares invalid engines.roomPluginSdk range ${JSON.stringify(args.sdkRange)}`
        : !isPluginSdkRangeSatisfied(args.sdkRange)
          ? pluginSdkRangeProblem(args.sdkRange)
          : null;
    if (message !== null) {
      problems.push({
        engine: "roomPluginSdk",
        required: args.sdkRange,
        actual: PLUGIN_SDK_VERSION,
        message,
      });
    }
  }
  return { effective: problems, devMode: coerced.version === "0.0.0" };
}

export async function selectNpmCandidate(args: {
  intent: NpmSourceIntentForResolution;
  appVersion: string;
  run: NpmResolverRun;
}): Promise<
  | {
      outcome: "selected";
      candidate: NpmResolvedCandidate;
      blocked?: {
        candidate: NpmResolvedCandidate;
        reasons: CompatibilityProblem[];
      };
      devMode: boolean;
    }
  | {
      outcome: "incompatible";
      newest: NpmResolvedCandidate;
      reasons: CompatibilityProblem[];
      devMode: boolean;
    }
  | { outcome: "unavailable"; detail: string; devMode: boolean }
> {
  const devMode = isDevAppVersion(args.appVersion);
  let packument: RegistryPackument;
  try {
    packument = await args.run.getPackument(args.intent);
  } catch (err) {
    if (err instanceof RegistryUnavailableError) {
      return { outcome: "unavailable", detail: err.message, devMode };
    }
    throw err;
  }

  const eligible = filterNpmCandidateVersions(packument, args.intent);
  if (!Array.isArray(eligible)) {
    return { outcome: "unavailable", detail: eligible.unavailable, devMode };
  }
  if (eligible.length === 0) {
    return {
      outcome: "unavailable",
      detail: `no published version of ${args.intent.packageName} matches ${args.intent.requestedSpec || "stable releases"}`,
      devMode,
    };
  }

  let newest: NpmResolvedCandidate | undefined;
  let newestReasons: CompatibilityProblem[] = [];
  let blocked:
    | { candidate: NpmResolvedCandidate; reasons: CompatibilityProblem[] }
    | undefined;

  for (const version of eligible) {
    const meta = packument.versions[version];
    if (!meta) continue;
    const candidate: NpmResolvedCandidate = {
      version,
      display: `${args.intent.packageName}@${version}`,
      integrity: meta.dist?.integrity ?? "",
      engines: {
        room: meta.engines?.room ?? meta.engines?.bb,
        roomPluginSdk: meta.engines?.roomPluginSdk ?? meta.engines?.bbPluginSdk,
      },
    };
    const compat = evaluateCompatibility({
      sdkRange: candidate.engines.roomPluginSdk,
      appVersion: args.appVersion,
    });
    if (newest === undefined) {
      newest = candidate;
      newestReasons = compat.effective;
    }
    if (compat.effective.length > 0) {
      blocked ??= { candidate, reasons: compat.effective };
      continue;
    }
    return {
      outcome: "selected",
      candidate,
      ...(blocked ? { blocked } : {}),
      devMode: compat.devMode,
    };
  }

  if (!newest) {
    return {
      outcome: "unavailable",
      detail: `registry metadata contains no usable versions for ${args.intent.packageName}`,
      devMode,
    };
  }
  return {
    outcome: "incompatible",
    newest,
    reasons: newestReasons,
    devMode,
  };
}

export async function resolveNpmUpdate(args: {
  intent: NpmSourceIntentForResolution;
  current: PluginResolvedUpdateVersion;
  appVersion: string;
  run: NpmResolverRun;
}): Promise<PluginUpdateResolution> {
  const devMode = isDevAppVersion(args.appVersion);
  if (args.intent.specKind === "exact") {
    return {
      outcome: "pinned",
      current: args.current,
      ...(devMode && { devMode: true }),
    };
  }
  const pick = await selectNpmCandidate(args);
  const devFlag = pick.devMode ? { devMode: true as const } : {};
  if (pick.outcome === "unavailable") {
    return { outcome: "unavailable", detail: pick.detail, ...devFlag };
  }
  if (pick.outcome === "incompatible") {
    return {
      outcome: "incompatible",
      current: args.current,
      newest: pick.newest,
      reasons: pick.reasons,
      ...devFlag,
    };
  }
  const meta: ResolutionMetadata = {
    ...devFlag,
    ...(pick.blocked && {
      blocked: {
        version: pick.blocked.candidate,
        reasons: pick.blocked.reasons,
      },
    }),
  };
  return pick.candidate.version === args.current.version
    ? { outcome: "current", current: args.current, ...meta }
    : {
        outcome: "update-available",
        current: args.current,
        candidate: pick.candidate,
        ...meta,
      };
}

function parseLsRemoteTable(raw: string): Map<string, string> {
  const table = new Map<string, string>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length !== 2) {
      throw new Error(
        `malformed git ls-remote output: ${JSON.stringify(line)}`,
      );
    }
    const [oid, refName] = cols as [string, string];
    if (!FULL_OID_RE.test(oid)) {
      throw new Error(
        `git ls-remote returned invalid object id ${JSON.stringify(oid)}`,
      );
    }
    table.set(refName, oid.toLowerCase());
  }
  return table;
}

export async function resolveGitRef(args: {
  url: string;
  ref: string;
}): Promise<
  | { outcome: "resolved"; refKind: GitRefKind; commit: string }
  | { outcome: "unavailable"; detail: string }
> {
  if (isCommitSha(args.ref)) {
    return {
      outcome: "resolved",
      refKind: "commit",
      commit: args.ref.toLowerCase(),
    };
  }
  if (args.ref === DEFAULT_GIT_REF) {
    const raw = await runInstallCommand(
      "git",
      ["ls-remote", args.url, DEFAULT_GIT_REF],
      { notFoundHint: GIT_MISSING_HINT },
    );
    const oid = parseLsRemoteTable(raw).get(DEFAULT_GIT_REF);
    return oid === undefined
      ? {
          outcome: "unavailable",
          detail: `git default branch was not found in ${args.url}`,
        }
      : { outcome: "resolved", refKind: "branch", commit: oid };
  }

  const raw = await runInstallCommand(
    "git",
    [
      "ls-remote",
      args.url,
      `refs/tags/${args.ref}`,
      `refs/tags/${args.ref}^{}`,
      `refs/heads/${args.ref}`,
    ],
    { notFoundHint: GIT_MISSING_HINT },
  );
  const refs = parseLsRemoteTable(raw);
  const tagOid =
    refs.get(`refs/tags/${args.ref}^{}`) ?? refs.get(`refs/tags/${args.ref}`);
  if (tagOid !== undefined) {
    return { outcome: "resolved", refKind: "tag", commit: tagOid };
  }
  const branchOid = refs.get(`refs/heads/${args.ref}`);
  if (branchOid !== undefined) {
    return { outcome: "resolved", refKind: "branch", commit: branchOid };
  }
  return {
    outcome: "unavailable",
    detail: `git ref "${args.ref}" was not found in ${args.url}`,
  };
}

export function gitResolvedVersion(args: {
  url: string;
  ref: string;
  commit: string;
}): PluginResolvedUpdateVersion {
  return {
    version: args.commit,
    display: `${args.url}@${args.ref} (${args.commit.slice(0, 12)})`,
  };
}

export async function listGitSemverTags(args: {
  url: string;
  tagPrefix: string;
}): Promise<GitSemverTag[]> {
  const raw = await runInstallCommand(
    "git",
    [
      "ls-remote",
      "--tags",
      args.url,
      `refs/tags/${args.tagPrefix}v*`,
      `refs/tags/${args.tagPrefix}v*^{}`,
    ],
    {
      notFoundHint: GIT_MISSING_HINT,
      maxStdoutBytes: MAX_LS_REMOTE_BYTES,
    },
  );
  const refs = parseLsRemoteTable(raw);
  const items: GitSemverTag[] = [];
  for (const [refName, oid] of refs) {
    if (!refName.startsWith("refs/tags/") || refName.endsWith("^{}")) continue;
    const tag = refName.slice("refs/tags/".length);
    const version = gitSemverTagVersion(tag, args.tagPrefix);
    if (version === null) continue;
    items.push({ tag, version, commit: refs.get(`${refName}^{}`) ?? oid });
  }
  return items.sort((a, b) => semver.rcompare(a.version, b.version));
}

function matchingSemverTags(
  tags: readonly GitSemverTag[],
  range: string,
): GitSemverTag[] {
  const allowPre = rangeAllowsPrerelease(range);
  return tags
    .filter(
      (item) =>
        semver.satisfies(item.version, range) &&
        (allowPre || semver.prerelease(item.version) === null),
    )
    .sort((a, b) => semver.rcompare(a.version, b.version));
}

export function selectGitSemverTag(args: {
  tags: readonly GitSemverTag[];
  range: string;
}): GitSemverTag | null {
  return matchingSemverTags(args.tags, args.range)[0] ?? null;
}

function formatMovedTagError(
  url: string,
  tag: string,
  recordedCommit: string,
  currentCommit: string,
): string | null {
  if (currentCommit === recordedCommit) return null;
  return (
    `security check failed: git tag "${tag}" in ${url} moved from ` +
    `${recordedCommit} to ${currentCommit}; Cloudroom will not re-resolve a ` +
    "tag that changed. Remove the plugin and install it again to accept the new commit"
  );
}

type GitUpdateIntent =
  | { kind: "ref"; ref: string; refKind: GitRefKind }
  | { kind: "range"; range: string; tagPrefix: string; resolvedTag: string };

const noMatchingTagMessage = (url: string, range: string, tagPrefix: string) =>
  `no tag of ${url} matches ${range} (looking for tags named "${gitSemverTagName(tagPrefix, "X.Y.Z")}")`;

const probeLimitMessage = (url: string, range: string) =>
  `no release of ${url} matching ${range} runs on this Cloudroom within the newest ${MAX_PROBED_RELEASES} releases`;

async function resolveGitRangeUpdate(args: {
  url: string;
  intent: Extract<GitUpdateIntent, { kind: "range" }>;
  current: PluginResolvedUpdateVersion;
  currentCommit: string;
  probeCandidate: GitCandidateProbe;
}): Promise<PluginUpdateResolution> {
  const tags = await listGitSemverTags({
    url: args.url,
    tagPrefix: args.intent.tagPrefix,
  });
  const baseline = tags.find((t) => t.tag === args.intent.resolvedTag);
  if (!baseline) {
    return {
      outcome: "unavailable",
      detail:
        `security check failed: recorded git tag "${args.intent.resolvedTag}" no longer exists in ${args.url}; ` +
        "Cloudroom will not re-resolve a missing release tag. Restore the tag, or remove and install the plugin again",
    };
  }
  const movedMsg = formatMovedTagError(
    args.url,
    baseline.tag,
    args.currentCommit,
    baseline.commit,
  );
  if (movedMsg !== null) return { outcome: "unavailable", detail: movedMsg };
  const eligible = matchingSemverTags(tags, args.intent.range);
  if (eligible.length === 0) {
    return {
      outcome: "unavailable",
      detail: noMatchingTagMessage(
        args.url,
        args.intent.range,
        args.intent.tagPrefix,
      ),
    };
  }
  let blocked: ResolutionMetadata["blocked"] | undefined;
  let firstInvalid: string | undefined;
  let probeCount = 0;
  for (const tag of eligible) {
    const version = gitResolvedVersion({
      url: args.url,
      ref: tag.tag,
      commit: tag.commit,
    });
    if (tag.commit === args.currentCommit) {
      return {
        outcome: "current",
        current: args.current,
        ...(blocked && { blocked }),
      };
    }
    if (probeCount >= MAX_PROBED_RELEASES) {
      return {
        outcome: "unavailable",
        detail: probeLimitMessage(args.url, args.intent.range),
      };
    }
    probeCount += 1;
    const probe = await args.probeCandidate(tag);
    if (probe.outcome === "invalid") {
      firstInvalid ??= probe.detail;
      continue;
    }
    if (probe.outcome === "incompatible") {
      blocked ??= { version, reasons: probe.reasons };
      continue;
    }
    return {
      outcome: "update-available",
      current: args.current,
      candidate: version,
      candidateGitTag: tag.tag,
      ...(blocked && { blocked }),
      ...(probe.devMode && { devMode: true }),
    };
  }
  if (blocked !== undefined) {
    return {
      outcome: "incompatible",
      current: args.current,
      newest: blocked.version,
      reasons: blocked.reasons,
    };
  }
  return {
    outcome: "unavailable",
    detail:
      firstInvalid ??
      noMatchingTagMessage(args.url, args.intent.range, args.intent.tagPrefix),
  };
}

export async function resolveGitUpdate(args: {
  url: string;
  intent: GitUpdateIntent;
  currentCommit: string;
  probeCandidate: GitCandidateProbe;
}): Promise<PluginUpdateResolution> {
  const current = gitResolvedVersion({
    url: args.url,
    ref:
      args.intent.kind === "range" ? args.intent.resolvedTag : args.intent.ref,
    commit: args.currentCommit,
  });
  if (args.intent.kind === "range") {
    return resolveGitRangeUpdate({ ...args, intent: args.intent, current });
  }
  if (args.intent.refKind === "commit") return { outcome: "pinned", current };
  const remote = await resolveGitRef({ url: args.url, ref: args.intent.ref });
  if (remote.outcome === "unavailable") return remote;
  if (args.intent.refKind === "tag") {
    const movedMsg = formatMovedTagError(
      args.url,
      args.intent.ref,
      args.currentCommit,
      remote.commit,
    );
    return movedMsg === null
      ? { outcome: "pinned", current }
      : { outcome: "unavailable", detail: movedMsg };
  }
  if (remote.commit === args.currentCommit)
    return { outcome: "current", current };
  return {
    outcome: "update-available",
    current,
    candidate: gitResolvedVersion({
      url: args.url,
      ref: args.intent.ref,
      commit: remote.commit,
    }),
  };
}

export async function resolveGitRange(args: {
  url: string;
  range: string;
  tagPrefix: string;
  probeCandidate: GitCandidateProbe;
}): Promise<
  | { outcome: "resolved"; tag: string; version: string; commit: string }
  | { outcome: "unavailable"; detail: string }
> {
  const tags = await listGitSemverTags({
    url: args.url,
    tagPrefix: args.tagPrefix,
  });
  const eligible = matchingSemverTags(tags, args.range);
  if (eligible.length === 0) {
    return {
      outcome: "unavailable",
      detail: noMatchingTagMessage(args.url, args.range, args.tagPrefix),
    };
  }
  let firstFailure: string | undefined;
  let probeCount = 0;
  for (const tag of eligible) {
    if (probeCount >= MAX_PROBED_RELEASES) {
      return {
        outcome: "unavailable",
        detail: probeLimitMessage(args.url, args.range),
      };
    }
    probeCount += 1;
    const probe = await args.probeCandidate(tag);
    if (probe.outcome === "compatible") return { outcome: "resolved", ...tag };
    firstFailure ??=
      probe.outcome === "invalid" ? probe.detail : probe.reasons[0]?.message;
  }
  return {
    outcome: "unavailable",
    detail:
      firstFailure ??
      `no release of ${args.url} matching ${args.range} runs on this Cloudroom version`,
  };
}
