type Json = Record<string, unknown>;

interface EdgePluginManifestEntry {
  id: string;
  version: string;
  name: string | null;
  description: string | null;
  icon: string | null;
  hasCss: boolean;
  jsBytes: number;
  hash: string;
}

const EDGE_PLUGIN_IDS = new Set(["automations", "director", "secrets", "gpu", "push-notifications", "streamer-mode"]);
const ALWAYS_ENABLED_EDGE_PLUGIN_IDS = new Set(["automations", "secrets", "gpu", "push-notifications"]);
/** Shown only when the computer has it installed. */
const OPTIONAL_EDGE_PLUGIN_ID = "streamer-mode";
const EDGE_SDK_MAJOR = 0;
const EDGE_SDK_VERSION = "0.6.56";

function toInstalledPlugin(entry: EdgePluginManifestEntry): Json {
  const base = `/api/v1/plugins/${encodeURIComponent(entry.id)}/assets`;
  const h = encodeURIComponent(entry.hash);
  return {
    id: entry.id,
    source: `builtin:${entry.id}`,
    rootDir: `/edge-plugins/${entry.id}`,
    version: entry.version,
    provenance: "builtin",
    isOrphanedBuiltin: false,
    publisherLabel: "Cloudroom",
    sourceDisplay: "Built-in",
    updateState: {},
    enabled: true,
    alwaysEnabled: ALWAYS_ENABLED_EDGE_PLUGIN_IDS.has(entry.id),
    defaultEnabled: ALWAYS_ENABLED_EDGE_PLUGIN_IDS.has(entry.id),
    description: entry.description,
    name: entry.name,
    screenshots: [],
    collections: [],
    icon: entry.icon,
    iconUrl: null,
    status: "running",
    statusDetail: null,
    handlerStats: { count: 0, totalMs: 0, maxMs: 0, errorCount: 0 },
    services: [],
    schedules: [],
    cliCommand: null,
    capabilities: [],
    hasSettings: false,
    app: {
      hasApp: true,
      bundle: {
        jsUrl: `${base}/app.js?h=${h}`,
        cssUrl: entry.hasCss ? `${base}/app.css?h=${h}` : null,
        jsBytes: entry.jsBytes,
        hash: entry.hash,
        sdkMajor: EDGE_SDK_MAJOR,
        sdkVersion: EDGE_SDK_VERSION,
        compatible: true,
      },
    },
    logoUrl: null,
    logoDarkUrl: null,
    providerIds: [],
    icons: {},
  };
}

/** Loads built-in Cloud-capable plugin bundles staged onto Cloudflare edge assets so cold Mac-off phones render Loops and approval cards. */
export class CloudPlugins {
  private cachedManifest: EdgePluginManifestEntry[] | null = null;
  private inflight: Promise<EdgePluginManifestEntry[]> | null = null;

  constructor(private readonly network: typeof fetch) {}

  private loadManifest(): Promise<EdgePluginManifestEntry[]> {
    if (this.cachedManifest !== null) return Promise.resolve(this.cachedManifest);
    if (this.inflight) return this.inflight;
    const pending = this.network("/edge-plugins.json", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return null;
        const raw = (await response.json().catch(() => null)) as {
          plugins?: unknown;
        } | null;
        if (!Array.isArray(raw?.plugins)) return null;
        return raw.plugins.filter(
          (item): item is EdgePluginManifestEntry =>
            item !== null &&
            typeof item === "object" &&
            typeof (item as EdgePluginManifestEntry).id === "string" &&
            EDGE_PLUGIN_IDS.has((item as EdgePluginManifestEntry).id) &&
            typeof (item as EdgePluginManifestEntry).hash === "string",
        );
      })
      .catch(() => null)
      .then((entries) => {
        // Cache only valid manifests so transient 503/network errors retry on the next read.
        if (entries !== null) this.cachedManifest = entries;
        return entries ?? [];
      })
      .finally(() => {
        if (this.inflight === pending) this.inflight = null;
      });
    this.inflight = pending;
    return pending;
  }

  async list(saved: Json | null): Promise<{ plugins: Json[] }> {
    const edgeEntries = await this.loadManifest();
    const edgeById = new Map(
      edgeEntries.map((entry) => [entry.id, toInstalledPlugin(entry)]),
    );
    const savedList = Array.isArray(saved?.plugins)
      ? (saved.plugins.filter(
          (item): item is Json =>
            item !== null && typeof item === "object" && !Array.isArray(item),
        ))
      : [];
    const merged: Json[] = [];
    const seen = new Set<string>();
    for (const plugin of savedList) {
      const id = typeof plugin.id === "string" ? plugin.id : "";
      if (!id) continue;
      seen.add(id);
      const edge = edgeById.get(id);
      if (edge) {
        // Keep edge bundle URLs + running status so the Mac-off app always loads the edge-staged frontend cleanly,
        // while preserving opt-out state for non-alwaysEnabled plugins like Director.
        const enabled = ALWAYS_ENABLED_EDGE_PLUGIN_IDS.has(id) || plugin.enabled !== false;
        merged.push({
          ...plugin,
          enabled,
          status: enabled ? "running" : plugin.status,
          statusDetail: enabled ? null : plugin.statusDetail,
          app: edge.app,
        });
      } else {
        merged.push(plugin);
      }
    }
    for (const [id, plugin] of edgeById) {
      if (!seen.has(id) && id !== OPTIONAL_EDGE_PLUGIN_ID) merged.push(plugin);
    }
    return { plugins: merged };
  }
}
