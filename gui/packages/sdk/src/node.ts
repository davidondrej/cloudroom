import { CALLER_TOKEN_HEADER, createCallerProofFetch } from "@cloudroom/config/caller-proof";
import { loadCliConfig, type CliConfig } from "@cloudroom/config/cli";
import { createHostDaemonLocalClient, DEFAULT_HOST_DAEMON_LOCAL_BIND_HOST } from "@cloudroom/host-daemon-contract";
import { pluginMutationResponseSchema, type PluginMutationResponse } from "./areas/extensions.js";
import { createGuideArea } from "./areas/guide.js";
import {
  DEFAULT_THREAD_WAIT_POLL_INTERVAL_MS,
  DEFAULT_THREAD_WAIT_TIMEOUT_MS,
  retryConnectionReset,
  ThreadWaitTimeoutError,
  ThreadWaitUnreachableError,
} from "./areas/threads.js";
import { createBuiltinPlanCommandTextInput, createRoomSdk, type RoomSdk, type RoomSdkAreas } from "./core.js";
import {
  createHttpTransport,
  createRequestTimeoutFetch,
  DEFAULT_ROOM_REQUEST_TIMEOUT_MS,
  linuxSandboxRefusedMessage,
  RoomHttpError,
  RoomRequestTimeoutError,
  type FetchImplementation,
  type RoomHttpErrorArgs,
  type RoomRealtimeSocket,
  type RoomRealtimeSocketFactory,
  type RoomRealtimeSocketMessageEvent,
  type RoomSdkContext,
  type RoomSdkTransport,
} from "./http.js";
import { createNodeWebsocketFactory } from "./node-websocket.js";

export interface CreateNodeTransportArgs {
  baseUrl?: string;
  callerToken?: string;
  cliConfig?: CliConfig;
  fetch?: FetchImplementation;
  realtimeUrl?: string;
  timeoutMs?: number;
  websocket?: RoomRealtimeSocketFactory;
}

export interface CreateNodeRoomSdkArgs extends CreateNodeTransportArgs {
  context?: RoomSdkContext;
}

export interface FetchLocalHostIdArgs {
  cliConfig?: CliConfig;
  hostDaemonUrl?: string;
}

function attachCallerToken(baseFetch: FetchImplementation, token: string): FetchImplementation {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(CALLER_TOKEN_HEADER, token);
    return baseFetch(input, { ...init, headers });
  };
}

export function createNodeTransport(args: CreateNodeTransportArgs = {}): RoomSdkTransport {
  const baseFetch =
    args.fetch ?? createRequestTimeoutFetch({ timeoutMs: args.timeoutMs ?? DEFAULT_ROOM_REQUEST_TIMEOUT_MS });
  const baseUrl = args.baseUrl ?? (args.cliConfig ?? loadCliConfig()).ROOM_SERVER_URL;
  return createHttpTransport({
    baseUrl,
    fetch: args.callerToken === undefined ? createCallerProofFetch(baseFetch) : attachCallerToken(baseFetch, args.callerToken),
    realtimeUrl: args.realtimeUrl,
    runtime: "node",
    websocket: args.websocket ?? createNodeWebsocketFactory({ callerToken: args.callerToken }),
  });
}

export function createNodeRoomSdk(args: CreateNodeRoomSdkArgs = {}): RoomSdk {
  return createRoomSdk({
    context: args.context,
    guide: createGuideArea(),
    transport: createNodeTransport(args),
  });
}

export async function fetchLocalHostId(args: FetchLocalHostIdArgs = {}): Promise<string | null> {
  try {
    const port = (args.cliConfig ?? loadCliConfig()).ROOM_HOST_DAEMON_PORT;
    const client = createHostDaemonLocalClient(
      args.hostDaemonUrl ?? `http://${DEFAULT_HOST_DAEMON_LOCAL_BIND_HOST}:${port}`,
    );
    const res = await client.status.$get();
    if (!res.ok) return null;
    const body = await res.json();
    return body.hostId;
  } catch {
    return null;
  }
}

export {
  createRoomSdk as createBbSdk,
  createHttpTransport,
  createRequestTimeoutFetch,
  DEFAULT_ROOM_REQUEST_TIMEOUT_MS as DEFAULT_BB_REQUEST_TIMEOUT_MS,
  linuxSandboxRefusedMessage,
  RoomHttpError as BbHttpError,
  RoomRequestTimeoutError as BbRequestTimeoutError,
  pluginMutationResponseSchema,
  createBuiltinPlanCommandTextInput,
  createGuideArea,
  DEFAULT_THREAD_WAIT_POLL_INTERVAL_MS,
  DEFAULT_THREAD_WAIT_TIMEOUT_MS,
  retryConnectionReset,
  ThreadWaitTimeoutError,
  ThreadWaitUnreachableError,
};
export type {
  PluginMutationResponse,
  RoomSdk as BbSdk,
  RoomSdkAreas as BbSdkAreas,
  RoomSdkContext as BbSdkContext,
  RoomSdkTransport as BbSdkTransport,
  FetchImplementation,
  RoomRealtimeSocket as BbRealtimeSocket,
  RoomRealtimeSocketFactory as BbRealtimeSocketFactory,
  RoomRealtimeSocketMessageEvent as BbRealtimeSocketMessageEvent,
  RoomHttpErrorArgs as BbHttpErrorArgs,
};
export type * from "./public-types.js";
