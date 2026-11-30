export const SEND_AT_HELP =
  "Dispatch at an ISO 8601 timestamp (2026-08-25T09:00) or a duration from now (30s, 10m, 2h, 7d)";

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

const RELATIVE_RE = /^(\d+(?:\.\d+)?)(s|m|h|d)$/;
const BARE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/;

function invalidSendAt(raw: string, reason: string): Error {
  return new Error(
    `Invalid --send-at value '${raw}'. ${reason} Expected an ISO 8601 timestamp such as 2026-08-25T09:00 or a duration such as 30s, 10m, 2h, or 7d.`,
  );
}

export function parseSendAt(raw: string, now = Date.now()): number {
  const input = raw.trim();
  if (!input) throw invalidSendAt(raw, "It is empty.");

  const rel = RELATIVE_RE.exec(input.toLowerCase());
  if (rel) {
    const target = Math.round(now + Number.parseFloat(rel[1]) * UNIT_MS[rel[2]]);
    if (target <= now) {
      throw new Error(
        `--send-at must be in the future; '${raw}' is zero time from now.`,
      );
    }
    return target;
  }

  if (BARE_DATE_RE.test(input)) {
    throw invalidSendAt(
      raw,
      "A date alone has no time of day, and the time zone it means is ambiguous.",
    );
  }
  if (!ISO_DATETIME_RE.test(input)) {
    throw invalidSendAt(raw, "It is neither a timestamp nor a duration.");
  }

  const ts = Date.parse(input.replace(" ", "T"));
  if (!Number.isFinite(ts)) {
    throw invalidSendAt(raw, "It is not a real date.");
  }
  if (ts <= now) {
    throw new Error(
      `--send-at must be in the future; '${raw}' resolves to ${new Date(ts).toLocaleString()}, which has already passed.`,
    );
  }
  return ts;
}

export function formatQueueSendCountdown(
  sendAt: number | null,
  now = Date.now(),
): string {
  if (sendAt === null) return "-";
  const delta = sendAt - now;
  if (delta <= 0) return "due";
  if (delta < UNIT_MS.m) return `in ${Math.max(1, Math.round(delta / UNIT_MS.s))}s`;
  if (delta < UNIT_MS.h) return `in ${Math.floor(delta / UNIT_MS.m)}m`;
  if (delta < UNIT_MS.d) return `in ${Math.floor(delta / UNIT_MS.h)}h`;
  return `in ${Math.floor(delta / UNIT_MS.d)}d`;
}
