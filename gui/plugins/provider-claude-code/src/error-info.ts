import type {
  ProviderErrorCategory,
  ProviderErrorInfo,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type {
  ClaudeAssistantMessageError,
  ClaudeResultSubtype,
} from "./schemas.js";

interface ClaudeErrorInfoInput {
  code?: ClaudeAssistantMessageError;
  httpStatusCode?: number | null;
  resultSubtype?: string;
  detail?: string;
}

// Claude Code reports network outages as `server_error` without an HTTP status;
// match its error strings and parenthesized socket codes directly.
const NETWORK_FAILURE_RE =
  /Can't reach the API server|No internet route|Unable to connect to API|Connection dropped|Connection refused|\((?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN)\)/;

// Shared pool saturation (distinct from a user's plan/reset window, #2284).
const CAPACITY_POOL_RE =
  /capacity|overloaded|saturated|temporarily limiting|high load|not your usage limit/i;

const NOT_USAGE_LIMIT_RE = /not your usage limit/i;
const RESET_HINT_RE = /reset/i;

export function requiresUsageCredits(text: string): boolean {
  return /^\s*(?:API Error:\s*)?Fable \d+(?:\.\d+)* requires usage credits\./u.test(
    text,
  );
}

const CODE_CATEGORY_MAP = new Map<string, ProviderErrorCategory>([
  ["authentication_failed", "unauthorized"],
  ["oauth_org_not_allowed", "unauthorized"],
  ["billing_error", "billing"],
  ["rate_limit", "rate-limit"],
  ["invalid_request", "bad-request"],
  ["model_not_found", "bad-request"],
  ["server_error", "internal"],
  ["max_output_tokens", "max-output-tokens"],
]);

const SUBTYPE_CATEGORY_MAP = new Map<
  ClaudeResultSubtype,
  ProviderErrorCategory
>([
  ["success", "unknown"],
  ["error_during_execution", "unknown"],
  ["error_max_turns", "max-turns"],
  ["error_max_budget_usd", "budget-exceeded"],
  ["error_max_structured_output_retries", "structured-output-retries"],
]);

function categoryForHttpStatus(status: number): ProviderErrorCategory {
  if (status === 402) return "billing";
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 429) return "rate-limit";
  if (status === 529) return "overloaded";
  if (status >= 400 && status < 500) return "bad-request";
  if (status >= 500 && status < 600) return "internal";
  return "unknown";
}

function asKnownResultSubtype(
  value: string | undefined,
): ClaudeResultSubtype | null {
  if (
    value !== undefined &&
    SUBTYPE_CATEGORY_MAP.has(value as ClaudeResultSubtype)
  ) {
    return value as ClaudeResultSubtype;
  }
  return null;
}

function classifyBaseCategory(
  input: ClaudeErrorInfoInput,
  httpStatusCode: number | null,
  subtype: ClaudeResultSubtype | null,
): ProviderErrorCategory {
  if (
    httpStatusCode === null &&
    input.detail !== undefined &&
    NETWORK_FAILURE_RE.test(input.detail)
  ) {
    return "connection-failed";
  }
  if (input.code !== undefined) {
    if (httpStatusCode === 529) return "overloaded";
    const mapped = CODE_CATEGORY_MAP.get(input.code);
    if (mapped !== undefined) return mapped;
    return httpStatusCode !== null
      ? categoryForHttpStatus(httpStatusCode)
      : "unknown";
  }
  if (httpStatusCode !== null) return categoryForHttpStatus(httpStatusCode);
  return subtype !== null
    ? (SUBTYPE_CATEGORY_MAP.get(subtype) ?? "unknown")
    : "unknown";
}

function isTransientCapacitySaturation(
  category: ProviderErrorCategory,
  detail: string | undefined,
): boolean {
  if (category !== "rate-limit" || detail === undefined) return false;
  if (NOT_USAGE_LIMIT_RE.test(detail)) return true;
  return CAPACITY_POOL_RE.test(detail) && !RESET_HINT_RE.test(detail);
}

export function buildClaudeProviderErrorInfo(
  args: ClaudeErrorInfoInput,
): ProviderErrorInfo | null {
  const httpStatusCode = args.httpStatusCode ?? null;
  const subtype = asKnownResultSubtype(args.resultSubtype);
  const rawCategory = classifyBaseCategory(args, httpStatusCode, subtype);
  const category = isTransientCapacitySaturation(rawCategory, args.detail)
    ? "overloaded"
    : rawCategory;
  const providerCode =
    args.code ?? (subtype !== null && subtype !== "success" ? subtype : null);

  if (
    category === "unknown" &&
    providerCode === null &&
    httpStatusCode === null
  ) {
    return null;
  }
  return { category, providerCode, httpStatusCode };
}
