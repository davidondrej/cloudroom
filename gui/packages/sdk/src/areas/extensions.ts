import { jsonValueSchema, type JsonValue } from "@cloudroom/domain";
import {
  installedPluginSchema,
  pluginApplyUpdateRequestSchema,
  pluginApplyUpdateResultSchema,
  pluginCatalogInstallPlanResponseSchema,
  pluginCatalogInstallRequestSchema,
  pluginCatalogSearchResponseSchema,
  pluginCatalogStatusResponseSchema,
  pluginInstallRequestSchema,
  pluginMarketplaceAddRequestSchema,
  pluginMarketplaceListResponseSchema,
  pluginMarketplaceMutationResponseSchema,
  pluginMarketplaceNameSchema,
  pluginMarketplaceRefreshRequestSchema,
  pluginMarketplaceRefreshResponseSchema,
  pluginMarketplaceRemoveResponseSchema,
  pluginRemoveResponseSchema,
  pluginRpcDiscoveryQuerySchema,
  pluginRpcDiscoveryResponseSchema,
  pluginSafeModeRequestSchema,
  pluginSafeModeResponseSchema,
  pluginSafeModeUpdateResponseSchema,
  pluginSettingsResponseSchema,
  pluginSettingsUpdateRequestSchema,
  pluginSourceDetailSchema,
  pluginTokenRequestSchema,
  pluginTokenResponseSchema,
  pluginUpdateCheckRequestSchema,
  pluginUpdateCheckResponseSchema,
  registryRepositoryStarsSchema,
  registrySkillDetailSchema,
  registrySkillEntriesRequestSchema,
  registrySkillEntriesResponseSchema,
  registrySkillInstallRequestSchema,
  registrySkillInstallResponseSchema,
  registrySkillSchema,
  registrySkillsPageSchema,
  teamSkillAddedSchema,
  teamSkillAddSchema,
  teamSkillListSchema,
  teamSkillNameSchema,
  teamSkillShareSchema,
  teamSkillTextSchema,
  type DeleteSkillRequest,
  type InstalledPlugin,
  type PluginApplyUpdateResult as PluginApplyUpdateContract,
  type PluginCatalogInstallPlan as PluginCatalogInstallPlanContract,
  type PluginCatalogResolvedSource,
  type PluginCatalogSearchResponse as PluginCatalogSearchResponseContract,
  type PluginCatalogSearchResult as PluginCatalogSearchContract,
  type PluginCatalogStatus as PluginCatalogStatusContract,
  type PluginListResponse,
  type PluginMarketplace as PluginMarketplaceContract,
  type PluginMarketplaceRefreshResult as PluginMarketplaceRefreshContract,
  type PluginReloadResponse,
  type PluginRemoveResponse,
  type PluginRpcDiscoveryQuery,
  type PluginSafeModeResponse,
  type PluginSafeModeUpdateResponse,
  type PluginSettingsResponse,
  type PluginSourceDetail,
  type PluginSourceSelection,
  type PluginTokenResponse,
  type PluginUpdateCheckEntry,
  type PublishedPluginRpcMethod,
  type TeamSkillAdded,
  type TeamSkillList,
  type TeamSkillText,
  type RegistryRepositoryStars,
  type RegistrySkill,
  type RegistrySkillDetail,
  type RegistrySkillEntriesResponse,
  type RegistrySkillInstallResponse,
  type RegistrySkillsPage,
  type SkillContentResponse,
  type SkillFilesResponse,
  type SkillListResponse,
} from "@cloudroom/server-contract";
import { z } from "zod";
import { fetchValidated, jsonPostInit, withSignal, type CreateSdkAreaArgs } from "./common.js";

// ---------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------

// Tolerate older servers missing newer installed-plugin response fields.
const installedPluginCompatSchema = installedPluginSchema.extend({
  screenshots: installedPluginSchema.shape.screenshots.default([]),
  collections: installedPluginSchema.shape.collections.default([]),
  providerIds: z.array(z.string()).default([]),
  icons: z.record(z.string(), z.string()).default({}),
});

const listRespSchema = z.object({ plugins: z.array(installedPluginCompatSchema) });
const installRespSchema = z.object({ ok: z.literal(true), plugin: installedPluginCompatSchema });
const reloadRespSchema = z.object({ ok: z.literal(true), plugins: z.array(installedPluginCompatSchema) });
const catalogSearchCompatSchema = pluginCatalogSearchResponseSchema.extend({
  collections: pluginCatalogSearchResponseSchema.shape.collections.default([]),
});
const rpcEnvelopeSchema = z.object({ ok: z.literal(true), result: jsonValueSchema });

export const pluginMutationResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  plugin: installedPluginCompatSchema.optional(),
  plugins: z.array(installedPluginCompatSchema).optional(),
});
export type PluginMutationResponse = z.infer<typeof pluginMutationResponseSchema>;

export interface PluginIdArgs {
  pluginId: string;
}
export interface PluginInstallArgs {
  source: string;
  subdirectory?: string;
  plugin?: string;
}
export interface PluginCatalogInstallArgs {
  entryId: string;
  marketplace?: string;
  confirmedSource?: PluginCatalogResolvedSource;
}
export interface PluginCatalogInstallPlanArgs {
  entryId: string;
  marketplace?: string;
  signal?: AbortSignal;
}
export interface PluginMarketplaceAddArgs {
  source: string;
}
export interface PluginMarketplaceListArgs {
  signal?: AbortSignal;
}
export interface PluginMarketplaceRefreshArgs {
  name?: string;
  signal?: AbortSignal;
}
export interface PluginMarketplaceRemoveArgs {
  name: string;
}
export interface PluginReloadArgs {
  pluginId?: string;
}
export interface PluginSettingsUpdateArgs extends PluginIdArgs {
  values: Record<string, JsonValue>;
}
export interface PluginTokenArgs extends PluginIdArgs {
  rotate?: boolean;
}
export interface PluginCheckUpdatesArgs {
  pluginId?: string;
  signal?: AbortSignal;
}
export interface PluginRpcArgs<TOutput> extends PluginIdArgs {
  signal?: AbortSignal;
  input?: JsonValue;
  method: string;
  outputSchema: z.ZodType<TOutput>;
}
export interface PluginCatalogSearchArgs {
  query: string;
  signal?: AbortSignal;
}
export interface PluginCatalogStatusArgs {
  signal?: AbortSignal;
}
export interface PluginGetSettingsArgs extends PluginIdArgs {
  signal?: AbortSignal;
}
export interface PluginGetSourceArgs extends PluginIdArgs {
  signal?: AbortSignal;
}
export interface PluginListArgs {
  signal?: AbortSignal;
}
export interface PluginListUpdateResultsArgs {
  signal?: AbortSignal;
}
export interface PluginGetSafeModeArgs {
  signal?: AbortSignal;
}
export interface PluginSetSafeModeArgs {
  enabled: boolean;
}

export type PluginDisableResult = InstalledPlugin;
export type PluginEnableResult = InstalledPlugin;
export type PluginGetSettingsResult = PluginSettingsResponse;
export type PluginInstallResult = InstalledPlugin;
export type PluginListResult = PluginListResponse;
export type PluginReloadResult = PluginReloadResponse;
export type PluginRemoveResult = PluginRemoveResponse;
export type PluginSafeModeResult = PluginSafeModeResponse;
export type PluginSetSafeModeResult = PluginSafeModeUpdateResponse;
export type PluginTokenResult = PluginTokenResponse;
export type PluginUpdateSettingsResult = PluginSettingsResponse;
export type PluginGetSourceResult = PluginSourceDetail;
export type PluginCheckUpdatesResult = PluginUpdateCheckEntry[];
export type PluginApplyUpdateResult = PluginApplyUpdateContract;
export type PluginCatalogStatusResult = PluginCatalogStatusContract;
export type PluginCatalogSearchEntry = PluginCatalogSearchContract;
export type PluginCatalogSearchResult = PluginCatalogSearchResponseContract;
export type PluginCatalogInstallPlanResult = PluginCatalogInstallPlanContract;
export type PluginMarketplaceListResult = PluginMarketplaceContract[];
export type PluginMarketplaceAddResult = PluginMarketplaceContract;
export type PluginMarketplaceRefreshResult = PluginMarketplaceRefreshContract[];
export interface PluginMarketplaceRemoveResult {
  convertedPluginIds: string[];
}

export interface PluginCatalogArea {
  install(args: PluginCatalogInstallArgs): Promise<PluginInstallResult>;
  installPlan(args: PluginCatalogInstallPlanArgs): Promise<PluginCatalogInstallPlanResult>;
  search(args: PluginCatalogSearchArgs): Promise<PluginCatalogSearchResult>;
  status(args?: PluginCatalogStatusArgs): Promise<PluginCatalogStatusResult>;
}
export interface PluginMarketplacesArea {
  add(args: PluginMarketplaceAddArgs): Promise<PluginMarketplaceAddResult>;
  list(args?: PluginMarketplaceListArgs): Promise<PluginMarketplaceListResult>;
  refresh(args?: PluginMarketplaceRefreshArgs): Promise<PluginMarketplaceRefreshResult>;
  remove(args: PluginMarketplaceRemoveArgs): Promise<PluginMarketplaceRemoveResult>;
}
export interface PluginsArea {
  experimental_discoverRpc(args?: PluginRpcDiscoveryQuery): Promise<PublishedPluginRpcMethod[]>;
  experimental_getSafeMode(args?: PluginGetSafeModeArgs): Promise<PluginSafeModeResult>;
  experimental_setSafeMode(args: PluginSetSafeModeArgs): Promise<PluginSetSafeModeResult>;
  applyUpdate(args: PluginIdArgs): Promise<PluginApplyUpdateResult>;
  callRpc<TOutput>(args: PluginRpcArgs<TOutput>): Promise<TOutput>;
  checkUpdates(args?: PluginCheckUpdatesArgs): Promise<PluginCheckUpdatesResult>;
  catalog: PluginCatalogArea;
  marketplaces: PluginMarketplacesArea;
  disable(args: PluginIdArgs): Promise<PluginDisableResult>;
  enable(args: PluginIdArgs): Promise<PluginEnableResult>;
  getSettings(args: PluginGetSettingsArgs): Promise<PluginGetSettingsResult>;
  getSource(args: PluginGetSourceArgs): Promise<PluginGetSourceResult>;
  install(args: PluginInstallArgs): Promise<PluginInstallResult>;
  list(args?: PluginListArgs): Promise<PluginListResult>;
  listUpdateResults(args?: PluginListUpdateResultsArgs): Promise<PluginCheckUpdatesResult>;
  reload(args?: PluginReloadArgs): Promise<PluginReloadResult>;
  remove(args: PluginIdArgs): Promise<PluginRemoveResult>;
  token(args: PluginTokenArgs): Promise<PluginTokenResult>;
  updateSettings(args: PluginSettingsUpdateArgs): Promise<PluginUpdateSettingsResult>;
}

const nonEmptyId = z.string().min(1);
const pluginRoute = (pluginId: string, tail = "") => `/api/v1/plugins/${encodeURIComponent(nonEmptyId.parse(pluginId))}${tail}`;

export function createPluginsArea({ transport }: CreateSdkAreaArgs): PluginsArea {
  const req = <T>(path: string, schema: z.ZodType<T>, init?: RequestInit) => fetchValidated(transport, path, schema, init);

  const catalog: PluginCatalogArea = {
    async install(input) {
      const body = pluginCatalogInstallRequestSchema.parse(input);
      return (await req("/api/v1/plugin-catalog/install", installRespSchema, jsonPostInit("POST", body))).plugin;
    },
    async installPlan({ entryId, marketplace, signal }) {
      const body = pluginCatalogInstallRequestSchema.parse(
        marketplace === undefined ? { entryId } : { entryId, marketplace },
      );
      const qs = new URLSearchParams({ entryId: body.entryId });
      if (body.marketplace !== undefined) qs.set("marketplace", body.marketplace);
      return (await req(`/api/v1/plugin-catalog/install-plan?${qs}`, pluginCatalogInstallPlanResponseSchema, { signal })).plan;
    },
    search: async ({ query, signal }) =>
      req(`/api/v1/plugin-catalog/search?q=${encodeURIComponent(z.string().parse(query))}`, catalogSearchCompatSchema, { signal }),
    async status({ signal } = {}) {
      return (await req("/api/v1/plugin-catalog", pluginCatalogStatusResponseSchema, { signal })).catalog;
    },
  };

  const marketplaces: PluginMarketplacesArea = {
    async add(input) {
      const body = pluginMarketplaceAddRequestSchema.parse(input);
      return (await req("/api/v1/marketplaces", pluginMarketplaceMutationResponseSchema, jsonPostInit("POST", body))).marketplace;
    },
    async list({ signal } = {}) {
      return (await req("/api/v1/marketplaces", pluginMarketplaceListResponseSchema, { signal })).marketplaces;
    },
    async refresh({ name, signal } = {}) {
      const body = pluginMarketplaceRefreshRequestSchema.parse(name === undefined ? {} : { name });
      return (await req("/api/v1/marketplaces/refresh", pluginMarketplaceRefreshResponseSchema, jsonPostInit("POST", body, signal))).results;
    },
    async remove({ name }) {
      const valid = pluginMarketplaceNameSchema.parse(name);
      const res = await req(`/api/v1/marketplaces/${encodeURIComponent(valid)}`, pluginMarketplaceRemoveResponseSchema, {
        method: "DELETE",
      });
      return { convertedPluginIds: res.convertedPluginIds };
    },
  };

  return {
    catalog,
    marketplaces,
    applyUpdate: async ({ pluginId }) =>
      req(pluginRoute(pluginId, "/update"), pluginApplyUpdateResultSchema, jsonPostInit("POST", pluginApplyUpdateRequestSchema.parse({}))),
    async experimental_discoverRpc(input = {}) {
      const q = pluginRpcDiscoveryQuerySchema.parse(input);
      const qs = new URLSearchParams();
      if (q.pluginId !== undefined) qs.set("pluginId", q.pluginId);
      if (q.method !== undefined) qs.set("method", q.method);
      return req(`/api/v1/plugins/rpc?${qs}`, pluginRpcDiscoveryResponseSchema);
    },
    async callRpc({ pluginId, method, input, outputSchema, signal }) {
      const env = await req(
        pluginRoute(pluginId, `/rpc/${encodeURIComponent(method)}`),
        rpcEnvelopeSchema,
        jsonPostInit("POST", input ?? null, signal),
      );
      return outputSchema.parse(env.result);
    },
    async checkUpdates({ pluginId, signal } = {}) {
      const body = pluginUpdateCheckRequestSchema.parse(pluginId === undefined ? {} : { id: pluginId });
      return (await req("/api/v1/plugins/updates/check", pluginUpdateCheckResponseSchema, jsonPostInit("POST", body, signal))).results;
    },
    experimental_getSafeMode: async ({ signal } = {}) => req("/api/v1/plugins/safe-mode", pluginSafeModeResponseSchema, { signal }),
    experimental_setSafeMode: async ({ enabled }) =>
      req("/api/v1/plugins/safe-mode", pluginSafeModeUpdateResponseSchema, jsonPostInit("PUT", pluginSafeModeRequestSchema.parse({ enabled }))),
    async disable({ pluginId }) {
      return (await req(pluginRoute(pluginId, "/disable"), installRespSchema, jsonPostInit("POST", {}))).plugin;
    },
    async enable({ pluginId }) {
      return (await req(pluginRoute(pluginId, "/enable"), installRespSchema, jsonPostInit("POST", {}))).plugin;
    },
    getSettings: async ({ pluginId, signal }) => req(pluginRoute(pluginId, "/settings"), pluginSettingsResponseSchema, { signal }),
    getSource: async ({ pluginId, signal }) => req(pluginRoute(pluginId, "/source"), pluginSourceDetailSchema, { signal }),
    async install({ source, subdirectory, plugin }) {
      if (subdirectory !== undefined && plugin !== undefined) {
        throw new Error("plugin install accepts subdirectory or plugin, not both");
      }
      const selection: PluginSourceSelection | undefined =
        subdirectory !== undefined
          ? { kind: "subdirectory", path: subdirectory }
          : plugin !== undefined
            ? { kind: "entry", name: plugin }
            : undefined;
      const body = selection === undefined ? { source } : { source, selection };
      pluginInstallRequestSchema.parse(body);
      return (await req("/api/v1/plugins/install", installRespSchema, jsonPostInit("POST", body))).plugin;
    },
    list: async ({ signal } = {}) => req("/api/v1/plugins", listRespSchema, { signal }),
    async listUpdateResults({ signal } = {}) {
      return (await req("/api/v1/plugins/updates", pluginUpdateCheckResponseSchema, { signal })).results;
    },
    async reload({ pluginId } = {}) {
      const q = pluginId ? `?id=${encodeURIComponent(nonEmptyId.parse(pluginId))}` : "";
      return req(`/api/v1/plugins/reload${q}`, reloadRespSchema, jsonPostInit("POST", {}));
    },
    remove: async ({ pluginId }) => req(pluginRoute(pluginId), pluginRemoveResponseSchema, { method: "DELETE" }),
    token: async ({ pluginId, rotate }) =>
      req(pluginRoute(pluginId, "/token"), pluginTokenResponseSchema, jsonPostInit("POST", pluginTokenRequestSchema.parse({ rotate: rotate ?? false }))),
    updateSettings: async ({ pluginId, values }) =>
      req(pluginRoute(pluginId, "/settings"), pluginSettingsResponseSchema, jsonPostInit("PUT", pluginSettingsUpdateRequestSchema.parse({ values }))),
  };
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export interface SkillWorkspaceArgs {
  projectId: string;
  environmentId: string | null;
}
export interface SkillListArgs extends SkillWorkspaceArgs {
  signal?: AbortSignal;
}
export interface SkillIdentityArgs extends SkillListArgs {
  skillId: string;
}
export interface SkillContentArgs extends SkillIdentityArgs {
  path: string;
}
export interface SkillUpdateArgs extends SkillWorkspaceArgs {
  skillId: string;
  content: string;
  revision: string;
}
export interface SkillDeleteArgs extends SkillWorkspaceArgs {
  skillId: string;
}
export interface AbortableArgs {
  signal?: AbortSignal;
}
export interface RegistrySkillsSearchArgs extends AbortableArgs {
  query?: string;
  page?: number;
  perPage?: number;
}
export interface RegistrySkillIdArgs extends AbortableArgs {
  registrySkillId: string;
}
export interface RegistrySkillEntriesArgs extends AbortableArgs {
  registrySkillIds: readonly string[];
}
export interface RegistrySkillSourceArgs extends AbortableArgs {
  source: string;
  skillId: string;
}
export interface RegistryRepositoryArgs extends AbortableArgs {
  source: string;
}
export interface RegistrySkillInstallArgs {
  registrySkillId: string;
}

export interface SkillsRegistryArea {
  detail(args: RegistrySkillSourceArgs): Promise<RegistrySkillDetail>;
  entries(args: RegistrySkillEntriesArgs): Promise<RegistrySkillEntriesResponse>;
  get(args: RegistrySkillIdArgs): Promise<RegistrySkill>;
  install(args: RegistrySkillInstallArgs): Promise<RegistrySkillInstallResponse>;
  repositoryStars(args: RegistryRepositoryArgs): Promise<RegistryRepositoryStars>;
  search(args?: RegistrySkillsSearchArgs): Promise<RegistrySkillsPage>;
}
/** Skills shared inside the user's organization. `add` takes the user's own click in the app. */
export interface TeamSkillsArea {
  add(args: { name: string; hash: string }): Promise<TeamSkillAdded>;
  list(args?: AbortableArgs): Promise<TeamSkillList>;
  share(args: { name: string } | { skillId: string }): Promise<TeamSkillList>;
  stop(args: { name: string }): Promise<TeamSkillList>;
  text(args: { name: string } & AbortableArgs): Promise<TeamSkillText>;
}
export interface SkillsArea {
  getContent(args: SkillContentArgs): Promise<SkillContentResponse>;
  list(args: SkillListArgs): Promise<SkillListResponse>;
  listFiles(args: SkillIdentityArgs): Promise<SkillFilesResponse>;
  registry: SkillsRegistryArea;
  remove(args: SkillDeleteArgs): Promise<{ deletedPath: string }>;
  team: TeamSkillsArea;
  update(args: SkillUpdateArgs): Promise<{ filePath: string; revision: string }>;
}

export function createSkillsArea({ transport }: CreateSdkAreaArgs): SkillsArea {
  const req = <T>(path: string, schema: { parse(v: unknown): T }, init?: RequestInit) =>
    fetchValidated(transport, path, schema, init);

  const registry: SkillsRegistryArea = {
    detail: async ({ source, skillId, signal }) =>
      req(`/api/v1/skills-registry/detail?${new URLSearchParams({ source, skillId })}`, registrySkillDetailSchema, { signal }),
    entries: async ({ registrySkillIds, signal }) =>
      req(
        "/api/v1/skills-registry/entries",
        registrySkillEntriesResponseSchema,
        jsonPostInit("POST", registrySkillEntriesRequestSchema.parse({ ids: [...registrySkillIds] }), signal),
      ),
    get: async ({ registrySkillId, signal }) =>
      req(`/api/v1/skills-registry/entry?${new URLSearchParams({ id: registrySkillId })}`, registrySkillSchema, { signal }),
    install: async (input) =>
      req(
        "/api/v1/skills-registry/install",
        registrySkillInstallResponseSchema,
        jsonPostInit("POST", registrySkillInstallRequestSchema.parse(input)),
      ),
    repositoryStars: async ({ source, signal }) =>
      req(`/api/v1/skills-registry/repository-stars?${new URLSearchParams({ source })}`, registryRepositoryStarsSchema, { signal }),
    search: async ({ page, perPage, query, signal } = {}) => {
      const qs = new URLSearchParams({ page: String(page ?? 0), perPage: String(perPage ?? 24) });
      if (query?.trim()) qs.set("q", query.trim());
      return req(`/api/v1/skills-registry?${qs}`, registrySkillsPageSchema, { signal });
    },
  };

  const team: TeamSkillsArea = {
    add: async (input) => req("/api/v1/team-skills/add", teamSkillAddedSchema, jsonPostInit("POST", teamSkillAddSchema.parse(input))),
    list: async ({ signal } = {}) => req("/api/v1/team-skills", teamSkillListSchema, { signal }),
    share: async (input) => req("/api/v1/team-skills/share", teamSkillListSchema, jsonPostInit("POST", teamSkillShareSchema.parse(input))),
    stop: async (input) => req("/api/v1/team-skills/stop", teamSkillListSchema, jsonPostInit("POST", teamSkillNameSchema.parse(input))),
    text: async ({ name, signal }) => req(`/api/v1/team-skills/text?${new URLSearchParams({ name })}`, teamSkillTextSchema, { signal }),
  };

  const projSkills = () => transport.api.v1.projects[":id"].skills;
  return {
    registry,
    team,
    getContent: async ({ projectId, skillId, path, environmentId, signal }) =>
      transport.readJson(
        projSkills().content.$get(
          { param: { id: projectId }, query: { skillId, path, environmentId: environmentId ?? "" } },
          ...withSignal(signal),
        ),
      ),
    list: async ({ projectId, environmentId, signal }) =>
      transport.readJson(
        projSkills().$get({ param: { id: projectId }, query: { environmentId: environmentId ?? "" } }, ...withSignal(signal)),
      ),
    listFiles: async ({ projectId, skillId, environmentId, signal }) =>
      transport.readJson(
        projSkills().files.$get(
          { param: { id: projectId }, query: { skillId, environmentId: environmentId ?? "" } },
          ...withSignal(signal),
        ),
      ),
    remove: async ({ projectId, skillId, environmentId }) => {
      const json: DeleteSkillRequest = { skillId, environmentId };
      return transport.readJson(projSkills().$delete({ param: { id: projectId }, json }));
    },
    update: async ({ projectId, skillId, environmentId, content, revision }) =>
      transport.readJson(
        projSkills().content.$patch({ param: { id: projectId }, json: { skillId, environmentId, content, revision } }),
      ),
  };
}
