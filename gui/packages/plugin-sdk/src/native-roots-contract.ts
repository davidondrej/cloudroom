import { z } from "zod";
import {
  PROVIDER_RESOLVED_NATIVE_ROOTS_MAX,
  normalizeProviderResolvedNativeRoot,
  providerResolvedNativeRootInputSchema,
  providerResolvedNativeRootsSchema,
  type ProviderResolvedNativeRootInput,
  type ProviderResolvedNativeRoots,
} from "@cloudroom/domain";
import { defineRpcContract } from "./rpc-contract.js";

export const experimental_nativeRootsResolveInputSchema = z
  .object({
    providerId: z.string().min(1),
    cwd: z.string().min(1).nullable(),
  })
  .strict();

export type ExperimentalNativeRootsResolveInput = z.infer<
  typeof experimental_nativeRootsResolveInputSchema
>;

type ResolvedRootSide = keyof ProviderResolvedNativeRoots;

const workerEmittedWarnings = new Set<string>();

function normalizeBucketInput(
  entries: readonly ProviderResolvedNativeRootInput[] | undefined,
  bucket: ResolvedRootSide,
): ReturnType<typeof normalizeProviderResolvedNativeRoot>[] {
  if (!entries || entries.length === 0) {
    return [];
  }
  const capped = entries.slice(0, PROVIDER_RESOLVED_NATIVE_ROOTS_MAX);
  return capped.map((entry) =>
    normalizeProviderResolvedNativeRoot(entry, bucket),
  );
}

export const experimental_nativeRootsResolveOutputSchema = z
  .object({
    skills: z.array(providerResolvedNativeRootInputSchema).optional(),
    commands: z.array(providerResolvedNativeRootInputSchema).optional(),
  })
  .strict()
  .transform((payload) => ({
    skills: normalizeBucketInput(payload.skills, "skills"),
    commands: normalizeBucketInput(payload.commands, "commands"),
  }))
  .pipe(providerResolvedNativeRootsSchema);

export type ExperimentalNativeRootsResolveOutput = ProviderResolvedNativeRoots;

export type ExperimentalNativeRootsResolveAnswer = z.input<
  typeof experimental_nativeRootsResolveOutputSchema
>;

export interface ExperimentalDroppedNativeRoot {
  side: ResolvedRootSide;
  path: string;
  reason: string;
}

export interface ExperimentalFilteredNativeRoots<
  Skill extends ProviderResolvedNativeRootInput,
  Command extends ProviderResolvedNativeRootInput,
> {
  answer: { skills: Skill[]; commands: Command[] };
  dropped: ExperimentalDroppedNativeRoot[];
  truncated: { skills: number; commands: number };
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  const parts: string[] = [];
  for (const issue of issues) {
    if (issue.path.length > 0) {
      parts.push(`${issue.path.map(String).join(".")}: ${issue.message}`);
    } else {
      parts.push(issue.message);
    }
  }
  return parts.join("; ");
}

function emitWarningIfNew(
  seenKeys: Set<string>,
  emit: (message: string) => void,
  dedupeKey: string,
  text: string,
): void {
  if (seenKeys.has(dedupeKey)) {
    return;
  }
  seenKeys.add(dedupeKey);
  emit(text);
}

function validateBucketEntry<Entry extends ProviderResolvedNativeRootInput>(
  bucket: ResolvedRootSide,
  entry: Entry,
  normalizedSchema: z.ZodType,
): string | null {
  const rawCheck = providerResolvedNativeRootInputSchema.safeParse(entry);
  if (!rawCheck.success) {
    return formatZodIssues(rawCheck.error.issues);
  }
  const normalizedCheck = normalizedSchema.safeParse(
    normalizeProviderResolvedNativeRoot(entry, bucket),
  );
  if (!normalizedCheck.success) {
    return formatZodIssues(normalizedCheck.error.issues);
  }
  return null;
}

function partitionBucket<Entry extends ProviderResolvedNativeRootInput>(
  bucket: ResolvedRootSide,
  candidates: readonly Entry[],
  droppedOut: ExperimentalDroppedNativeRoot[],
  emitWarn: (message: string) => void,
  seenKeys: Set<string>,
): { retained: Entry[]; cutCount: number } {
  const normalizedSchema =
    providerResolvedNativeRootsSchema.shape[bucket].element;
  const accepted: Entry[] = [];

  for (const entry of candidates) {
    const failureReason = validateBucketEntry(bucket, entry, normalizedSchema);
    if (failureReason === null) {
      accepted.push(entry);
      continue;
    }
    droppedOut.push({ side: bucket, path: entry.path, reason: failureReason });
    emitWarningIfNew(
      seenKeys,
      emitWarn,
      `${bucket}\u0000${entry.path}\u0000${failureReason}`,
      `resolveNativeRoots: dropped the ${bucket} root "${entry.path}": ${failureReason}`,
    );
  }

  const overflow = accepted.length - PROVIDER_RESOLVED_NATIVE_ROOTS_MAX;
  if (overflow <= 0) {
    return { retained: accepted, cutCount: 0 };
  }

  const firstDroppedPath = accepted[PROVIDER_RESOLVED_NATIVE_ROOTS_MAX]?.path;
  emitWarningIfNew(
    seenKeys,
    emitWarn,
    `${bucket}\u0000truncated\u0000${accepted.length}`,
    `resolveNativeRoots: kept the first ${PROVIDER_RESOLVED_NATIVE_ROOTS_MAX} of ${accepted.length} ${bucket} roots; dropped ${overflow} from "${firstDroppedPath}" on`,
  );
  return {
    retained: accepted.slice(0, PROVIDER_RESOLVED_NATIVE_ROOTS_MAX),
    cutCount: overflow,
  };
}

export function experimental_filterResolvedNativeRoots<
  Skill extends ProviderResolvedNativeRootInput,
  Command extends ProviderResolvedNativeRootInput,
>(
  answer: {
    readonly skills?: readonly Skill[];
    readonly commands?: readonly Command[];
  },
  options: {
    warn: (message: string) => void;
    warned?: Set<string>;
  },
): ExperimentalFilteredNativeRoots<Skill, Command> {
  const dropped: ExperimentalDroppedNativeRoot[] = [];
  const warningLedger = options.warned ?? workerEmittedWarnings;

  const skillResult = partitionBucket(
    "skills",
    answer.skills ?? [],
    dropped,
    options.warn,
    warningLedger,
  );
  const commandResult = partitionBucket(
    "commands",
    answer.commands ?? [],
    dropped,
    options.warn,
    warningLedger,
  );

  return {
    answer: {
      skills: skillResult.retained,
      commands: commandResult.retained,
    },
    dropped,
    truncated: {
      skills: skillResult.cutCount,
      commands: commandResult.cutCount,
    },
  };
}

export const experimental_nativeRootsHostContract = defineRpcContract({
  resolveNativeRoots: {
    input: experimental_nativeRootsResolveInputSchema,
    output: experimental_nativeRootsResolveOutputSchema,
  },
});

export type ExperimentalNativeRootsHostContract =
  typeof experimental_nativeRootsHostContract;
