import { z } from "zod";
import {
  isAbsoluteProviderSkillRootPath,
  isRelativeProviderSkillRootPath,
} from "./providers.js";
import { flag, nonEmpty, text } from "./shapes.js";

const namePrefix = text.refine(
  (prefix) => /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,62}:)?$/u.test(prefix),
  "A root name prefix is a plugin-name-like token ending in ':'",
);
const skipIfManifest = nonEmpty
  .refine(
    isRelativeProviderSkillRootPath,
    "A manifest marker is a relative path without dot segments",
  )
  .optional();

/** Explained at {@link ProviderNativeRootInput}. */
const rootOptions = { recursive: flag, ancestors: flag, namePrefix };
const optionalRootOptions = z.object(rootOptions).partial().shape;

export const providerNativeRootInputSchema = z.union([
  nonEmpty,
  z.strictObject({ path: nonEmpty, ...optionalRootOptions, skipIfManifest }),
]);
/**
 * One provider-native root as a plugin declares it: a path, or a path with
 * options. `recursive`: skills also sit in subfolders. `ancestors` (project
 * roots only): also look in every parent folder, up to the repository root.
 * `namePrefix`: goes before each name and marks a vendor plugin's folder.
 * `skipIfManifest`: a folder with this file is a vendor plugin, not a skill.
 */
export type ProviderNativeRootInput = z.infer<
  typeof providerNativeRootInputSchema
>;

const rootInputs = z.array(providerNativeRootInputSchema).optional();
export const providerNativeRootsInputSchema = z.strictObject({
  user: rootInputs,
  project: rootInputs,
});
/**
 * Provider-native roots as a plugin's frozen declaration holds them: the
 * folders its agent reads skills and commands from, and all the daemon scans.
 * `user` paths start in the home folder, `project` paths in the workspace.
 * Paths are relative, without dot segments or repeats, at most 32 per side.
 * Folders only the machine knows come from `resolveNativeRoots` instead.
 */
export interface ProviderNativeRootsInputLike {
  readonly user?: readonly ProviderNativeRootInput[];
  readonly project?: readonly ProviderNativeRootInput[];
}

const nativeRoot = z.strictObject({
  path: nonEmpty.refine(
    isRelativeProviderSkillRootPath,
    "Roots must be relative paths without dot segments",
  ),
  ...rootOptions,
  skipIfManifest,
});
export type ProviderNativeRoot = z.infer<typeof nativeRoot>;

const ANCESTORS_MESSAGE = "Only project roots may walk ancestors";

function uniqueRoots(root: typeof nativeRoot) {
  return z
    .array(root)
    .max(32)
    .refine(
      (roots) => new Set(roots.map(({ path }) => path)).size === roots.length,
      "Roots must not repeat a path",
    );
}

export const providerNativeRootsSchema = z.strictObject({
  user: uniqueRoots(
    nativeRoot.refine(({ ancestors }) => !ancestors, ANCESTORS_MESSAGE),
  ),
  project: uniqueRoots(nativeRoot),
});
export type ProviderNativeRoots = z.infer<typeof providerNativeRootsSchema>;

/** Frozen: every provider without folders shares it. */
const none = Object.freeze([]) as readonly never[] as never[];
export const EMPTY_PROVIDER_NATIVE_ROOTS: ProviderNativeRoots = Object.freeze({
  user: none,
  project: none,
});

function normalizeRoot(root: ProviderNativeRootInput): ProviderNativeRoot {
  if (typeof root === "string") return normalizeRoot({ path: root });
  return {
    path: root.path,
    recursive: root.recursive ?? false,
    ancestors: root.ancestors ?? false,
    namePrefix: root.namePrefix ?? "",
    ...(root.skipIfManifest !== undefined && {
      skipIfManifest: root.skipIfManifest,
    }),
  };
}

export function normalizeProviderNativeRoots({
  user = [],
  project = [],
}: ProviderNativeRootsInputLike = {}): ProviderNativeRoots {
  return { user: user.map(normalizeRoot), project: project.map(normalizeRoot) };
}

export function providerNativeRootsAreEmpty({
  user,
  project,
}: ProviderNativeRoots): boolean {
  return user.length + project.length === 0;
}

const absoluteRoot = {
  path: nonEmpty.refine(
    isAbsoluteProviderSkillRootPath,
    "Absolute roots must be absolute paths without dot segments",
  ),
  origin: z.enum(["user", "project"]),
};
const shape = z.enum([
  "skills",
  "skill",
  "skill-file",
  "commands",
  "command-file",
]);
const fallbackName = nonEmpty.optional();

const resolvedRoot = z
  .strictObject({
    ...absoluteRoot,
    ...rootOptions,
    shape,
    fallbackName,
    skipIfManifest,
  })
  .refine(
    (root) => root.skipIfManifest === undefined || root.shape === "skills",
    "Only a skills root carries a manifest marker",
  )
  .refine(
    (root) => !root.ancestors || root.origin === "project",
    ANCESTORS_MESSAGE,
  )
  .refine(
    (root) => root.fallbackName === undefined || root.shape === "skill-file",
    "Only a skill-file root carries a fallback name",
  );
export type ProviderResolvedNativeRoot = z.infer<typeof resolvedRoot>;

/** One folder a plugin's `resolveNativeRoots` found on the machine. Missing options get their defaults. */
export const providerResolvedNativeRootInputSchema = z.strictObject({
  ...absoluteRoot,
  ...optionalRootOptions,
  shape: shape.optional(),
  fallbackName,
  skipIfManifest,
});
export type ProviderResolvedNativeRootInput = z.input<
  typeof providerResolvedNativeRootInputSchema
>;

export const PROVIDER_RESOLVED_NATIVE_ROOTS_MAX = 256;

const isCommandRoot = (root: ProviderResolvedNativeRoot) =>
  root.shape.startsWith("command");

export const providerResolvedNativeRootsSchema = z.strictObject({
  skills: z
    .array(
      resolvedRoot.refine(
        (root) => !isCommandRoot(root),
        "A skills root needs a skill shape",
      ),
    )
    .max(PROVIDER_RESOLVED_NATIVE_ROOTS_MAX),
  commands: z
    .array(
      resolvedRoot.refine(
        isCommandRoot,
        "A commands root needs a command shape",
      ),
    )
    .max(PROVIDER_RESOLVED_NATIVE_ROOTS_MAX),
});
export type ProviderResolvedNativeRoots = z.infer<
  typeof providerResolvedNativeRootsSchema
>;

export const EMPTY_PROVIDER_RESOLVED_NATIVE_ROOTS: ProviderResolvedNativeRoots =
  Object.freeze({ skills: none, commands: none });

export function normalizeProviderResolvedNativeRoot(
  input: ProviderResolvedNativeRootInput,
  side: keyof ProviderResolvedNativeRoots,
): ProviderResolvedNativeRoot {
  const { path, skipIfManifest: marker, ...options } = normalizeRoot(input);
  return {
    path,
    origin: input.origin,
    ...options,
    shape: input.shape ?? side,
    ...(input.fallbackName !== undefined && {
      fallbackName: input.fallbackName,
    }),
    ...(marker !== undefined &&
      side === "skills" && { skipIfManifest: marker }),
  };
}

export const providerNativeRootSetSchema = z.strictObject({
  skills: providerNativeRootsSchema,
  commands: providerNativeRootsSchema,
  resolved: providerResolvedNativeRootsSchema,
});
export type ProviderNativeRootSet = z.infer<typeof providerNativeRootSetSchema>;
