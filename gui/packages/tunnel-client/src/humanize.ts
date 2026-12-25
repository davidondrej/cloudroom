const TIMEOUT_PATTERN = /timed out|timeout|ETIMEDOUT/i;

export function humanizeTransportError(error: Error, host: string): string {
  const code = (error as NodeJS.ErrnoException).code;
  let reason: string;
  switch (code) {
    case "ECONNREFUSED":
      reason = "connection refused";
      break;
    case "ENOTFOUND":
    case "EAI_AGAIN":
      reason = "host not found";
      break;
    case "ETIMEDOUT":
      reason = "timed out";
      break;
    default:
      if (TIMEOUT_PATTERN.test(error.message)) reason = "timed out";
      else if (code === "ECONNRESET") reason = "connection reset";
      else reason = error.message;
      break;
  }
  return `can't reach ${host} — ${reason}`;
}
