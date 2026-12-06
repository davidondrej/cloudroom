import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import {
  BUNDLED_LOOP_TEMPLATES_CATALOG,
  parseLoopTemplatesCatalog,
  type LoopTemplatesCatalog,
} from "../templates.js";

// Website-hosted Loop templates loader (docs/scopes/loops.md, Templates):
// 60s stale-while-revalidate over www.cloudroom.dev/loops/templates.json, persisted to plugin KV, with bundled fallback.

const HOSTED_WEBSITE = "https://www.cloudroom.dev";
const TEMPLATES_PATH = "/loops/templates.json";
const KV_KEY = "templates.catalog.v1";
const CACHE_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;

type Kv = Pick<RoomPluginApi["storage"]["kv"], "get" | "set">;

export interface TemplatesCatalogResult {
  catalog: LoopTemplatesCatalog;
  refreshing: boolean;
}

export interface TemplatesCatalogReader {
  get(options?: { refresh?: boolean }): Promise<TemplatesCatalogResult>;
}

export interface TemplatesCatalogOptions {
  kv?: Kv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  websiteUrl?: string;
  appVersion?: string | null;
  ttlMs?: number;
}

function resolveWebsiteUrl(override?: string): string {
  const raw = (override ?? process.env.CLOUDROOM_WEBSITE_URL)?.trim().replace(/\/$/, "");
  if (!raw) return HOSTED_WEBSITE;
  try {
    const parsed = new URL(raw);
    const isLoopback =
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      Boolean(parsed.port);
    if (parsed.origin === raw && (parsed.protocol === "https:" || isLoopback)) return raw;
  } catch {
    // Fall back to production website on malformed env values.
  }
  return HOSTED_WEBSITE;
}

export function createTemplatesCatalog(options: TemplatesCatalogOptions = {}): TemplatesCatalogReader {
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? CACHE_TTL_MS;
  const appVersion = options.appVersion !== undefined ? options.appVersion : (process.env.ROOM_DESKTOP_VERSION ?? null);
  const url = `${resolveWebsiteUrl(options.websiteUrl)}${TEMPLATES_PATH}`;
  // Skip live network in unit tests unless a test injects its own fetchImpl.
  const fetchImpl = options.fetchImpl ?? (process.env.VITEST ? null : fetch);

  let cached: LoopTemplatesCatalog | null = null;
  let fetchedAt = 0;
  let hydrated = false;
  let inFlight: Promise<LoopTemplatesCatalog> | null = null;

  async function hydrate(): Promise<LoopTemplatesCatalog> {
    if (hydrated && cached) return cached;
    hydrated = true;
    const stored = await options.kv?.get<unknown>(KV_KEY).catch(() => undefined);
    const parsed = stored ? parseLoopTemplatesCatalog(stored, appVersion) : null;
    cached = parsed ?? BUNDLED_LOOP_TEMPLATES_CATALOG;
    return cached;
  }

  function startRefresh(): Promise<LoopTemplatesCatalog> {
    if (inFlight) return inFlight;
    if (!fetchImpl) return Promise.resolve(cached ?? BUNDLED_LOOP_TEMPLATES_CATALOG);
    const run = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const response = await fetchImpl(url, { signal: controller.signal });
        if (!response.ok) return cached ?? BUNDLED_LOOP_TEMPLATES_CATALOG;
        const parsed = parseLoopTemplatesCatalog(await response.json(), appVersion);
        if (!parsed) return cached ?? BUNDLED_LOOP_TEMPLATES_CATALOG;
        cached = parsed;
        await options.kv?.set(KV_KEY, parsed).catch(() => {});
        return parsed;
      } catch {
        return cached ?? BUNDLED_LOOP_TEMPLATES_CATALOG;
      } finally {
        clearTimeout(timer);
        fetchedAt = now();
        inFlight = null;
      }
    })();
    inFlight = run;
    return run;
  }

  return {
    async get({ refresh = false } = {}): Promise<TemplatesCatalogResult> {
      const current = await hydrate();
      const stale = fetchImpl !== null && (fetchedAt === 0 || now() - fetchedAt >= ttlMs);
      if (!stale && !inFlight) return { catalog: current, refreshing: false };
      const pending = startRefresh();
      if (refresh) return { catalog: await pending, refreshing: false };
      void pending;
      return { catalog: current, refreshing: true };
    },
  };
}

export const bundledTemplatesCatalog: TemplatesCatalogReader = {
  async get() {
    return { catalog: BUNDLED_LOOP_TEMPLATES_CATALOG, refreshing: false };
  },
};
