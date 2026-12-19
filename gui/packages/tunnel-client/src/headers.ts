import type { HeaderPair } from "@cloudroom/tunnel-contract";

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
]);
const GATE_AUTH_HEADER = "x-room-gate-auth";
const LEGACY_GATE_AUTH_HEADER = "x-bb-gate-auth";

export interface LoopbackHeaderRewrite {
  publicOrigin: string;
  loopbackOrigin: string;
  host?: string;
  headers?: Readonly<Record<string, string>>;
  /**
   * When true, always stamp `x-room-gate-auth` ("machine" if sent by the relay, otherwise "session")
   * and strip any spoofed or legacy gate-auth headers before forwarding to loopback.
   */
  enforceGateAuth?: boolean;
}

function isGateAuthHeader(lowerName: string): boolean {
  return (
    lowerName === GATE_AUTH_HEADER || lowerName === LEGACY_GATE_AUTH_HEADER
  );
}

export function headersForLoopbackRequest(
  headers: HeaderPair[],
  rewrite: LoopbackHeaderRewrite,
): Record<string, string> {
  const overrideNames = new Set(
    Object.keys(rewrite.headers ?? {}).map((name) => name.toLowerCase()),
  );
  const out: Record<string, string> = {};
  let gateAuth: "machine" | "session" = "session";

  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (rewrite.enforceGateAuth && isGateAuthHeader(lower)) {
      if (value === "machine") gateAuth = "machine";
      continue;
    }
    if (STRIPPED_REQUEST_HEADERS.has(lower) || overrideNames.has(lower)) {
      continue;
    }
    out[name] =
      lower === "origin" && value === rewrite.publicOrigin
        ? rewrite.loopbackOrigin
        : value;
  }

  if (rewrite.host !== undefined) {
    out.Host = rewrite.host;
  }
  for (const [name, value] of Object.entries(rewrite.headers ?? {})) {
    if (rewrite.enforceGateAuth && isGateAuthHeader(name.toLowerCase())) {
      continue;
    }
    out[name] = value;
  }
  if (rewrite.enforceGateAuth) {
    out[GATE_AUTH_HEADER] = gateAuth;
  }
  return out;
}
