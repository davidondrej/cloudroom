import type {
  AppKeybindingOverrides,
  AppSettings,
  AppSettingsUpdate,
  AppTheme,
  AppThemeSelection,
  Experiments,
  Host,
  ThreadStatus,
  ThreadTimelinePendingTodos,
  UiPreferenceKey,
  UiPreferenceValue,
} from "@cloudroom/domain";
import type { ProviderUsageResponse } from "@cloudroom/host-daemon-contract";
import {
  hostProviderCliInstallEventSchema,
  systemVoiceTranscriptionResponseSchema,
  type CreateHostJoinCodeResponse,
  type CreateMachineRequest,
  type ExperimentalDesktopBrowserAcquireInput,
  type ExperimentalDesktopBrowserCapture,
  type ExperimentalDesktopBrowserConnection,
  type ExperimentalDesktopBrowserCreateInput,
  type ExperimentalDesktopBrowserCreated,
  type ExperimentalDesktopBrowserHostRequest,
  type ExperimentalDesktopBrowserImportCookiesInput,
  type ExperimentalDesktopBrowserImportOutcome,
  type ExperimentalDesktopBrowserImportSources,
  type ExperimentalDesktopBrowserInstanceRequest,
  type ExperimentalDesktopBrowserInstances,
  type ExperimentalDesktopBrowserLease,
  type ExperimentalDesktopBrowserLeaseRequest,
  type ExperimentalDesktopBrowserScope,
  type ExperimentalDesktopBrowserTabRequest,
  type ExperimentalDesktopBrowserTabs,
  type HostActionResponse,
  type HostDeleteResponse,
  type HostCloneDefaultPathQuery,
  type HostCloneDefaultPathResponse,
  type HostDirectoryListing,
  type HostDirectoryQuery,
  type HostEnrollmentCommandResponse,
  type HostPathsExistRequest,
  type HostPathsExistResponse,
  type HostPickFolderRequest,
  type HostPickFolderResponse,
  type HostProviderCliInstallEvent,
  type HostProviderCliInstallRequest,
  type HostProviderCliStatusResponse,
  type HostRetryUpdateResponse,
  type MachineEnvironmentList,
  type MachineEnvironmentReplace,
  type ProjectResponse,
  type SystemAttentionResponse,
  type SystemCliSkillsStatusResponse,
  type SystemConfigReloadResponse,
  type SystemConfigResponse,
  type SystemExecutionOptionsQuery,
  type SystemExecutionOptionsResponse,
  type SystemInstallCliSkillsRequest,
  type SystemInstallCliSkillsResponse,
  type SystemMachineProvider,
  type SystemProviderInfo,
  type SystemProviderStatesQuery,
  type SystemProviderStatesResponse,
  type SystemProvidersQuery,
  type SystemSkillUsageQuery,
  type SystemSkillUsageResponse,
  type SystemUsageAnalyticsQuery,
  type SystemUsageAnalyticsResponse,
  type SystemUsageLimitsQuery,
  type SystemVersionResponse,
  type SystemVoiceTranscriptionResponse,
  type SystemWorktreeStorageResponse,
  type ThemeCatalogResponse,
  type ThreadListResponse,
  type ThreadResponse,
  type ThreadTimelineResponse,
  type ThreadWithIncludesResponse,
  type UiPreferenceResponse,
  type UiPreferencesResponse,
  type UpdateHostRequest,
} from "@cloudroom/server-contract";
import { RoomRequestTimeoutError, type SdkRequestInit } from "../http.js";
import { boolStr, fetchExecutionOptions, stripUndefined, withSignal, type CreateSdkAreaArgs } from "./common.js";

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

export interface HostGetArgs {
  hostId: string;
  signal?: AbortSignal;
}
export interface HostDeleteArgs {
  hostId: string;
}
export interface HostUpdateArgs extends UpdateHostRequest {
  hostId: string;
}
export interface HostRetryUpdateArgs {
  hostId: string;
}
export interface HostActionArgs {
  hostId: string;
}
export interface HostDirectoryArgs extends HostDirectoryQuery {
  hostId: string;
  signal?: AbortSignal;
}
export interface HostCloneDefaultPathArgs extends HostCloneDefaultPathQuery {
  hostId: string;
  signal?: AbortSignal;
}
export interface HostPathsExistArgs extends HostPathsExistRequest {
  hostId: string;
  signal?: AbortSignal;
}
export interface HostPickFolderArgs extends HostPickFolderRequest {
  hostId: string;
  signal?: AbortSignal;
}
export interface HostProviderCliInstallArgs extends HostProviderCliInstallRequest {
  hostId: string;
}
export interface HostListArgs {
  includeCreating?: boolean;
  signal?: AbortSignal;
}
export interface MachineCreateArgs extends CreateMachineRequest {
  wait?: boolean;
  signal?: AbortSignal;
}
export interface MachineProviderListArgs {
  signal?: AbortSignal;
}

export type HostCreateJoinCodeResult = CreateHostJoinCodeResponse;
export type HostDeleteResult = HostDeleteResponse;
export type HostDirectoryResult = HostDirectoryListing;
export type HostGetResult = Host & { connectMachineId: string | null };
export type HostEnrollmentCommandResult = HostEnrollmentCommandResponse;
export type HostCloneDefaultPathResult = HostCloneDefaultPathResponse;
export type HostProviderCliInstallResult = HostProviderCliInstallEvent[];
export type HostListResult = Host[];
export type HostPathsExistResult = HostPathsExistResponse;
export type HostPickFolderResult = HostPickFolderResponse;
export type HostProviderCliStatusResult = HostProviderCliStatusResponse;
export type HostRetryUpdateResult = HostRetryUpdateResponse;
export type HostActionResult = HostActionResponse;
export type HostUpdateResult = Host;
export type MachineProviderListResult = SystemMachineProvider[];

export interface HostsArea {
  experimental_create(args: MachineCreateArgs): Promise<Host>;
  experimental_getEnrollmentCommand(args: HostGetArgs): Promise<HostEnrollmentCommandResult>;
  createJoinCode(): Promise<HostCreateJoinCodeResult>;
  delete(args: HostDeleteArgs): Promise<HostDeleteResult>;
  directory(args: HostDirectoryArgs): Promise<HostDirectoryResult>;
  get(args: HostGetArgs): Promise<HostGetResult>;
  cloneDefaultPath(args: HostCloneDefaultPathArgs): Promise<HostCloneDefaultPathResult>;
  installProviderCli(args: HostProviderCliInstallArgs): Promise<HostProviderCliInstallResult>;
  list(args?: HostListArgs): Promise<HostListResult>;
  experimental_listProviders(args?: MachineProviderListArgs): Promise<MachineProviderListResult>;
  pathsExist(args: HostPathsExistArgs): Promise<HostPathsExistResult>;
  pickFolder(args: HostPickFolderArgs): Promise<HostPickFolderResult>;
  providerCliStatus(args: HostGetArgs): Promise<HostProviderCliStatusResult>;
  experimental_resume(args: HostActionArgs): Promise<Host>;
  experimental_retryCleanup(args: HostActionArgs): Promise<HostActionResult>;
  experimental_forget(args: HostActionArgs): Promise<HostActionResult>;
  retryUpdate(args: HostRetryUpdateArgs): Promise<HostRetryUpdateResult>;
  experimental_suspend(args: HostActionArgs): Promise<Host>;
  experimental_reconcile(args: HostActionArgs): Promise<Host>;
  update(args: HostUpdateArgs): Promise<HostUpdateResult>;
}

export function createHostsArea({ transport }: CreateSdkAreaArgs): HostsArea {
  const h = () => transport.api.v1.hosts;
  const get = async ({ hostId, signal }: HostGetArgs) =>
    transport.readJson(h()[":id"].$get({ param: { id: hostId } }, ...withSignal(signal)));

  return {
    async experimental_create({ machineProviderId, inputs, key, wait, signal }) {
      let host = await transport.readJson(
        h().$post(
          { json: { machineProviderId, inputs, ...(key === undefined ? {} : { key }) } },
          ...withSignal(signal),
        ),
      );
      if (wait === false) return host;
      while (true) {
        signal?.throwIfAborted();
        if (host.lifecycle.phase === "active") return host;
        if (host.lifecycle.phase === "removing" || host.lifecycle.phase === "destroyed") {
          throw new Error(host.lifecycle.message ?? "Machine creation cancelled");
        }
        await new Promise<void>((r) => setTimeout(r, 1_000));
        host = await get({ hostId: host.id, signal });
      }
    },
    experimental_getEnrollmentCommand: async ({ hostId, signal }) =>
      transport.readJson(h()[":id"]["enrollment-command"].$get({ param: { id: hostId } }, ...withSignal(signal))),
    createJoinCode: async () => transport.readJson(h()["join-codes"].$post({ json: {} })),
    delete: ({ hostId }) =>
      transport.readJson(h()[":id"].$delete({ param: { id: hostId } })),
    directory: async ({ hostId, path, search, signal }) =>
      transport.readJson(h()[":id"].directory.$get({ param: { id: hostId }, query: { path, search } }, ...withSignal(signal))),
    get,
    cloneDefaultPath: async ({ hostId, projectId, signal }) =>
      transport.readJson(
        h()[":id"]["clone-default-path"].$get({ param: { id: hostId }, query: { projectId } }, ...withSignal(signal)),
      ),
    async installProviderCli({ hostId, provider, actionKind }) {
      const res = await transport.resolve(
        h()[":id"]["provider-clis"].install.$post({ param: { id: hostId }, json: { provider, actionKind } }),
      );
      const text: string = await res.text();
      const events: HostProviderCliInstallResult = [];
      for (const line of text.split(/\r?\n/u)) {
        if (line.trim().length === 0) continue;
        const parsed = JSON.parse(line) as {
          error?: { status?: unknown; body?: unknown };
        };
        // The server streams the install, so a failure after its headers arrives as the last line (#4444).
        if (typeof parsed.error?.status === "number") {
          const { status, body } = parsed.error;
          await transport.resolve(
            Promise.resolve(
              new Response(JSON.stringify(body), {
                status,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        }
        events.push(hostProviderCliInstallEventSchema.parse(parsed));
      }
      return events;
    },
    list: async (input) =>
      transport.readJson(
        h().$get({ query: stripUndefined({ includeCreating: boolStr(input?.includeCreating) }) }, ...withSignal(input?.signal)),
      ),
    async experimental_listProviders(input) {
      const res = await transport.readJson(
        transport.api.v1.system["machine-providers"].$get({}, ...withSignal(input?.signal)),
      );
      return res.providers;
    },
    pathsExist: async ({ hostId, paths, signal }) =>
      transport.readJson(h()[":id"].paths.exist.$post({ param: { id: hostId }, json: { paths } }, ...withSignal(signal))),
    pickFolder: async ({ hostId, clientHostId, signal }) =>
      transport.readJson(
        h()[":id"]["pick-folder"].$post({ param: { id: hostId }, json: { clientHostId } }, ...withSignal(signal)),
      ),
    providerCliStatus: async ({ hostId, signal }) =>
      transport.readJson(h()[":id"]["provider-clis"].status.$get({ param: { id: hostId } }, ...withSignal(signal))),
    experimental_resume: async ({ hostId }) => transport.readJson(h()[":id"].resume.$post({ param: { id: hostId } })),
    experimental_retryCleanup: async ({ hostId }) =>
      transport.readJson(h()[":id"]["retry-cleanup"].$post({ param: { id: hostId } })),
    experimental_forget: async ({ hostId }) => transport.readJson(h()[":id"].forget.$post({ param: { id: hostId } })),
    retryUpdate: async ({ hostId }) => transport.readJson(h()[":id"]["retry-update"].$post({ param: { id: hostId } })),
    experimental_reconcile: async ({ hostId }) => transport.readJson(h()[":id"].reconcile.$post({ param: { id: hostId } })),
    experimental_suspend: async ({ hostId }) => transport.readJson(h()[":id"].suspend.$post({ param: { id: hostId } })),
    update: async ({ hostId, name }) => transport.readJson(h()[":id"].$patch({ param: { id: hostId }, json: { name } })),
  };
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export type ProviderHostRoutingArgs =
  | { environmentId: string; hostId?: never }
  | { environmentId?: never; hostId: string }
  | { environmentId?: never; hostId?: never };

export type ProviderListArgs = ProviderHostRoutingArgs & {
  capability?: SystemProvidersQuery["capability"];
  providerId?: string;
  signal?: AbortSignal;
};
export type ProviderInstallableArgs = ProviderHostRoutingArgs & { signal?: AbortSignal };
export type ProviderModelsArgs = ProviderHostRoutingArgs & {
  providerId?: string;
  projectId?: string;
  signal?: AbortSignal;
};
export type ProviderRestartModelDiscoveryArgs = ProviderHostRoutingArgs & {
  providerId: string;
  projectId?: string;
  signal?: AbortSignal;
};

export type ProviderListResult = SystemProviderInfo[];
export type ProviderModelsResult = SystemExecutionOptionsResponse;

export interface ProvidersArea {
  list(args?: ProviderListArgs): Promise<ProviderListResult>;
  installable(args?: ProviderInstallableArgs): Promise<ProviderListResult>;
  /** Lists the models a new thread in this project gets (#1236). */
  models(args?: ProviderModelsArgs): Promise<ProviderModelsResult>;
  /** Restarts model discovery for the models a new thread in this project gets (#1236). */
  restartModelDiscovery(args: ProviderRestartModelDiscoveryArgs): Promise<ProviderModelsResult>;
}

export function createProvidersArea({ transport }: CreateSdkAreaArgs): ProvidersArea {
  return {
    list: async (input = {}) =>
      transport.readJson(
        transport.api.v1.system.providers.$get(
          {
            query: {
              capability: input.capability,
              environmentId: input.environmentId,
              hostId: input.hostId,
              providerId: input.providerId,
            },
          },
          ...withSignal(input.signal),
        ),
      ),
    installable: async (input = {}) =>
      transport.readJson(
        transport.api.v1.system.providers.installable.$get(
          { query: { environmentId: input.environmentId, hostId: input.hostId } },
          ...withSignal(input.signal),
        ),
      ),
    models: async (input = {}) => fetchExecutionOptions(transport, input),
    restartModelDiscovery: async ({ providerId, hostId, environmentId, projectId, signal }) =>
      transport.readJson(
        transport.api.v1.system["execution-options"].restart.$post(
          { json: { providerId, hostId, environmentId, projectId } },
          ...withSignal(signal),
        ),
      ),
  };
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

// Worst-case server path: two 3-minute attempts plus the 110 s website fallback (#1338).
const VOICE_TRANSCRIPTION_TIMEOUT_MS = 8 * 60_000;

export interface SystemAttentionArgs {
  signal?: AbortSignal;
}
export interface SystemConfigArgs {
  signal?: AbortSignal;
}
export interface SystemExecutionOptionsArgs extends SystemExecutionOptionsQuery {
  signal?: AbortSignal;
}
export interface SystemUsageLimitsArgs extends SystemUsageLimitsQuery {
  signal?: AbortSignal;
}
export interface SystemVersionArgs {
  force?: boolean;
  signal?: AbortSignal;
}
export interface SystemVoiceTranscriptionArgs {
  file: Blob;
  prompt?: string;
  signal?: AbortSignal;
}
export interface SystemSkillUsageArgs extends SystemSkillUsageQuery {
  signal?: AbortSignal;
}
export interface SystemUsageAnalyticsArgs extends SystemUsageAnalyticsQuery {
  signal?: AbortSignal;
}
export interface SystemWorktreeStorageArgs {
  includeUsage?: boolean;
  signal?: AbortSignal;
}
export interface SystemCliSkillsStatusArgs {
  hostIds?: readonly string[];
  signal?: AbortSignal;
}
export interface SystemProviderStatesArgs extends SystemProviderStatesQuery {
  signal?: AbortSignal;
}
export interface SystemUiPreferencesArgs {
  signal?: AbortSignal;
}
export interface SystemUpdateUiPreferenceArgs<Key extends UiPreferenceKey> {
  expectedRevision: number;
  key: Key;
  value: UiPreferenceValue<Key>;
}
export interface SystemResetUiPreferenceArgs<Key extends UiPreferenceKey> {
  key: Key;
}

export type SystemAttentionResult = SystemAttentionResponse;
export type SystemConfigResult = SystemConfigResponse;
export type SystemExecutionOptionsResult = SystemExecutionOptionsResponse;
export type SystemReloadConfigResult = SystemConfigReloadResponse;
export type SystemInstallCliSkillsArgs = SystemInstallCliSkillsRequest;
export type SystemCliSkillsStatusResult = SystemCliSkillsStatusResponse;
export type SystemInstallCliSkillsResult = SystemInstallCliSkillsResponse;
export type SystemVoiceTranscriptionResult = SystemVoiceTranscriptionResponse;
export type SystemUpdateExperimentsResult = Experiments;
export type SystemUpdateGeneralSettingsResult = AppSettings & { showUnhandledProviderEvents?: boolean };
export type SystemUpdateKeyboardSettingsResult = AppKeybindingOverrides;
export type SystemUsageLimitsResult = ProviderUsageResponse;
export type SystemProviderStatesResult = SystemProviderStatesResponse;
export type SystemVersionResult = SystemVersionResponse;
export type SystemUiPreferencesResult = UiPreferencesResponse;
export type SystemUiPreferenceResult<Key extends UiPreferenceKey> = UiPreferenceResponse<Key>;

export interface SystemUiPreferencesArea {
  list(args?: SystemUiPreferencesArgs): Promise<SystemUiPreferencesResult>;
  set<Key extends UiPreferenceKey>(args: SystemUpdateUiPreferenceArgs<Key>): Promise<SystemUiPreferenceResult<Key>>;
  reset<Key extends UiPreferenceKey>(args: SystemResetUiPreferenceArgs<Key>): Promise<SystemUiPreferenceResult<Key>>;
}

export interface SystemArea {
  machineEnvironment(): Promise<MachineEnvironmentList>;
  replaceMachineEnvironment(input: MachineEnvironmentReplace): Promise<MachineEnvironmentList>;
  attention(args?: SystemAttentionArgs): Promise<SystemAttentionResult>;
  config(args?: SystemConfigArgs): Promise<SystemConfigResult>;
  executionOptions(args?: SystemExecutionOptionsArgs): Promise<SystemExecutionOptionsResult>;
  cliSkillsStatus(args?: SystemCliSkillsStatusArgs): Promise<SystemCliSkillsStatusResult>;
  installCliSkills(args: SystemInstallCliSkillsArgs): Promise<SystemInstallCliSkillsResult>;
  reloadConfig(): Promise<SystemReloadConfigResult>;
  skillUsage(args?: SystemSkillUsageArgs): Promise<SystemSkillUsageResponse>;
  usageAnalytics(args: SystemUsageAnalyticsArgs): Promise<SystemUsageAnalyticsResponse>;
  worktreeStorage(args?: SystemWorktreeStorageArgs): Promise<SystemWorktreeStorageResponse>;
  transcribeVoice(args: SystemVoiceTranscriptionArgs): Promise<SystemVoiceTranscriptionResult>;
  uiPreferences: SystemUiPreferencesArea;
  updateExperiments(
    args: Partial<Experiments>,
  ): Promise<SystemUpdateExperimentsResult>;
  updateGeneralSettings(args: AppSettingsUpdate): Promise<SystemUpdateGeneralSettingsResult>;
  updateKeyboardSettings(args: AppKeybindingOverrides): Promise<SystemUpdateKeyboardSettingsResult>;
  providerStates(args?: SystemProviderStatesArgs): Promise<SystemProviderStatesResult>;
  usageLimits(args?: SystemUsageLimitsArgs): Promise<SystemUsageLimitsResult>;
  version(args?: SystemVersionArgs): Promise<SystemVersionResult>;
}

export function createSystemArea({ transport }: CreateSdkAreaArgs): SystemArea {
  const sys = () => transport.api.v1.system;
  const set = () => transport.api.v1.settings;
  const prefs = () => transport.api.v1.preferences.ui;

  const uiPreferences: SystemUiPreferencesArea = {
    list: async (input) => transport.readJson(prefs().$get({}, ...withSignal(input?.signal))),
    async set({ key, expectedRevision, value }) {
      const res = await transport.readJson(prefs()[":key"].$put({ param: { key }, json: { expectedRevision, value } }));
      return res as UiPreferenceResponse<typeof key>;
    },
    async reset({ key }) {
      const res = await transport.readJson(prefs()[":key"].$delete({ param: { key } }));
      return res as UiPreferenceResponse<typeof key>;
    },
  };

  return {
    uiPreferences,
    machineEnvironment: async () => transport.readJson(set()["machine-environment"].$get()),
    replaceMachineEnvironment: async (json) => transport.readJson(set()["machine-environment"].$put({ json })),
    attention: async (input) => transport.readJson(sys().attention.$get({}, ...withSignal(input?.signal))),
    config: async (input) => transport.readJson(sys().config.$get({}, ...withSignal(input?.signal))),
    executionOptions: async (input = {}) => fetchExecutionOptions(transport, input),
    cliSkillsStatus: async ({ hostIds, signal } = {}) =>
      transport.readJson(
        sys()["cli-skills"].$get(
          { query: hostIds === undefined ? {} : { hostIds: hostIds.join(",") } },
          ...withSignal(signal),
        ),
      ),
    installCliSkills: async (json) => transport.readJson(sys()["cli-skills"].install.$post({ json })),
    reloadConfig: async () => transport.readJson(sys().config.reload.$post()),
    skillUsage: async ({ signal, ...query } = {}) =>
      transport.readJson(sys()["skill-usage"].$get({ query }, ...withSignal(signal))),
    usageAnalytics: async ({ signal, ...query }) =>
      transport.readJson(sys()["usage-analytics"].$get({ query }, ...withSignal(signal))),
    worktreeStorage: async ({ includeUsage, signal } = {}) =>
      transport.readJson(
        sys()["worktree-storage"].$get(
          { query: includeUsage ? { includeUsage: "1" } : {} },
          ...withSignal(signal),
        ),
      ),
    async transcribeVoice({ file, prompt, signal }) {
      if (file.size === 0) throw new Error("Audio file must not be empty");
      const form = new FormData();
      form.set("file", file);
      if (prompt !== undefined) form.set("prompt", prompt);
      const base = transport.baseUrl.replace(/\/$/u, "");
      const init: SdkRequestInit = {
        method: "POST",
        body: form,
        signal,
        timeoutMs: VOICE_TRANSCRIPTION_TIMEOUT_MS,
      };
      const res = await transport.resolve(transport.fetch(`${base}/api/v1/system/voice-transcription`, init));
      return systemVoiceTranscriptionResponseSchema.parse(await res.json());
    },
    updateExperiments: async (json) => transport.readJson(set().experiments.$put({ json })),
    updateGeneralSettings: async (json) => transport.readJson(set().general.$put({ json })),
    updateKeyboardSettings: async (json) => transport.readJson(set().keyboard.$put({ json })),
    providerStates: async ({ environmentId, hostId, providerId, signal } = {}) =>
      transport.readJson(
        sys().providers.state.$get({ query: { environmentId, hostId, providerId } }, ...withSignal(signal)),
      ),
    usageLimits: async ({ hostId, providerId, signal } = {}) =>
      transport.readJson(sys()["usage-limits"].$get({ query: { hostId, providerId } }, ...withSignal(signal))),
    version: async (input) =>
      transport.readJson(
        sys().version.$get(
          { query: input?.force === undefined ? {} : { force: input.force ? "true" : "false" } },
          ...withSignal(input?.signal),
        ),
      ),
  };
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

export type ThemeGetResult = AppTheme;
export type ThemeCatalogResult = ThemeCatalogResponse;
export type ThemeSetInput = AppThemeSelection;
export type ThemeSetResult = AppTheme;
export type ThemeResolveResult = AppTheme;
export interface ThemeCatalogArgs {
  signal?: AbortSignal;
}
export interface ThemeGetArgs {
  signal?: AbortSignal;
}
export interface ThemeResolveArgs {
  themeId: string;
  signal?: AbortSignal;
}

export interface ThemeArea {
  get(args?: ThemeGetArgs): Promise<ThemeGetResult>;
  catalog(args?: ThemeCatalogArgs): Promise<ThemeCatalogResult>;
  resolve(args: ThemeResolveArgs): Promise<ThemeResolveResult>;
  set(selection: ThemeSetInput): Promise<ThemeSetResult>;
  set(themeId: string): Promise<ThemeSetResult>;
}

export function createThemeArea({ transport }: CreateSdkAreaArgs): ThemeArea {
  return {
    async get(input = {}) {
      const cfg = await transport.readJson(transport.api.v1.system.config.$get({}, ...withSignal(input.signal)));
      return cfg.appearance;
    },
    catalog: async (input = {}) =>
      transport.readJson(transport.api.v1.settings.themes.$get({}, ...withSignal(input.signal))),
    resolve: async ({ themeId, signal }) =>
      transport.readJson(transport.api.v1.settings.themes[":id"].$get({ param: { id: themeId } }, ...withSignal(signal))),
    async set(input) {
      if (typeof input === "string") {
        const current = (await transport.readJson(transport.api.v1.system.config.$get())).appearance;
        return transport.readJson(
          transport.api.v1.settings.appearance.$put({
            json: { themeId: input, faviconColor: current.faviconColor },
          }),
        );
      }
      return transport.readJson(transport.api.v1.settings.appearance.$put({ json: input }));
    },
  };
}

// ---------------------------------------------------------------------------
// Experimental Desktop Browsers
// ---------------------------------------------------------------------------

export type {
  ExperimentalDesktopBrowserAcquireInput,
  ExperimentalDesktopBrowserCapture,
  ExperimentalDesktopBrowserConnection,
  ExperimentalDesktopBrowserCreateInput,
  ExperimentalDesktopBrowserCreated,
  ExperimentalDesktopBrowserHostRequest,
  ExperimentalDesktopBrowserImportCookiesInput,
  ExperimentalDesktopBrowserImportOutcome,
  ExperimentalDesktopBrowserImportSources,
  ExperimentalDesktopBrowserInstanceRequest,
  ExperimentalDesktopBrowserInstances,
  ExperimentalDesktopBrowserLease,
  ExperimentalDesktopBrowserLeaseRequest,
  ExperimentalDesktopBrowserScope,
  ExperimentalDesktopBrowserTabRequest,
  ExperimentalDesktopBrowserTabs,
};

export interface ExperimentalDesktopBrowsersArea {
  listInstances(input: ExperimentalDesktopBrowserHostRequest): Promise<ExperimentalDesktopBrowserInstances>;
  listTabs(input: ExperimentalDesktopBrowserScope): Promise<ExperimentalDesktopBrowserTabs>;
  createTab(input: ExperimentalDesktopBrowserCreateInput): Promise<ExperimentalDesktopBrowserCreated>;
  acquireControl(input: ExperimentalDesktopBrowserAcquireInput): Promise<ExperimentalDesktopBrowserLease>;
  openConnection(input: ExperimentalDesktopBrowserLeaseRequest): Promise<ExperimentalDesktopBrowserConnection>;
  releaseControl(input: ExperimentalDesktopBrowserLeaseRequest): Promise<{ ok: true }>;
  revealTab(input: ExperimentalDesktopBrowserTabRequest): Promise<{ ok: true }>;
  closeTab(input: ExperimentalDesktopBrowserTabRequest): Promise<{ ok: true }>;
  captureTab(input: ExperimentalDesktopBrowserTabRequest): Promise<ExperimentalDesktopBrowserCapture>;
  listImportSources(input: ExperimentalDesktopBrowserInstanceRequest): Promise<ExperimentalDesktopBrowserImportSources>;
  importCookies(input: ExperimentalDesktopBrowserImportCookiesInput): Promise<ExperimentalDesktopBrowserImportOutcome>;
  subscribe(
    input: ExperimentalDesktopBrowserScope & {
      onChange: (result: ExperimentalDesktopBrowserTabs) => void;
      onError: (error: Error) => void;
    },
  ): { dispose(): void };
}

export function createDesktopBrowsersArea({ transport }: CreateSdkAreaArgs): ExperimentalDesktopBrowsersArea {
  const b = () => transport.api.v1["desktop-browsers"];
  const listTabs = (json: ExperimentalDesktopBrowserScope) => transport.readJson(b().tabs.$post({ json }));
  return {
    listInstances: async (json) => transport.readJson(b().instances.$post({ json })),
    listTabs,
    createTab: async (json) => transport.readJson(b().create.$post({ json })),
    acquireControl: async (json) => transport.readJson(b().acquire.$post({ json })),
    openConnection: async (json) => transport.readJson(b().connection.$post({ json })),
    releaseControl: async (json) => transport.readJson(b().release.$post({ json })),
    revealTab: async (json) => transport.readJson(b().reveal.$post({ json })),
    closeTab: async (json) => transport.readJson(b().close.$post({ json })),
    captureTab: async (json) => transport.readJson(b().capture.$post({ json })),
    listImportSources: async (json) => transport.readJson(b()["import-sources"].$post({ json })),
    importCookies: async (json) => transport.readJson(b()["import-cookies"].$post({ json })),
    subscribe(input) {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let lastKey = "";
      const scope: ExperimentalDesktopBrowserScope = {
        hostId: input.hostId,
        instanceId: input.instanceId,
        generation: input.generation,
        threadId: input.threadId,
      };
      const tick = async () => {
        try {
          const tabs = await listTabs(scope);
          const key = JSON.stringify(tabs);
          if (!stopped && key !== lastKey) {
            lastKey = key;
            input.onChange(tabs);
          }
        } catch (err) {
          if (!stopped) input.onError(err instanceof Error ? err : new Error(String(err)));
        } finally {
          if (!stopped) timer = setTimeout(() => void tick(), 2_000);
        }
      };
      void tick();
      return {
        dispose() {
          stopped = true;
          clearTimeout(timer);
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export interface StatusGetArgs {
  projectId?: string;
  signal?: AbortSignal;
  threadId?: string;
}
export interface StatusThreadSummary {
  archivedAt: number | null;
  environmentId: string | null;
  id: string;
  parentThreadId: string | null;
  pinnedAt: number | null;
  projectId: string;
  status: ThreadStatus;
  title: string | null;
}
export type StatusProject = ProjectResponse;
export type StatusSourceThread = ThreadResponse | ThreadWithIncludesResponse;
export type StatusChildThreads = ThreadListResponse;
export type StatusTimeline = ThreadTimelineResponse;
export interface StatusResult {
  childThreads: StatusChildThreads | null;
  pendingTodos: ThreadTimelinePendingTodos | null;
  project: StatusProject | null;
  thread: StatusThreadSummary | null;
}
export interface StatusArea {
  get(args?: StatusGetArgs): Promise<StatusResult>;
}

async function ignoreNonTimeout<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof RoomRequestTimeoutError) throw err;
    return null;
  }
}

export function createStatusArea({ transport }: CreateSdkAreaArgs): StatusArea {
  return {
    async get({ projectId, threadId, signal } = {}) {
      const [project, thread] = await Promise.all([
        projectId
          ? ignoreNonTimeout(() =>
              transport.readJson(transport.api.v1.projects[":id"].$get({ param: { id: projectId } }, ...withSignal(signal))),
            )
          : Promise.resolve(null),
        threadId
          ? ignoreNonTimeout(() =>
              transport.readJson(transport.api.v1.threads[":id"].$get({ param: { id: threadId } }, ...withSignal(signal))),
            )
          : Promise.resolve(null),
      ]);
      const [pendingTodos, childThreads] = thread
        ? await Promise.all([
            ignoreNonTimeout(async () => {
              const tl: StatusTimeline = await transport.readJson(
                transport.api.v1.threads[":id"].timeline.$get(
                  { param: { id: thread.id }, query: { summaryOnly: "true" } },
                  ...withSignal(signal),
                ),
              );
              return tl.pendingTodos;
            }),
            ignoreNonTimeout(() =>
              transport.readJson(
                transport.api.v1.threads.$get({ query: { parentThreadId: thread.id } }, ...withSignal(signal)),
              ),
            ),
          ])
        : [null, null];

      return {
        childThreads,
        pendingTodos,
        project,
        thread: thread
          ? {
              archivedAt: thread.archivedAt ?? null,
              environmentId: thread.environmentId ?? null,
              id: thread.id,
              parentThreadId: thread.parentThreadId ?? null,
              pinnedAt: thread.pinnedAt,
              projectId: thread.projectId,
              status: thread.status,
              title: thread.title ?? null,
            }
          : null,
      };
    },
  };
}
