import type { UsageProvider } from "./usage-schema.js";
import type { UsageMeasurement } from "./usage-source-contract.js";

export function normalizeUsageMeasurement(
  measurement: UsageMeasurement,
): UsageMeasurement {
  if (measurement.usage.status !== "ok") return measurement;
  const usage = measurement.usage;
  const labels: Record<string, string> = {
    free: "Free",
    go: "Go",
    plus: "Plus",
    pro: "Pro",
    max: "Max",
    team: "Team",
    business: "Business",
    enterprise: "Enterprise",
    education: "Education",
    edu: "Education",
  };
  const plan = usage.plan;
  // Anthropic renamed Max 20x to Ultra and Max 5x to plain Max on 2026-10-30.
  const planName =
    plan?.id === "max" && plan.multiplier === 20
      ? "Ultra"
      : plan
        ? labels[plan.id]
        : undefined;
  const windowLabels = {
    "five-hour": "Five-hour limit",
    daily: "Daily limit",
    weekly: "Weekly limit",
    custom: "",
  };
  return {
    ...measurement,
    usage: {
      ...usage,
      planLabel: planName ?? usage.planLabel,
      windows: usage.windows.map((window) => ({
        ...window,
        label:
          window.kind && window.kind !== "custom"
            ? window.model
              ? `${window.kind === "weekly" ? "Weekly" : windowLabels[window.kind]} · ${window.model.charAt(0).toUpperCase() + window.model.slice(1)}`
              : windowLabels[window.kind]
            : window.label,
      })),
    },
  };
}

type Identity = {
  providerId: string;
  accountKey?: string | null;
  scope: { kind: "shared" | "host" };
};

export function selectUsageResources<T>(
  resources: readonly T[],
  identify: (resource: T) => Identity,
): T[] {
  const result: T[] = [];
  const known = new Map<string, number>();
  for (const resource of resources) {
    const identity = identify(resource);
    if (!identity.accountKey) {
      result.push(resource);
      continue;
    }
    const key = JSON.stringify([identity.providerId, identity.accountKey]);
    const index = known.get(key);
    if (index === undefined) {
      known.set(key, result.length);
      result.push(resource);
    } else if (
      identity.scope.kind === "shared" &&
      identify(result[index]!).scope.kind !== "shared"
    )
      result[index] = resource;
  }
  return result;
}

/** Grok Build is Cursor renamed, and both draw on one plan. Marks the entries the card leaves out, so that plan shows
 *  once, as Grok Build. Two different accounts, or a Grok Build on a legacy SuperGrok plan, both stay. */
export function markSharedPlan(
  providers: UsageProvider[],
  accountKeys: ReadonlyMap<string, string>,
  observedAt: ReadonlyMap<string, number>,
): UsageProvider[] {
  const shown = (providerId: string) => {
    const group = providers.filter(
      (entry) =>
        entry.providerId === providerId &&
        entry.usage?.status !== "not_installed",
    );
    return group.find((entry) => entry.inUse) ?? group[0];
  };
  const grok = shown("acp-grok");
  const cursor = shown("acp-cursor");
  if (!grok || !cursor) return providers;
  const hide = (
    hidden: UsageProvider,
    kept = hidden === cursor ? grok : cursor,
  ) =>
    providers.map((entry) =>
      entry.providerId === hidden.providerId
        ? { ...entry, duplicate: true as const }
        : entry === grok || entry === cursor
          ? kept
          : entry,
    );
  const sameAdded =
    grok.accountId !== undefined &&
    grok.accountId !== "local" &&
    grok.accountId === cursor.accountId;
  if (sameAdded) return hide(cursor);
  if (grok.usage?.status !== "ok")
    return hide(cursor.usage?.status === "ok" ? grok : cursor);
  if (cursor.usage?.status !== "ok") return hide(cursor);
  const key = accountKeys.get(grok.id);
  if (!key || key !== accountKeys.get(cursor.id)) return providers;
  // One user can run each CLI on another team. Those pools reset apart.
  const [a, b] = [grok, cursor].map((entry) =>
    entry.usage?.status === "ok" ? entry.usage.windows[0]?.resetsAt : null,
  );
  if (a && b && Math.abs(Date.parse(a) - Date.parse(b)) > 60_000)
    return providers;
  // Grok Build's bars, unless Cursor's are fuller or much newer.
  const fuller = cursor.usage.windows.length > grok.usage.windows.length;
  const newer =
    (observedAt.get(cursor.id) ?? 0) - (observedAt.get(grok.id) ?? 0) >
    5 * 60_000;
  return hide(cursor, {
    ...grok,
    accountLabel: grok.accountLabel ?? cursor.accountLabel,
    usage:
      fuller || newer
        ? { ...cursor.usage, accountEmail: grok.usage.accountEmail }
        : grok.usage,
  });
}
