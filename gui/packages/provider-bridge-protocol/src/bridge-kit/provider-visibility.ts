import type { JsonRpcMessage } from "./runtime-json-rpc.js";

export type ProviderRawEventCoverage = "normalized" | "noise" | "unknown";

export interface ProviderRawEventDescription {
  kind: string;
  coverage: ProviderRawEventCoverage;
}

export interface ProviderParsedRawEvent {
  kind: string;
}

export interface ProviderVisibilityMetadata<
  TRawEvent extends ProviderParsedRawEvent = ProviderParsedRawEvent,
> {
  parseRawEvent(event: JsonRpcMessage): TRawEvent;
  describeParsedRawEvent(event: TRawEvent): ProviderRawEventDescription;
  describeRawEvent(event: JsonRpcMessage): ProviderRawEventDescription;
}

export interface CreateProviderVisibilityMetadataArgs<
  TRawEvent extends ProviderParsedRawEvent,
> {
  parseRawEvent(event: JsonRpcMessage): TRawEvent;
  describeParsedRawEvent(event: TRawEvent): ProviderRawEventDescription;
}

export function createProviderVisibilityMetadata<
  TRawEvent extends ProviderParsedRawEvent,
>(
  args: CreateProviderVisibilityMetadataArgs<TRawEvent>,
): ProviderVisibilityMetadata<TRawEvent> {
  const { parseRawEvent, describeParsedRawEvent } = args;
  return {
    parseRawEvent,
    describeParsedRawEvent,
    describeRawEvent: (event) => describeParsedRawEvent(parseRawEvent(event)),
  };
}
