import { parseJsonDocument } from "../plugins/collection-manifest.js";
import {
  MARKETPLACE_FETCH_TIMEOUT_MS,
  marketplaceErrorMessage,
  type MarketplaceFetch,
} from "./marketplace-http.js";

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]*$/u;

export interface MarketplaceStats {
  schemaVersion: 1;
  generatedAt: string;
  plugins: Record<string, { installs: number }>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseMarketplaceStatsJson(
  raw: string,
  location: string,
): MarketplaceStats {
  const doc = parseJsonDocument(raw, location);
  if (
    !isRecord(doc) ||
    doc.schemaVersion !== 1 ||
    typeof doc.generatedAt !== "string" ||
    !isRecord(doc.plugins)
  ) {
    throw new Error(`invalid ${location}: unexpected stats document shape`);
  }
  const plugins: Record<string, { installs: number }> = {};
  for (const [id, entry] of Object.entries(doc.plugins)) {
    if (id === "__proto__") continue;
    if (
      !isRecord(entry) ||
      typeof entry.installs !== "number" ||
      !Number.isSafeInteger(entry.installs) ||
      entry.installs < 0
    ) {
      throw new Error(
        `invalid ${location}: plugins.${id}.installs must be a non-negative integer`,
      );
    }
    if (PLUGIN_ID_RE.test(id)) plugins[id] = { installs: entry.installs };
  }
  return { schemaVersion: 1, generatedAt: doc.generatedAt, plugins };
}

export function installCountsFromStatsJson(
  statsJson: string | null,
  onInvalid?: (message: string) => void,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  if (statsJson === null) return counts;
  try {
    const { plugins } = parseMarketplaceStatsJson(
      statsJson,
      "stored install counts",
    );
    for (const [id, { installs }] of Object.entries(plugins)) {
      counts.set(id, installs);
    }
  } catch (error) {
    onInvalid?.(marketplaceErrorMessage(error));
  }
  return counts;
}

export const marketplaceStatsUrl = (manifestUrl: string): string =>
  new URL("stats.json", manifestUrl).toString();

export async function fetchMarketplaceStats(args: {
  manifestUrl: string;
  fetch: MarketplaceFetch;
}): Promise<MarketplaceStats | null> {
  const response = await args.fetch(marketplaceStatsUrl(args.manifestUrl), {
    method: "GET",
    headers: new Headers({ accept: "application/json" }),
    redirect: "error",
    signal: AbortSignal.timeout(MARKETPLACE_FETCH_TIMEOUT_MS),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`request failed with HTTP ${response.status}`);
  }
  return parseMarketplaceStatsJson(
    await response.text(),
    "marketplace install counts",
  );
}
