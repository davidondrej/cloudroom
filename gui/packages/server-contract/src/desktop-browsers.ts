import { nonEmpty, text } from "@cloudroom/domain/shapes";
import {
  desktopBrowserImportSelectionSchema,
  desktopBrowserNavigationUrlSchema,
  type DesktopBrowserInstance,
  type DesktopBrowserResult,
  desktopTabIds,
} from "@cloudroom/host-daemon-contract";
import { z } from "zod";
import { post } from "@cloudroom/host-daemon-contract/routes";

const id = nonEmpty.max(256);
const instance = { hostId: id, instanceId: id, generation: id };
const scope = { ...instance, threadId: id };

const desktopBrowserHostRequestSchema = z.strictObject({ hostId: id });
export type ExperimentalDesktopBrowserHostRequest = z.infer<
  typeof desktopBrowserHostRequestSchema
>;
const desktopBrowserInstanceRequestSchema = z.strictObject(instance);
export type ExperimentalDesktopBrowserInstanceRequest = z.infer<
  typeof desktopBrowserInstanceRequestSchema
>;
export const desktopBrowserScopeSchema = z.strictObject(scope);
export type ExperimentalDesktopBrowserScope = z.infer<
  typeof desktopBrowserScopeSchema
>;
const desktopBrowserTabRequestSchema = z.strictObject({ ...scope, tabId: id });
export type ExperimentalDesktopBrowserTabRequest = z.infer<
  typeof desktopBrowserTabRequestSchema
>;
const desktopBrowserLeaseRequestSchema = z.strictObject({
  ...scope,
  leaseId: id,
});
export type ExperimentalDesktopBrowserLeaseRequest = z.infer<
  typeof desktopBrowserLeaseRequestSchema
>;

export const desktopBrowserCreateRequestSchema = z.strictObject({
  ...scope,
  url: desktopBrowserNavigationUrlSchema
    .pipe(text.max(4096))
    .default("about:blank"),
  presentation: z.enum(["hidden", "reveal"]).default("hidden"),
  /** A clean, temporary profile instead of the project's saved logins. */
  fresh: z.boolean().default(false),
});
export type ExperimentalDesktopBrowserCreateRequest = z.infer<
  typeof desktopBrowserCreateRequestSchema
>;
export type ExperimentalDesktopBrowserCreateInput = z.input<
  typeof desktopBrowserCreateRequestSchema
>;

export const desktopBrowserAcquireRequestSchema = z.strictObject({
  ...scope,
  tabIds: desktopTabIds(32),
  controllerLabel: text.trim().min(1).max(100),
  ttlMs: z.number().int().min(1000).max(1_800_000).default(300_000),
});
export type ExperimentalDesktopBrowserAcquireRequest = z.infer<
  typeof desktopBrowserAcquireRequestSchema
>;
export type ExperimentalDesktopBrowserAcquireInput = z.input<
  typeof desktopBrowserAcquireRequestSchema
>;

export const desktopBrowserImportCookiesRequestSchema = z.strictObject({
  ...instance,
  ...desktopBrowserImportSelectionSchema.shape,
});
export type ExperimentalDesktopBrowserImportCookiesRequest = z.infer<
  typeof desktopBrowserImportCookiesRequestSchema
>;
export type ExperimentalDesktopBrowserImportCookiesInput = z.input<
  typeof desktopBrowserImportCookiesRequestSchema
>;

export type ExperimentalDesktopBrowserLease =
  ExperimentalDesktopBrowserScope & {
    leaseId: string;
    tabIds: string[];
    controllerLabel: string;
    expiresAt: number;
  };
export type ExperimentalDesktopBrowserInstances = {
  instances: (DesktopBrowserInstance & { hostId: string })[];
};
export type ExperimentalDesktopBrowserConnection = {
  hostId: string;
  wsEndpoint: string;
  expiresAt: number;
};
export type ExperimentalDesktopBrowserTabs =
  DesktopBrowserResult<"desktop.browser.list_tabs">;
export type ExperimentalDesktopBrowserCreated =
  DesktopBrowserResult<"desktop.browser.create_tab">;
export type ExperimentalDesktopBrowserCapture =
  DesktopBrowserResult<"desktop.browser.capture_tab">;
export type ExperimentalDesktopBrowserImportSources =
  DesktopBrowserResult<"desktop.browser.list_import_sources">;
export type ExperimentalDesktopBrowserImportOutcome =
  DesktopBrowserResult<"desktop.browser.import_cookies">;

export const desktopBrowserRoutes = {
  listInstances: post("/desktop-browsers/instances", {
    json: desktopBrowserHostRequestSchema,
  }).reply<ExperimentalDesktopBrowserInstances>(),
  listTabs: post("/desktop-browsers/tabs", {
    json: desktopBrowserScopeSchema,
  }).reply<ExperimentalDesktopBrowserTabs>(),
  createTab: post("/desktop-browsers/create", {
    json: desktopBrowserCreateRequestSchema,
    body: {} as ExperimentalDesktopBrowserCreateInput,
  }).reply<ExperimentalDesktopBrowserCreated>(),
  acquireControl: post("/desktop-browsers/acquire", {
    json: desktopBrowserAcquireRequestSchema,
    body: {} as ExperimentalDesktopBrowserAcquireInput,
  }).reply<ExperimentalDesktopBrowserLease>(),
  openConnection: post("/desktop-browsers/connection", {
    json: desktopBrowserLeaseRequestSchema,
  }).reply<ExperimentalDesktopBrowserConnection>(),
  releaseControl: post("/desktop-browsers/release", {
    json: desktopBrowserLeaseRequestSchema,
  }).reply<{ ok: true }>(),
  closeTab: post("/desktop-browsers/close", {
    json: desktopBrowserTabRequestSchema,
  }).reply<{ ok: true }>(),
  revealTab: post("/desktop-browsers/reveal", {
    json: desktopBrowserTabRequestSchema,
  }).reply<{ ok: true }>(),
  captureTab: post("/desktop-browsers/capture", {
    json: desktopBrowserTabRequestSchema,
  }).reply<ExperimentalDesktopBrowserCapture>(),
  listImportSources: post("/desktop-browsers/import-sources", {
    json: desktopBrowserInstanceRequestSchema,
  }).reply<ExperimentalDesktopBrowserImportSources>(),
  importCookies: post("/desktop-browsers/import-cookies", {
    json: desktopBrowserImportCookiesRequestSchema,
  }).reply<ExperimentalDesktopBrowserImportOutcome>(),
};
