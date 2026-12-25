import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import * as semver from "@cloudroom/domain/semver";
import { PLUGIN_SDK_MAJOR } from "@cloudroom/domain";
import {
  assertValidPluginCompactIconSvg,
  assertValidPluginIconSvg,
} from "@cloudroom/plugin-build";

interface PluginArtifactMeta {
  sdkMajor: number;
  sdkVersion: string;
  artifactFormatVersion?: 1;
  pluginId?: string;
  pluginVersion?: string;
  builtWith?: {
    roomVersion: string;
    pluginSdkVersion: string;
  };
}

interface ArtifactMetaOutcome {
  meta: PluginArtifactMeta | null;
  error: string | null;
}

export interface PluginAppBundleSnapshot {
  state: {
    hasApp: boolean;
    bundle: {
      jsUrl: string;
      cssUrl: string | null;
      jsBytes: number;
      hash: string;
      sdkMajor: number;
      sdkVersion: string;
      compatible: boolean;
    } | null;
  };
  assets: {
    jsPath: string;
    cssPath: string | null;
    hash: string;
  } | null;
}

export type PluginBrandingAssetVariant = "icon" | "logo" | "logo-dark";

export interface PluginBrandingAssetSnapshot {
  url: string;
  bytes: Uint8Array;
  contentType: string;
  hash: string;
}

export interface PluginBrandingAssetSet {
  compactIcon: PluginBrandingAssetSnapshot | null;
  logo: PluginBrandingAssetSnapshot | null;
  logoDark: PluginBrandingAssetSnapshot | null;
  icons: ReadonlyMap<string, PluginBrandingAssetSnapshot>;
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
};

const AUTHORITATIVE_META_FIELDS = [
  "artifactFormatVersion",
  "pluginId",
  "pluginVersion",
  "builtWith",
] as const;

export function brandingAssetHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function pluginAssetEndpoint(
  pluginId: string,
  subpath: string,
  hash: string,
): string {
  return `/api/v1/plugins/${encodeURIComponent(pluginId)}/assets/${subpath}?h=${hash}`;
}

async function readBrandingVariant(
  pluginId: string,
  filePath: string | undefined,
  variant: PluginBrandingAssetVariant,
): Promise<PluginBrandingAssetSnapshot | null> {
  if (filePath === undefined) return null;
  const bytes = await readFile(filePath);
  if (variant === "icon") {
    assertValidPluginCompactIconSvg(bytes);
  }
  const contentType = IMAGE_MIME_BY_EXT[extname(filePath).toLowerCase()];
  if (contentType === undefined) return null;
  const hash = brandingAssetHash(bytes);
  return {
    url: pluginAssetEndpoint(pluginId, variant, hash),
    bytes,
    contentType,
    hash,
  };
}

async function readNamedIconAsset(
  pluginId: string,
  name: string,
  filePath: string,
): Promise<PluginBrandingAssetSnapshot> {
  const bytes = await readFile(filePath);
  assertValidPluginIconSvg(
    bytes,
    `room.branding.experimental_icons["${name}"]`,
  );
  const hash = brandingAssetHash(bytes);
  return {
    url: pluginAssetEndpoint(
      pluginId,
      `icons/${encodeURIComponent(name)}.svg`,
      hash,
    ),
    bytes,
    contentType: "image/svg+xml",
    hash,
  };
}

export async function loadPluginBrandingAssets(
  pluginId: string,
  manifest: {
    branding: {
      compactIconPath?: string;
      logo?: { lightPath: string; darkPath?: string };
      icons: ReadonlyMap<string, string>;
    };
  },
): Promise<PluginBrandingAssetSet> {
  const icons = new Map<string, PluginBrandingAssetSnapshot>();
  for (const [name, filePath] of manifest.branding.icons) {
    icons.set(name, await readNamedIconAsset(pluginId, name, filePath));
  }
  const [compactIcon, logo, logoDark] = await Promise.all([
    readBrandingVariant(pluginId, manifest.branding.compactIconPath, "icon"),
    readBrandingVariant(pluginId, manifest.branding.logo?.lightPath, "logo"),
    readBrandingVariant(
      pluginId,
      manifest.branding.logo?.darkPath,
      "logo-dark",
    ),
  ]);
  return { compactIcon, logo, logoDark, icons };
}

function parseAuthoritativeMeta(
  record: Record<string, unknown>,
  sdkMajor: number,
  sdkVersion: string,
): ArtifactMetaOutcome {
  if (record.artifactFormatVersion !== 1) {
    return {
      meta: null,
      error: `unknown artifactFormatVersion ${JSON.stringify(record.artifactFormatVersion)}; supported value is 1`,
    };
  }
  const pluginId = nonEmptyString(record.pluginId);
  if (pluginId === null) {
    return { meta: null, error: "pluginId must be a non-empty string" };
  }
  const pluginVersion = nonEmptyString(record.pluginVersion);
  if (pluginVersion === null) {
    return { meta: null, error: "pluginVersion must be a non-empty string" };
  }
  if (!isPlainRecord(record.builtWith)) {
    return { meta: null, error: "builtWith must be an object" };
  }
  const builtRoomVersion =
    nonEmptyString(record.builtWith.roomVersion) ??
    nonEmptyString(record.builtWith.bbVersion);
  const builtSdkVersion = nonEmptyString(record.builtWith.pluginSdkVersion);
  if (
    builtRoomVersion === null ||
    builtSdkVersion === null ||
    semver.valid(builtSdkVersion) === null
  ) {
    return {
      meta: null,
      error:
        "builtWith.roomVersion must be non-empty and builtWith.pluginSdkVersion must be a valid semver",
    };
  }
  if (builtSdkVersion !== sdkVersion) {
    return {
      meta: null,
      error: `builtWith.pluginSdkVersion ${builtSdkVersion} does not match sdkVersion ${sdkVersion}`,
    };
  }
  return {
    meta: {
      sdkMajor,
      sdkVersion,
      artifactFormatVersion: 1,
      pluginId,
      pluginVersion,
      builtWith: {
        roomVersion: builtRoomVersion,
        pluginSdkVersion: builtSdkVersion,
      },
    },
    error: null,
  };
}

function decodeArtifactMeta(raw: string): ArtifactMetaOutcome {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return { meta: null, error: "metadata is not valid JSON" };
  }
  if (!isPlainRecord(decoded)) {
    return { meta: null, error: "metadata must be a JSON object" };
  }

  const { sdkMajor, sdkVersion } = decoded;
  if (
    typeof sdkMajor !== "number" ||
    !Number.isSafeInteger(sdkMajor) ||
    sdkMajor < 0 ||
    typeof sdkVersion !== "string" ||
    semver.valid(sdkVersion) === null ||
    semver.major(sdkVersion) !== sdkMajor
  ) {
    return {
      meta: null,
      error:
        "sdkMajor must be a non-negative integer and must match the valid semver sdkVersion",
    };
  }

  const isAuthoritative = AUTHORITATIVE_META_FIELDS.some(
    (key) => key in decoded,
  );
  if (!isAuthoritative) {
    return { meta: { sdkMajor, sdkVersion }, error: null };
  }
  return parseAuthoritativeMeta(decoded, sdkMajor, sdkVersion);
}

export function parsePluginAppBundleMeta(
  raw: string,
): PluginArtifactMeta | null {
  return decodeArtifactMeta(raw).meta;
}

export function validatePluginArtifactMeta(args: {
  artifact: "server" | "app" | "host";
  raw: string;
  pluginId: string;
  pluginVersion: string;
}): string | null {
  const { meta, error } = decodeArtifactMeta(args.raw);
  if (meta === null) {
    return `${args.artifact} artifact for plugin "${args.pluginId}" has invalid metadata: ${error ?? "unknown error"}`;
  }
  if (meta.sdkMajor !== PLUGIN_SDK_MAJOR) {
    return `${args.artifact} artifact for plugin "${args.pluginId}" was built for SDK major ${meta.sdkMajor}, running SDK major is ${PLUGIN_SDK_MAJOR}; rebuild the ${args.artifact} artifact with this Cloudroom version`;
  }
  if (meta.artifactFormatVersion !== 1) return null;
  if (meta.pluginId !== args.pluginId) {
    return `${args.artifact} artifact pluginId "${meta.pluginId}" does not match manifest pluginId "${args.pluginId}"`;
  }
  if (meta.pluginVersion !== args.pluginVersion) {
    return `${args.artifact} artifact pluginVersion "${meta.pluginVersion}" does not match manifest version "${args.pluginVersion}"`;
  }
  return null;
}

async function readOptionalUtf8(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function readOptionalBuffer(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath);
  } catch {
    return null;
  }
}

export async function readPluginAppBundleMeta(
  rootDir: string,
): Promise<PluginArtifactMeta | null> {
  const raw = await readOptionalUtf8(join(rootDir, "dist", "app.meta.json"));
  return raw === null ? null : parsePluginAppBundleMeta(raw);
}

export async function loadPluginAppBundle(
  pluginId: string,
  rootDir: string,
): Promise<PluginAppBundleSnapshot> {
  const distDir = join(rootDir, "dist");
  const jsPath = join(distDir, "app.js");
  const cssPath = join(distDir, "app.css");
  const missing: PluginAppBundleSnapshot = {
    state: { hasApp: true, bundle: null },
    assets: null,
  };

  const metaRaw = await readOptionalUtf8(join(distDir, "app.meta.json"));
  if (metaRaw === null) return missing;

  const [js, css] = await Promise.all([
    readOptionalBuffer(jsPath),
    readOptionalBuffer(cssPath),
  ]);
  const meta = parsePluginAppBundleMeta(metaRaw);
  if (js === null || meta === null) return missing;

  const digest = createHash("sha256").update(js);
  if (css !== null) digest.update(css);
  digest.update(metaRaw);
  const hash = digest.digest("hex").slice(0, 16);

  return {
    state: {
      hasApp: true,
      bundle: {
        jsUrl: pluginAssetEndpoint(pluginId, "app.js", hash),
        cssUrl:
          css !== null ? pluginAssetEndpoint(pluginId, "app.css", hash) : null,
        jsBytes: js.byteLength,
        hash,
        sdkMajor: meta.sdkMajor,
        sdkVersion: meta.sdkVersion,
        compatible: meta.sdkMajor === PLUGIN_SDK_MAJOR,
      },
    },
    assets: {
      jsPath,
      cssPath: css !== null ? cssPath : null,
      hash,
    },
  };
}
