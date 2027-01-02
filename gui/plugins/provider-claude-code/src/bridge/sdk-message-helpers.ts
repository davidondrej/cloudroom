import type {
  HookCallbackMatcher,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { experimental_compareVersions as compareVersions } from "@cloudroom/plugin-sdk/provider-bridge";
import {
  createClaudeDeltaTranslator,
  type ClaudeDeltaTranslator,
} from "../delta-translation.js";
import { requiresUsageCredits } from "../error-info.js";
import { buildCloudroomCancelMessage } from "./tool-policy.js";
import type { ThreadAttachment } from "./types.js";

/** Sent to Cloudroom as the `providerCode` when Claude can't find the session it resumed (#5307). The server reads the same string. */
export const CLAUDE_MISSING_SESSION_CODE = "session_not_found";

/**
 * Claude's own refusal to reopen exactly the session this process resumed: it ends before any turn with this one
 * error from Claude Code itself, never text the agent or user wrote.
 */
export function isMissingResumedSession(
  message: SDKMessage,
  resumedSessionId: string | undefined,
): boolean {
  return (
    resumedSessionId !== undefined &&
    message.type === "result" &&
    message.subtype === "error_during_execution" &&
    message.num_turns === 0 &&
    Array.isArray(message.errors) &&
    message.errors.length === 1 &&
    message.errors[0] === `No conversation found with session ID: ${resumedSessionId}`
  );
}

export function createSessionTranslator(
  attachment: ThreadAttachment,
): ClaudeDeltaTranslator {
  const translator = createClaudeDeltaTranslator({
    cwd: attachment.sessionConstructionConfig.sessionOptions.cwd,
    sandboxEnabled: attachment.sessionOptions.sandbox?.enabled === true,
  });
  translator.configureInjectedTools(
    (attachment.sessionConstructionConfig.dynamicTools ?? []).map((tool) => ({
      name: tool.name,
      ...(tool.presentation !== undefined
        ? { presentation: tool.presentation }
        : {}),
    })),
  );
  return translator;
}

export function buildClosingPreToolUseGuard(
  isClosing: () => boolean,
  getCloseReason: () => string | undefined,
): HookCallbackMatcher {
  return {
    hooks: [
      async () =>
        isClosing()
          ? {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: buildCloudroomCancelMessage(
                  getCloseReason() ?? "Claude session closed",
                ),
              },
            }
          : {},
    ],
  };
}

export function logBridgeMessage(message: string): void {
  process.stderr.write(`claude-code bridge: ${message}\n`);
}

/** Claude Code < 2.1.304 blocks input during context-usage requests (#3718). */
export function versionBlocksContextUsage(version: unknown): boolean {
  try {
    return (
      typeof version === "string" && compareVersions(version, "2.1.304") < 0
    );
  } catch {
    return false;
  }
}

export function collectResultUserUuids(message: SDKMessage): string[] {
  const raw = message as {
    user_message_uuid?: unknown;
    user_message_uuids?: unknown;
  };
  const ids: string[] = [];
  if (Array.isArray(raw.user_message_uuids)) {
    for (const entry of raw.user_message_uuids) {
      if (typeof entry === "string") ids.push(entry);
    }
  }
  if (typeof raw.user_message_uuid === "string")
    ids.push(raw.user_message_uuid);
  return ids;
}

export function assistantErrorText(message: SDKMessage): string {
  if (message.type !== "assistant") return "Claude reported an account error";
  const text = message.message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
  return text.length > 0
    ? text
    : `Claude reported ${message.error ?? "an account error"}`;
}

export function assistantRecoveryKind(
  message: SDKMessage,
): "authRequired" | "rateLimited" | null {
  if (message.type !== "assistant") return null;
  if (
    message.error === "authentication_failed" ||
    message.error === "oauth_org_not_allowed"
  ) {
    return "authRequired";
  }
  if (message.error === "rate_limit") {
    return requiresUsageCredits(assistantErrorText(message))
      ? null
      : "rateLimited";
  }
  return null;
}

export function authFailureRestartReason(message: SDKMessage): string | null {
  if (message.type !== "assistant") return null;
  if (message.error === "authentication_failed") {
    return "Claude session restarted after authentication failed";
  }
  if (message.error === "oauth_org_not_allowed") {
    return "Claude session restarted after OAuth organization authorization failed";
  }
  return null;
}
