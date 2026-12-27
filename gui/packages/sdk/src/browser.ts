import { createBuiltinPlanCommandTextInput, createRoomSdk, type RoomSdk, type RoomSdkAreas } from "./core.js";
import {
  createHttpTransport,
  RoomHttpError,
  RoomRequestTimeoutError,
  type RoomHttpErrorArgs,
  type RoomRealtimeSocketFactory,
  type RoomSdkContext,
  type RoomSdkTransport,
} from "./http.js";

export interface CreateBrowserTransportArgs {
  baseUrl?: string;
  fetch?: typeof fetch;
  realtimeUrl?: string;
  websocket?: RoomRealtimeSocketFactory;
}

export interface CreateBrowserRoomSdkArgs extends CreateBrowserTransportArgs {
  context?: RoomSdkContext;
}

export type BrowserRoomSdk = RoomSdkAreas;

export function createBrowserTransport(args: CreateBrowserTransportArgs = {}): RoomSdkTransport {
  return createHttpTransport({
    baseUrl: args.baseUrl,
    fetch: args.fetch,
    realtimeUrl: args.realtimeUrl,
    runtime: "browser",
    websocket: args.websocket,
  });
}

export function createBrowserRoomSdk(args: CreateBrowserRoomSdkArgs = {}): BrowserRoomSdk {
  return createRoomSdk({
    context: args.context,
    transport: createBrowserTransport(args),
  });
}

export {
  RoomHttpError,
  RoomRequestTimeoutError,
  createRoomSdk,
  createBuiltinPlanCommandTextInput,
  createHttpTransport,
};
export type {
  RoomHttpErrorArgs,
  RoomSdk,
  RoomSdkAreas,
  RoomSdkContext,
  RoomSdkTransport,
};
export type * from "./public-types.js";
