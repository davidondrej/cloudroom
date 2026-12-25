import {
  createProviderVisibilityMetadata,
  getStringProperty,
  isRecord,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import type {
  JsonRpcMessage,
  ProviderRawEventDescription,
  ProviderVisibilityMetadata,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import {
  ACP_FS_WRITE_METHOD,
  ACP_TURN_COMPLETED_METHOD,
  ACP_TURN_STARTED_METHOD,
  ACP_UPDATE_METHOD,
  ACP_WARNING_METHOD,
} from "./bridge-protocol.js";

const METHOD_COVERAGE = new Set<string>([
  "thread/identity",
  "error",
  ACP_TURN_STARTED_METHOD,
  ACP_TURN_COMPLETED_METHOD,
  ACP_FS_WRITE_METHOD,
  ACP_WARNING_METHOD,
]);

const UPDATE_KIND_COVERAGE: ReadonlyMap<string, "normalized" | "noise"> =
  new Map([
    ["agent_message_chunk", "normalized"],
    ["agent_thought_chunk", "normalized"],
    ["tool_call", "normalized"],
    ["tool_call_update", "normalized"],
    ["plan", "normalized"],
    ["usage_update", "normalized"],
    ["user_message_chunk", "noise"],
    ["available_commands_update", "noise"],
    ["current_mode_update", "noise"],
    ["config_option_update", "noise"],
    ["session_info_update", "noise"],
  ]);

type ParsedRawAcpEvent =
  | { kind: "rpc"; method: string }
  | { kind: "session_update"; subtype: string }
  | { kind: "malformed_update" };

function parseEvent(message: JsonRpcMessage): ParsedRawAcpEvent {
  if (message.method !== ACP_UPDATE_METHOD) {
    return { kind: "rpc", method: message.method };
  }
  const params = message.params;
  const rawUpdate = isRecord(params) ? params["update"] : undefined;
  const subtype = isRecord(rawUpdate)
    ? getStringProperty(rawUpdate, "sessionUpdate")
    : undefined;
  return subtype
    ? { kind: "session_update", subtype }
    : { kind: "malformed_update" };
}

function describeEvent(parsed: ParsedRawAcpEvent): ProviderRawEventDescription {
  if (parsed.kind === "rpc") {
    return {
      kind: parsed.method,
      coverage: METHOD_COVERAGE.has(parsed.method) ? "normalized" : "unknown",
    };
  }
  if (parsed.kind === "malformed_update") {
    return { kind: ACP_UPDATE_METHOD, coverage: "unknown" };
  }
  return {
    kind: `${ACP_UPDATE_METHOD}:${parsed.subtype}`,
    coverage: UPDATE_KIND_COVERAGE.get(parsed.subtype) ?? "unknown",
  };
}

export const acpVisibilityMetadata: ProviderVisibilityMetadata<ParsedRawAcpEvent> =
  createProviderVisibilityMetadata({
    parseRawEvent: parseEvent,
    describeParsedRawEvent: describeEvent,
  });
