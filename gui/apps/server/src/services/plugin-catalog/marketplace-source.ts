import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PluginMarketplaceSourceKind } from "@cloudroom/db";
// oxlint-disable-next-line no-restricted-imports -- only builds Git arguments for the server's own staging checkout.
import { gitSafetyArgs } from "@cloudroom/host-workspace";
import {
  parsePluginSource,
  realPathInside,
  runInstallCommand,
} from "../plugins/install-sources.js";
import {
  MARKETPLACE_FETCH_TIMEOUT_MS,
  type MarketplaceFetch,
} from "./marketplace-http.js";
import {
  entryScreenshotUrls,
  parseMarketplaceManifestJson,
  type MarketplaceIconBase,
  type MarketplaceManifest,
} from "./marketplace-manifest.js";

const SOURCE_SYNTAX =
  'expected "https://<manifest-url>", "git:<url>[@<ref>]", or "path:<directory>"';
const noop = async (): Promise<void> => {};

type MarketplaceSource =
  | { kind: "https"; manifestUrl: string }
  | { kind: "git"; url: string; ref: string }
  | { kind: "path"; directory: string };

interface MaterializedMarketplace {
  catalog: MarketplaceManifest;
  manifestJson: string;
  unchanged: boolean;
  etag: string | null;
  lastModified: string | null;
  commit: string | null;
  iconBase: MarketplaceIconBase;
  dispose(): Promise<void>;
}

export function parseMarketplaceSource(raw: string): MarketplaceSource {
  const s = raw.trim();
  if (!s) throw new Error(`invalid marketplace source: ${SOURCE_SYNTAX}`);
  if (s.startsWith("path:")) {
    const dir = s.slice(5);
    if (!dir) throw new Error("marketplace source has an empty path");
    return { kind: "path", directory: resolve(dir) };
  }
  if (s.startsWith("git:")) {
    const parsed = parsePluginSource(s);
    if (parsed.kind !== "git") {
      throw new Error(`invalid marketplace git source "${s}"`);
    }
    if (parsed.selector.kind !== "ref") {
      throw new Error(
        `invalid marketplace git source "${s}": a marketplace ref names one branch, tag, or commit`,
      );
    }
    return { kind: "git", url: parsed.url, ref: parsed.selector.ref };
  }
  if (/^https:\/\//iu.test(s)) return { kind: "https", manifestUrl: s };
  if (/^http:\/\//iu.test(s)) {
    throw new Error(
      "invalid marketplace source: plain http is refused, use https",
    );
  }
  throw new Error(`invalid marketplace source: ${SOURCE_SYNTAX}`);
}

export const marketplaceSourceDisplay = (src: MarketplaceSource): string =>
  src.kind === "https"
    ? src.manifestUrl
    : src.kind === "path"
      ? `path:${src.directory}`
      : `git:${src.url}@${src.ref}`;

export function marketplaceSourceFromRow(row: {
  sourceKind: PluginMarketplaceSourceKind;
  manifestUrl: string;
  sourceGitRef: string | null;
}): MarketplaceSource {
  if (row.sourceKind === "https") {
    return { kind: "https", manifestUrl: row.manifestUrl };
  }
  if (row.sourceKind === "path") {
    return { kind: "path", directory: row.manifestUrl };
  }
  if (row.sourceGitRef === null) {
    throw new Error("git marketplace row has no ref");
  }
  return { kind: "git", url: row.manifestUrl, ref: row.sourceGitRef };
}

export const marketplaceSourceColumns = (
  src: MarketplaceSource,
): {
  sourceKind: PluginMarketplaceSourceKind;
  manifestUrl: string;
  sourceGitRef: string | null;
} =>
  src.kind === "git"
    ? { sourceKind: "git", manifestUrl: src.url, sourceGitRef: src.ref }
    : {
        sourceKind: src.kind,
        manifestUrl: src.kind === "https" ? src.manifestUrl : src.directory,
        sourceGitRef: null,
      };

function finishCatalog(
  catalog: MarketplaceManifest,
  iconBase: MarketplaceIconBase,
  extra: Omit<MaterializedMarketplace, "catalog" | "iconBase">,
  warn?: (message: string) => void,
): MaterializedMarketplace {
  for (const entry of catalog.plugins) {
    entryScreenshotUrls(entry, iconBase, warn);
  }
  return { catalog, iconBase, ...extra };
}

async function readLocalCatalog(
  root: string,
  commit: string | null,
  dispose: () => Promise<void>,
  warn?: (message: string) => void,
): Promise<MaterializedMarketplace> {
  try {
    const isDir = await stat(root)
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (!isDir)
      throw new Error(`marketplace directory does not exist: ${root}`);
    const manifestPath = await realPathInside(
      root,
      join(root, "marketplace.json"),
      "marketplace manifest",
    );
    const catalog = parseMarketplaceManifestJson(
      await readFile(manifestPath, "utf8"),
      "marketplace manifest",
      warn,
    );
    return finishCatalog(
      catalog,
      { kind: "dir", root },
      {
        manifestJson: JSON.stringify(catalog),
        unchanged: false,
        etag: null,
        lastModified: null,
        commit,
        dispose,
      },
      warn,
    );
  } catch (error) {
    await dispose();
    throw error;
  }
}

export async function materializeMarketplace(args: {
  source: MarketplaceSource;
  cached: {
    manifestJson: string;
    etag: string | null;
    lastModified: string | null;
  } | null;
  stagingDir: string;
  fetch: MarketplaceFetch;
  fallbackManifestUrl?: string;
  warn?: (message: string) => void;
}): Promise<MaterializedMarketplace> {
  const { source, cached, stagingDir, fetch, fallbackManifestUrl, warn } = args;

  if (source.kind === "path") {
    return readLocalCatalog(source.directory, null, noop, warn);
  }

  if (source.kind === "git") {
    await mkdir(stagingDir, { recursive: true });
    const checkout = join(stagingDir, randomUUID());
    const dispose = () => rm(checkout, { recursive: true, force: true });
    try {
      await runInstallCommand("git", [
        ...gitSafetyArgs(),
        "clone",
        "--quiet",
        "--no-checkout",
        source.url,
        checkout,
      ]);
      await runInstallCommand("git", [
        ...gitSafetyArgs(),
        "-C",
        checkout,
        "checkout",
        "--quiet",
        "--detach",
        source.ref,
      ]);
      const commit = await runInstallCommand("git", [
        "-C",
        checkout,
        "rev-parse",
        "HEAD",
      ]);
      await rm(join(checkout, ".git"), { recursive: true, force: true });
      return await readLocalCatalog(checkout, commit, dispose, warn);
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  const stored = cached
    ? parseMarketplaceManifestJson(
        cached.manifestJson,
        "stored marketplace catalog",
        warn,
      )
    : null;

  const request = (url: string, conditional: boolean, acceptJson: boolean) => {
    const headers = new Headers(
      acceptJson ? { accept: "application/json" } : undefined,
    );
    if (conditional && cached) {
      if (cached.etag !== null) headers.set("if-none-match", cached.etag);
      if (cached.lastModified !== null) {
        headers.set("if-modified-since", cached.lastModified);
      }
    }
    return fetch(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(MARKETPLACE_FETCH_TIMEOUT_MS),
    });
  };

  let url = source.manifestUrl;
  let res = await request(
    url,
    fallbackManifestUrl === undefined || stored?.schemaVersion === 2,
    fallbackManifestUrl === undefined,
  );

  if (res.status === 404 && fallbackManifestUrl !== undefined) {
    await res.body?.cancel();
    if (stored?.schemaVersion === 2 && cached) {
      warn?.(
        "the marketplace v2 manifest returned HTTP 404; Cloudroom kept the stored v2 catalog and did not request v1",
      );
      return finishCatalog(
        stored,
        { kind: "url", manifestUrl: source.manifestUrl },
        {
          manifestJson: JSON.stringify(stored),
          unchanged: true,
          etag: cached.etag,
          lastModified: cached.lastModified,
          commit: null,
          dispose: noop,
        },
        warn,
      );
    }
    url = fallbackManifestUrl;
    res = await request(url, stored?.schemaVersion === 1, true);
  }

  const unchanged = res.status === 304 && cached !== null && stored !== null;
  if (!unchanged && !res.ok) {
    await res.body?.cancel();
    throw new Error(`request failed with HTTP ${res.status}`);
  }

  if (unchanged) await res.body?.cancel();
  const catalog = unchanged
    ? stored
    : parseMarketplaceManifestJson(
        await res.text(),
        "marketplace manifest",
        warn,
      );

  return finishCatalog(
    catalog,
    { kind: "url", manifestUrl: url },
    {
      manifestJson: JSON.stringify(catalog),
      unchanged,
      etag: res.headers.get("etag") ?? (unchanged ? cached.etag : null),
      lastModified:
        res.headers.get("last-modified") ??
        (unchanged ? cached.lastModified : null),
      commit: null,
      dispose: noop,
    },
    warn,
  );
}
