type PiErrorCategory =
  | "billing"
  | "connection-failed"
  | "context-window-exceeded"
  | "internal"
  | "overloaded"
  | "rate-limit"
  | "unauthorized";

export interface ClassifiedPiErrorInfo {
  errorInfo?: {
    category: PiErrorCategory;
    providerCode: string | null;
    httpStatusCode: number | null;
  };
}

const HTTP_STATUS_TO_CATEGORY: Readonly<Record<number, PiErrorCategory>> = {
  401: "unauthorized",
  402: "billing",
  403: "unauthorized",
  429: "rate-limit",
  500: "internal",
  502: "internal",
  503: "overloaded",
  504: "internal",
  529: "overloaded",
};

const LEADING_HTTP_STATUS = /^(?:HTTP\s+)?(\d{3})(?=[\s:]|$)/i;
const JSON_EMBEDDED_STATUS = /\\?"code\\?"\s*:\s*(401|402|403|429|503|529)\b/;
const LLAMACPP_PORT_REFUSED =
  /\bECONNREFUSED\b.*(?:127\.0\.0\.1|localhost|\[::1\]):9931\b/i;

const DETAIL_PATTERNS: ReadonlyArray<readonly [RegExp, PiErrorCategory]> = [
  [
    /^fetch failed$|\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN)\b/,
    "connection-failed",
  ],
  [
    /exceed_context_size_error|context_length_exceeded|exceeds the available context (?:size|budget)|context size has been exceeded|(?:longer|greater) than the context length|maximum context length/i,
    "context-window-exceeded",
  ],
  [
    /purchase pre-paid credits|insufficient (?:balance|credits?|funds?)|credit balance is too low|payment required/i,
    "billing",
  ],
  [
    /rate_limit_error|too many requests|quotaValue|RESOURCE_EXHAUSTED|token plan usage limit/i,
    "rate-limit",
  ],
  [
    /experiencing high demand|overloaded_error|temporarily overloaded/i,
    "overloaded",
  ],
  [
    /authentication required|invalid api key|incorrect api key/i,
    "unauthorized",
  ],
];

const COMPACTION_NOOP_REASONS = new Set<string>([
  "Compaction failed: Nothing to compact (session too small)",
  "Compaction failed: Already compacted",
]);

export function isCompactionNoopMessage(message: string): boolean {
  return COMPACTION_NOOP_REASONS.has(message.trim());
}

export function formatCompactionFailureText(detail: string): string {
  return /compaction|context overflow/iu.test(detail)
    ? detail
    : `Context compaction failed: ${detail}`;
}

export function classifyPiErrorDetail(
  rawDetail: string,
): ClassifiedPiErrorInfo {
  const detail = rawDetail.trim();
  const statusMatch =
    LEADING_HTTP_STATUS.exec(detail) ?? JSON_EMBEDDED_STATUS.exec(detail);
  const parsedStatus = statusMatch ? Number(statusMatch[1]) : null;
  const fromStatus =
    parsedStatus !== null ? HTTP_STATUS_TO_CATEGORY[parsedStatus] : undefined;

  const category =
    fromStatus ??
    DETAIL_PATTERNS.find(([pattern]) => pattern.test(detail))?.[1] ??
    null;

  if (!category) {
    return {};
  }

  return {
    errorInfo: {
      category,
      providerCode:
        category === "connection-failed" && LLAMACPP_PORT_REFUSED.test(detail)
          ? "llamacpp_disconnected"
          : null,
      httpStatusCode: fromStatus !== undefined ? parsedStatus : null,
    },
  };
}
