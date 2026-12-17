/** Cloud receipts only have a message. Local Pi also reports a typed error. */
export function uncensoredFailure(error: string | null | undefined, info?: { category: string; httpStatusCode: number | null; providerCode?: string | null } | null) {
  const text = error ?? "";
  const code = info?.httpStatusCode ?? Number(/^(?:HTTP )?(\d{3})\b/i.exec(text.trim())?.[1]);
  if (info?.category === "policy" || /content[_ -](?:policy|filter)|policy (?:violation|refusal)|this account is disabled/i.test(text)) return "policy";
  if (code === 401 || code === 403 || info?.category === "unauthorized" ||
      /authentication_error|Uncensored (?:access has been disabled|requires a paid|needs you to sign in)|one-time Uncensored notice|could not save your confirmation/i.test(text)) return "access";
  if (code === 402 || info?.providerCode === "cloud_usage_limit" || info?.category === "billing" || info?.category === "budget-exceeded" ||
      /out of Cloud Credits|insufficient_quota|too few Cloud Credits/i.test(text)) return "credits";
  if ([404, 429, 500, 502, 503, 504, 529].includes(code) || info?.category === "overloaded" || info?.category === "rate-limit" ||
      /rate_limit_error|too many requests|unknown Uncensored model|model (?:is )?(?:unavailable|not found)/i.test(text) ||
      /Uncensored(?:'s connection closed| is (?:unavailable|not set up)| had a problem| could not (?:reach|answer|check))|Cloud Credits could not be checked/i.test(text)) return "model";
  // A different harness or execution target cannot repair a rejected request.
  if (code === 400 || info?.category === "bad-request" || /invalid_request_error|too long for Uncensored|Uncensored (?:couldn't|needs a user message)|does not support image input/i.test(text)) return "request";
  return null;
}

export type CreditRetry = { at: number; until: number };

/** A provider-wide hold can fail even with credits left. Keep the delay across successful turns on other providers. */
export function nextCreditRetry(previous: CreditRetry | null | undefined, now: number, minutes: number): CreditRetry {
  if (previous && previous.until > now) return previous;
  const doubled = previous ? (previous.until - previous.at) * 2 : 0;
  const delay = Math.min(86_400_000, Math.max(3_600_000, minutes * 60_000, doubled));
  return { at: now, until: now + delay };
}

export function estimatedCredits(days: readonly { credits?: number | null }[]): string | null {
  if (days.some(day => day.credits === null)) return null;
  const total = days.reduce((sum, day) => sum + (day.credits ?? 0), 0);
  return total > 0 ? `${total < 0.1 ? "<0.1" : "~" + total.toFixed(1)} Cloud Credits` : null;
}
