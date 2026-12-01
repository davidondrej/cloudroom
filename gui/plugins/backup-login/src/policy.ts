import type { PluginTurnFailedEvent } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const accountWindowSchema = z.object({
  usedPercent: z.number(),
  resetsAt: z.number().nullish(),
  model: z.string().nullish(),
});

export const accountEntrySchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  email: z.string().nullish(),
  inUse: z.boolean(),
  needsSignIn: z.boolean().optional(),
  signedOut: z.boolean().optional(),
  localSignedOut: z.boolean().optional(),
  limitedUntil: z.number().nullish(),
  windows: z.array(accountWindowSchema),
});

export const accountListSchema = z.array(accountEntrySchema);
export type AccountEntry = z.infer<typeof accountEntrySchema>;

function windowMatchesModels(
  window: Pick<AccountEntry["windows"][number], "model">,
  models: ReadonlySet<string>,
): boolean {
  if (!window.model) return true;
  const family = window.model.toLowerCase();
  for (const model of models) {
    if (model && model.toLowerCase().includes(family)) return true;
  }
  return false;
}

/** True when any active usage window matching the failed models is at 100%. */
export function hasExhaustedWindow(
  account: Pick<AccountEntry, "windows">,
  models: ReadonlySet<string>,
  now: number,
): boolean {
  return account.windows.some(
    (window) =>
      window.usedPercent >= 100 &&
      (window.resetsAt == null || window.resetsAt > now) &&
      windowMatchesModels(window, models),
  );
}

/** True when the account has an active plan limit for any model in the batch. */
export function atLimit(
  account: Pick<AccountEntry, "limitedUntil" | "windows">,
  models: ReadonlySet<string>,
  now: number,
): boolean {
  return (
    (account.limitedUntil ?? 0) > now ||
    hasExhaustedWindow(account, models, now)
  );
}

/** True when the failure carries a confirmed provider plan-limit signal (not an ambiguous 429). */
export function isConfirmedPlanLimit(
  event: Pick<PluginTurnFailedEvent, "errorInfo" | "rateLimits">,
): boolean {
  if (event.errorInfo?.providerCode === "cloud_plan_limit") return true;
  if (event.rateLimits?.status === "blocked") return true;
  return (
    event.rateLimits?.windows.some((window) => window.status === "blocked") ??
    false
  );
}

export function accountLabel(
  account: Pick<AccountEntry, "id" | "name" | "email">,
): string {
  return (
    account.name ??
    account.email ??
    (account.id === "local" ? "This computer" : account.id)
  );
}

/**
 * Picks the next usable signed-in account with room left for every model in the batch.
 * Checks Local and Cloud sign-in status separately so a working Local login isn't skipped
 * when only its Cloud token is signed out, while mixed batches require both.
 */
export function pickBackupAccount(
  accounts: readonly AccountEntry[],
  args: {
    models: ReadonlySet<string>;
    hasLocal: boolean;
    hasCloud: boolean;
    now: number;
  },
): { from: AccountEntry; to: AccountEntry } | null {
  const current = accounts.find((account) => account.inUse);
  if (!current) return null;

  const candidate = accounts.find(
    (account) =>
      account.id !== current.id &&
      !account.needsSignIn &&
      !(args.hasLocal && account.localSignedOut) &&
      !(args.hasCloud && account.signedOut) &&
      !(!args.hasLocal && !args.hasCloud && (account.signedOut || account.localSignedOut)) &&
      (account.id !== "local" || Boolean(account.email)) &&
      !atLimit(account, args.models, args.now),
  );
  if (!candidate) return null;
  return { from: current, to: candidate };
}

/** Reads the model from the stored `client/turn/requested` row matching `requestId` (or newest). */
export function extractTurnModel(
  rows: readonly { type?: unknown; data?: unknown }[],
  requestId: string,
): string | null {
  const requests = rows.filter((row) => row.type === "client/turn/requested");
  const pick =
    requests.find((row) => {
      const data = row.data as { requestId?: unknown } | null | undefined;
      return data?.requestId === requestId;
    }) ?? requests[0];
  if (!pick || typeof pick.data !== "object" || pick.data === null) return null;
  const data = pick.data as {
    execution?: { model?: unknown } | null;
    request?: { params?: { model?: unknown } | null } | null;
  };
  const model = data.execution?.model ?? data.request?.params?.model;
  return typeof model === "string" && model.trim().length > 0
    ? model.trim()
    : null;
}

/** Integer delay in [minMs, maxMs] (inclusive). */
export function randomDelayMs(
  minMs: number,
  maxMs: number,
  rand: () => number = Math.random,
): number {
  if (maxMs <= minMs) return Math.max(0, Math.round(minMs));
  const clamped = Math.min(1, Math.max(0, rand()));
  return Math.round(minMs + clamped * (maxMs - minMs));
}
