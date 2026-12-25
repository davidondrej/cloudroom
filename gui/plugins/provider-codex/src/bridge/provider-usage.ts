import {
  experimental_clampPercent as clampPercent,
  experimental_findCliExecutable as findCliExecutable,
  type ProviderUsage,
  type ProviderUsageResult,
  type ProviderUsageWindow,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import { fetchChatGpt } from "../ai/chatgpt-fetch.js";
import {
  readCodexAuthFile,
  type CodexAuthCredentials,
} from "../ai/codex-auth.js";
import { fetchWithProxyFallback } from "./proxy-fallback.js";

const WHAM_USAGE_ENDPOINT = "https://chatgpt.com/backend-api/wham/usage";
const USAGE_TIMEOUT_MS = 15_000;

const WINDOW_KIND_BY_SECONDS: Readonly<
  Record<number, ProviderUsageWindow["kind"]>
> = {
  18_000: "five-hour",
  86_400: "daily",
  604_800: "weekly",
};

const PLAN_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  education: "Education",
  edu: "Education",
  enterprise: "Enterprise",
};

const rawUsageWindowSchema = z.object({
  used_percent: z.number(),
  reset_at: z.number().nullish(),
  limit_window_seconds: z.number().nullish(),
});

const rawUsageResponseSchema = z.object({
  plan_type: z.string().nullish(),
  rate_limit: z
    .object({
      allowed: z.boolean().nullish(),
      limit_reached: z.boolean().nullish(),
      primary_window: rawUsageWindowSchema.nullish(),
      secondary_window: rawUsageWindowSchema.nullish(),
    })
    .nullish(),
  credits: z
    .object({
      has_credits: z.boolean().nullish(),
      unlimited: z.boolean().nullish(),
      balance: z.union([z.string(), z.number()]).nullish(),
    })
    .nullish()
    .catch(null),
});

function formatPlanLabel(planType: string | null | undefined): string | null {
  if (!planType) return null;
  return (
    PLAN_DISPLAY_NAMES[planType] ??
    `${planType.charAt(0).toUpperCase()}${planType.slice(1)}`
  );
}

function toUsageWindow(
  raw: z.infer<typeof rawUsageWindowSchema> | null | undefined,
  defaultLabel: string,
): ProviderUsageWindow | null {
  if (!raw) return null;
  const seconds = raw.limit_window_seconds ?? -1;
  const kind = WINDOW_KIND_BY_SECONDS[seconds] ?? "custom";
  return {
    kind,
    label: seconds === 604_800 ? "Weekly limit" : defaultLabel,
    usedPercent: clampPercent(raw.used_percent),
    resetsAt:
      raw.reset_at != null && Number.isFinite(raw.reset_at)
        ? new Date(raw.reset_at * 1_000).toISOString()
        : null,
  };
}

function extractActiveCredits(
  parsed: z.infer<typeof rawUsageResponseSchema>,
): { detail: string | null } | null {
  const rl = parsed.rate_limit;
  const isAtLimit =
    rl?.limit_reached === true ||
    (rl?.primary_window != null && rl.primary_window.used_percent >= 100) ||
    (rl?.secondary_window != null && rl.secondary_window.used_percent >= 100);

  if (
    !isAtLimit ||
    parsed.credits?.has_credits !== true ||
    parsed.credits.unlimited === true ||
    rl?.allowed === false
  ) {
    return null;
  }

  const rawBalance = parsed.credits.balance;
  if (rawBalance == null || rawBalance === "") return { detail: null };
  const text = String(rawBalance);
  return {
    detail: /^[\d.,]+$/u.test(text) ? `${text} credits left` : `${text} left`,
  };
}

export function normalizeCodexUsagePayload(
  raw: unknown,
  accountEmail: string | null,
): ProviderUsage {
  const parsed = rawUsageResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      status: "error",
      message: "Codex usage response was malformed.",
      planLabel: null,
      accountEmail,
    };
  }

  const windows: ProviderUsageWindow[] = [];
  const primary = toUsageWindow(
    parsed.data.rate_limit?.primary_window,
    "Current session",
  );
  const secondary = toUsageWindow(
    parsed.data.rate_limit?.secondary_window,
    "Weekly limit",
  );
  if (primary) windows.push(primary);
  if (secondary) windows.push(secondary);

  return {
    status: "ok",
    accountEmail,
    planLabel: formatPlanLabel(parsed.data.plan_type),
    credits: extractActiveCredits(parsed.data),
    plan: parsed.data.plan_type
      ? { id: parsed.data.plan_type, multiplier: null }
      : null,
    windows,
  };
}

export async function loadCodexCredentials(): Promise<CodexAuthCredentials | null> {
  const auth = await readCodexAuthFile();
  if (auth.state === "ok") return auth.credentials;
  if (auth.state === "missing" || auth.state === "unusable") return null;
  throw auth.error;
}

function usageError(
  message: string,
  accountEmail: string | null = null,
): ProviderUsageResult {
  return {
    supported: true,
    usage: { status: "error", message, planLabel: null, accountEmail },
  };
}

export async function getCodexProviderUsage(): Promise<ProviderUsageResult> {
  const cliInstalled = findCliExecutable("codex") !== null;
  const notInstalled: ProviderUsageResult = {
    supported: true,
    usage: { status: "not_installed" },
  };

  let creds: CodexAuthCredentials | null;
  try {
    creds = await loadCodexCredentials();
  } catch (err) {
    if (!cliInstalled) return notInstalled;
    return usageError(err instanceof Error ? err.message : String(err));
  }

  if (!cliInstalled && (creds?.type !== "chatgpt" || creds.expired)) {
    return notInstalled;
  }
  if (creds === null) {
    return { supported: true, usage: { status: "unauthenticated" } };
  }
  if (creds.type === "apiKey") {
    return usageError(
      "Codex is authenticated with an API key, which has no subscription usage limits.",
    );
  }
  if (creds.expired) {
    if (creds.canRenew) {
      return usageError(
        "Codex renews its sign-in on its next reply. Usage shows after that.",
        creds.accountEmail,
      );
    }
    return { supported: true, usage: { status: "expired" } };
  }

  const requestHeaders = new Headers({
    Authorization: `Bearer ${creds.accessToken}`,
    "chatgpt-account-id": creds.accountId,
    originator: "cloudroom",
    "User-Agent": "cloudroom-provider-codex",
    Accept: "application/json",
  });
  if (creds.isFedrampAccount) requestHeaders.set("X-OpenAI-Fedramp", "true");

  try {
    const response = await fetchWithProxyFallback((init) =>
      fetchChatGpt({
        url: WHAM_USAGE_ENDPOINT,
        init: (cfHeaders) => {
          const merged = new Headers(requestHeaders);
          for (const [k, v] of cfHeaders) merged.set(k, v);
          return {
            ...init,
            headers: merged,
            signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
          };
        },
      }),
    );

    if (response.status === 401) {
      return cliInstalled
        ? { supported: true, usage: { status: "expired" } }
        : notInstalled;
    }
    if (!response.ok) {
      return usageError(
        `Codex usage request failed (HTTP ${response.status}).`,
        creds.accountEmail,
      );
    }

    const normalized = normalizeCodexUsagePayload(
      await response.json(),
      creds.accountEmail,
    );
    return {
      supported: true,
      usage: {
        ...normalized,
        accountKey: creds.accountId
          ? `openai:chatgpt:${creds.accountId}`
          : null,
      },
    };
  } catch (err) {
    return usageError(
      err instanceof Error ? err.message : String(err),
      creds.accountEmail,
    );
  }
}
