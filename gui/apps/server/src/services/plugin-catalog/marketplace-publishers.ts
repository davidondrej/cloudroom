import { CLOUDROOM_COMMUNITY_PUBLISHER } from "@cloudroom/domain";
import { CURATED_PLUGIN_MARKETPLACE_NAME } from "@cloudroom/server-contract";
import {
  BUNDLED_MARKETPLACE_NAME,
  BUILTIN_PUBLISHER_LABEL,
} from "./marketplace-manifest.js";

const RESERVED_PUBLISHER_LABELS: ReadonlySet<string> = new Set([
  BUILTIN_PUBLISHER_LABEL,
  CLOUDROOM_COMMUNITY_PUBLISHER,
  "BB Official",
  "BB Community",
  "BB Marketplace",
]);

export function marketplacePublisherLabel(args: {
  marketplaceName: string;
  displayName: string;
}): string {
  if (args.marketplaceName === CURATED_PLUGIN_MARKETPLACE_NAME)
    return "BB Community";
  if (args.marketplaceName === BUNDLED_MARKETPLACE_NAME)
    return BUILTIN_PUBLISHER_LABEL;
  return RESERVED_PUBLISHER_LABELS.has(args.displayName)
    ? args.marketplaceName
    : args.displayName;
}

/** Plugins from `room-cli plugin publish` live on cloudroom.dev, listed in the same catalog as the BB community's. */
export function hostedPublisherLabel(
  npmRegistry: string | null | undefined,
  fallback: string,
): string {
  return npmRegistry?.startsWith("https://www.cloudroom.dev/")
    ? CLOUDROOM_COMMUNITY_PUBLISHER
    : fallback;
}

export function pluginPublisherLabel(args: {
  sourceKind: "path" | "builtin" | "npm" | "git";
  provenance: "builtin" | "direct" | "catalog";
  catalogMarketplaceName: string | null;
  npmRegistry?: string | null;
  labels: ReadonlyMap<string, string>;
  officialBuiltin?: boolean;
}): string | null {
  if (args.sourceKind === "builtin" || args.provenance === "builtin") {
    return args.officialBuiltin === false ? null : BUILTIN_PUBLISHER_LABEL;
  }
  if (args.provenance !== "catalog") return null;
  const name = args.catalogMarketplaceName;
  if (name === null) return null;
  return hostedPublisherLabel(args.npmRegistry, args.labels.get(name) ?? name);
}
