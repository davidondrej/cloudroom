import { getConnInfo } from "@hono/node-server/conninfo";
import {
  APP_SURFACE_API,
  APP_SURFACE_HEADER_NAME,
  LEGACY_APP_SURFACE_HEADER_NAME,
  NATIVE_APP_SURFACE_HEADER_NAME,
  parseNativeAppSurface,
  parseRequestAppSurface,
  type RequestAppSurface,
} from "@cloudroom/config/app-surface";
import type { Context } from "hono";

export const TRUSTED_REMOTE_ADDRESS_CONTEXT_KEY = "roomTrustedRemoteAddress";
const GATE_AUTH_HEADER_NAME = "x-room-gate-auth";
const LEGACY_GATE_AUTH_HEADER_NAME = "x-bb-gate-auth";
const GATE_MACHINE_ID_HEADER_NAME = "x-room-gate-machine-id";
const LEGACY_GATE_MACHINE_ID_HEADER_NAME = "x-bb-gate-machine-id";
type GateAuthKind = "machine" | "session";

export interface GateAuthHeaderReader {
  req: { header(name: string): string | undefined };
}

interface TrustedRemoteAddressReader {
  get(key: typeof TRUSTED_REMOTE_ADDRESS_CONTEXT_KEY): string | undefined;
}

declare module "hono" {
  interface ContextVariableMap {
    [TRUSTED_REMOTE_ADDRESS_CONTEXT_KEY]: string | undefined;
  }
}

export function captureTrustedRemoteAddress(context: Context): void {
  try {
    context.set(
      TRUSTED_REMOTE_ADDRESS_CONTEXT_KEY,
      getConnInfo(context).remote.address,
    );
  } catch {
    context.set(TRUSTED_REMOTE_ADDRESS_CONTEXT_KEY, undefined);
  }
}

export function getTrustedRemoteAddress(
  context: TrustedRemoteAddressReader,
): string | undefined {
  return context.get(TRUSTED_REMOTE_ADDRESS_CONTEXT_KEY);
}

export function getGateAuthKind(
  context: GateAuthHeaderReader,
): GateAuthKind | null {
  const value =
    context.req.header(GATE_AUTH_HEADER_NAME) ??
    context.req.header(LEGACY_GATE_AUTH_HEADER_NAME);
  return value === "machine" || value === "session" ? value : null;
}

export function getGateMachineId(context: GateAuthHeaderReader): string | null {
  const value = (
    context.req.header(GATE_MACHINE_ID_HEADER_NAME) ??
    context.req.header(LEGACY_GATE_MACHINE_ID_HEADER_NAME)
  )?.trim();
  return value ? value : null;
}

export function resolveRequestAppSurface(context: Context): RequestAppSurface {
  return (
    parseNativeAppSurface(context.req.header(NATIVE_APP_SURFACE_HEADER_NAME)) ??
    parseRequestAppSurface(
      context.req.header(APP_SURFACE_HEADER_NAME) ??
        context.req.header(LEGACY_APP_SURFACE_HEADER_NAME),
    ) ?? APP_SURFACE_API
  );
}
