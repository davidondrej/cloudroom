import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { PluginSourceSelection } from "@cloudroom/server-contract";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  normalizePluginSubdirectory,
  realPathInside,
} from "./install-sources.js";
import { readPluginManifest } from "./manifest.js";

const PRIMARY_MANIFEST_REL = ".cloudroom/plugins.json";
const COMPAT_MANIFEST_REL = ".bb/plugins.json";

export const CLOUDROOM_COLLECTION_SCHEMA_URL =
  "https://www.cloudroom.dev/marketplace/schemas/plugins.schema.json";
export const COLLECTION_SCHEMA_URL =
  "https://cloudroom.dev/schemas/plugins.schema.json";
const COMPAT_SCHEMA_URL = "https://getbb.app/schemas/plugins.schema.json";

const ENTRY_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

function parseCollectionSubdir(sourcePath: string): string {
  if (!sourcePath.startsWith("./")) {
    throw new Error(`source "${sourcePath}" must start with "./"`);
  }
  return normalizePluginSubdirectory(sourcePath);
}

const pluginItemSchema = z
  .object({
    name: z.string().regex(ENTRY_NAME_RE),
    source: z.string(),
  })
  .strict()
  .superRefine((item, ctx) => {
    try {
      parseCollectionSubdir(item.source);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        path: ["source"],
        message: errorMessage(err),
      });
    }
  });

const collectionDocumentSchema = z
  .object({
    $schema: z
      .enum([
        CLOUDROOM_COLLECTION_SCHEMA_URL,
        COLLECTION_SCHEMA_URL,
        COMPAT_SCHEMA_URL,
      ])
      .optional(),
    schemaVersion: z.literal(1),
    name: z.string().regex(ENTRY_NAME_RE),
    plugins: z.array(pluginItemSchema).min(1),
  })
  .strict()
  .superRefine((doc, ctx) => {
    const names = new Set<string>();
    for (let i = 0; i < doc.plugins.length; i += 1) {
      const entry = doc.plugins[i]!;
      if (names.has(entry.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["plugins", i, "name"],
          message: `duplicate plugin name "${entry.name}"`,
        });
      }
      names.add(entry.name);
    }
  });

type PluginCollectionManifest = z.infer<typeof collectionDocumentSchema>;

export function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.join(".");
      return field.length > 0 ? `${field}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

export function parseJsonDocument(raw: string, location: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `invalid ${location}: not valid JSON (${errorMessage(err)})`,
    );
  }
}

export function parsePluginCollectionManifest(
  raw: string,
  location: string,
): PluginCollectionManifest {
  const payload = parseJsonDocument(raw, location);
  const result = collectionDocumentSchema.safeParse(payload);
  if (!result.success) {
    throw new Error(`invalid ${location}: ${formatIssues(result.error)}`);
  }
  return result.data;
}

function isMissingPathError(err: unknown): boolean {
  if (!(err instanceof Error) || !("code" in err)) return false;
  return err.code === "ENOENT" || err.code === "ENOTDIR";
}

export async function readPluginCollectionManifest(
  checkoutDir: string,
): Promise<PluginCollectionManifest | null> {
  const candidates: ReadonlyArray<
    readonly [readonly [string, string], string]
  > = [
    [[".cloudroom", "plugins.json"], PRIMARY_MANIFEST_REL],
    [[".bb", "plugins.json"], COMPAT_MANIFEST_REL],
  ];

  for (const [segments, label] of candidates) {
    let safePath: string;
    try {
      safePath = await realPathInside(
        checkoutDir,
        join(checkoutDir, segments[0], segments[1]),
        label,
      );
    } catch (err) {
      if (isMissingPathError(err)) continue;
      throw err;
    }
    const raw = await readFile(safePath, "utf8");
    return parsePluginCollectionManifest(raw, label);
  }
  return null;
}

export function subdirectoryForCollectionEntry(
  manifest: PluginCollectionManifest,
  name: string,
): string {
  const match = manifest.plugins.find((item) => item.name === name);
  if (!match) {
    const names = manifest.plugins.map((item) => item.name).join(", ");
    throw new Error(
      `${PRIMARY_MANIFEST_REL} has no plugin "${name}" — available: ${names}`,
    );
  }
  return parseCollectionSubdir(match.source);
}

export async function resolveSelectedSubdirectory(args: {
  checkoutDir: string;
  selection: PluginSourceSelection;
  sourceLabel: string;
}): Promise<string | null> {
  if (args.selection.kind === "subdirectory") {
    return normalizePluginSubdirectory(args.selection.path);
  }

  const manifest = await readPluginCollectionManifest(args.checkoutDir);
  if (args.selection.kind === "entry") {
    if (!manifest) {
      throw new Error(
        `${args.sourceLabel} has no ${PRIMARY_MANIFEST_REL} collection manifest — install it with --subdirectory instead`,
      );
    }
    return subdirectoryForCollectionEntry(manifest, args.selection.name);
  }

  if (!manifest) return null;

  try {
    await readPluginManifest(args.checkoutDir);
    return null;
  } catch {
    const names = manifest.plugins.map((item) => item.name).join(", ");
    throw new Error(
      `${args.sourceLabel} contains several plugins — select one with --plugin <name> (${names}) or --subdirectory <path>`,
    );
  }
}
