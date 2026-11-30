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
  RoomHttpError as BbHttpError,
  RoomRequestTimeoutError as BbRequestTimeoutError,
  createRoomSdk as createBbSdk,
  createBuiltinPlanCommandTextInput,
  createHttpTransport,
};
export type {
  RoomHttpErrorArgs as BbHttpErrorArgs,
  RoomSdk as BbSdk,
  RoomSdkAreas as BbSdkAreas,
  RoomSdkContext as BbSdkContext,
  RoomSdkTransport as BbSdkTransport,
};
export type * from "./public-types.js";
