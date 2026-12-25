import {
  createProviderVisibilityMetadata,
  getRecordProperty,
  getStringProperty,
  isRecord,
  type JsonRpcMessage,
  type ProviderRawEventCoverage,
  type ProviderRawEventDescription,
  type ProviderVisibilityMetadata,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { ServerNotification } from "./generated/codex-app-server/schema/ServerNotification.js";

type CodexNotificationMethod = ServerNotification["method"];

const STATIC_NOTIFICATION_COVERAGE = {
  "account/login/completed": "unknown",
  "account/rateLimits/updated": "normalized",
  "account/updated": "noise",
  "app/list/updated": "unknown",
  "autoApprovalReview/strictReviewRequired": "unknown",
  "command/exec/outputDelta": "unknown",
  configWarning: "normalized",
  deprecationNotice: "normalized",
  error: "normalized",
  "externalAgentConfig/import/completed": "unknown",
  "externalAgentConfig/import/progress": "unknown",
  "fs/changed": "unknown",
  "fuzzyFileSearch/sessionCompleted": "unknown",
  "fuzzyFileSearch/sessionUpdated": "unknown",
  guardianWarning: "unknown",
  "hook/completed": "unknown",
  "hook/started": "unknown",
  "item/agentMessage/delta": "normalized",
  "item/autoApprovalReview/completed": "noise",
  "item/autoApprovalReview/started": "noise",
  "item/commandExecution/outputDelta": "normalized",
  "item/commandExecution/terminalInteraction": "unknown",
  "item/completed": "normalized",
  "item/fileChange/outputDelta": "normalized",
  "item/fileChange/patchUpdated": "unknown",
  "item/mcpToolCall/progress": "normalized",
  "item/plan/delta": "normalized",
  "item/reasoning/summaryPartAdded": "noise",
  "item/reasoning/summaryTextDelta": "normalized",
  "item/reasoning/textDelta": "normalized",
  "item/started": "normalized",
  "mcpServer/oauthLogin/completed": "unknown",
  "mcpServer/startupStatus/updated": "noise",
  "model/rerouted": "unknown",
  "model/safetyBuffering/updated": "unknown",
  "model/verification": "unknown",
  "process/exited": "unknown",
  "process/outputDelta": "unknown",
  "project/changed": "unknown",
  "rawResponse/completed": "noise",
  "rawResponseItem/completed": "noise",
  "remoteControl/status/changed": "noise",
  "serverRequest/resolved": "noise",
  "skills/changed": "noise",
  "thread/archived": "noise",
  "thread/closed": "unknown",
  "thread/compacted": "normalized",
  "thread/deleted": "unknown",
  "thread/environment/connected": "unknown",
  "thread/environment/disconnected": "unknown",
  "thread/goal/cleared": "normalized",
  "thread/goal/updated": "normalized",
  "thread/name/updated": "normalized",
  "thread/project/updated": "unknown",
  "thread/queue/changed": "unknown",
  "thread/realtime/closed": "unknown",
  "thread/realtime/error": "unknown",
  "thread/realtime/itemAdded": "unknown",
  "thread/realtime/outputAudio/delta": "unknown",
  "thread/realtime/sdp": "unknown",
  "thread/realtime/started": "unknown",
  "thread/realtime/transcript/delta": "unknown",
  "thread/realtime/transcript/done": "unknown",
  "thread/reverted": "unknown",
  "thread/settings/updated": "noise",
  "thread/started": "normalized",
  "thread/status/changed": "noise",
  "thread/tokenUsage/updated": "normalized",
  "thread/unarchived": "noise",
  "turn/completed": "normalized",
  "turn/diff/updated": "normalized",
  "turn/moderationMetadata": "noise",
  "turn/plan/updated": "normalized",
  "turn/started": "normalized",
  warning: "normalized",
  "windows/worldWritableWarning": "unknown",
  "windowsSandbox/setupCompleted": "unknown",
} as const satisfies Record<CodexNotificationMethod, ProviderRawEventCoverage>;

// Extra Codex 0.167+ notifications that are not in the generated schema yet.
const EXTRA_NOISE_METHODS = new Set<string>(["thread/readState/changed"]);

const HOOK_NOISE_STATUSES = new Set(["running", "completed"]);
const HOOK_NORMALIZED_STATUSES = new Set(["failed", "blocked", "stopped"]);

interface ClassifiedCodexEvent {
  readonly kind: string;
  readonly coverage: ProviderRawEventCoverage;
}

function classifyDynamicNotification(
  method: CodexNotificationMethod,
  params: JsonRpcMessage["params"],
): ProviderRawEventCoverage | null {
  if (method === "mcpServer/startupStatus/updated") {
    const status = isRecord(params)
      ? getStringProperty(params, "status")
      : undefined;
    return status === "failed" ? "normalized" : "noise";
  }

  if (method === "hook/started" || method === "hook/completed") {
    const run = isRecord(params) ? getRecordProperty(params, "run") : undefined;
    const status = run ? getStringProperty(run, "status") : undefined;
    if (status && HOOK_NOISE_STATUSES.has(status)) return "noise";
    if (status && HOOK_NORMALIZED_STATUSES.has(status)) return "normalized";
    return "unknown";
  }

  if (method === "item/started" || method === "item/completed") {
    const item = isRecord(params)
      ? getRecordProperty(params, "item")
      : undefined;
    if (item && getStringProperty(item, "type") === "userMessage") {
      return "noise";
    }
    return null;
  }

  if (method === "item/commandExecution/terminalInteraction") {
    const stdin = isRecord(params)
      ? getStringProperty(params, "stdin")
      : undefined;
    return stdin !== undefined && stdin.length === 0 ? "noise" : "unknown";
  }

  return null;
}

function hasOwnNotificationMethod(
  method: string,
): method is CodexNotificationMethod {
  return Object.hasOwn(STATIC_NOTIFICATION_COVERAGE, method);
}

function classifyRawMessage(message: JsonRpcMessage): ClassifiedCodexEvent {
  const { method, params } = message;
  if (EXTRA_NOISE_METHODS.has(method)) {
    return { kind: method, coverage: "noise" };
  }
  if (!hasOwnNotificationMethod(method)) {
    return { kind: method, coverage: "unknown" };
  }
  const dynamic = classifyDynamicNotification(method, params);
  return {
    kind: method,
    coverage: dynamic ?? STATIC_NOTIFICATION_COVERAGE[method],
  };
}

function describeClassifiedEvent(
  event: ClassifiedCodexEvent,
): ProviderRawEventDescription {
  return { kind: event.kind, coverage: event.coverage };
}

export const codexVisibilityMetadata: ProviderVisibilityMetadata<ClassifiedCodexEvent> =
  createProviderVisibilityMetadata({
    parseRawEvent: classifyRawMessage,
    describeParsedRawEvent: describeClassifiedEvent,
  });
