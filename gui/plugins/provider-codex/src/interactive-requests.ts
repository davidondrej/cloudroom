import {
  ProviderRequestDecodeError,
  ProviderResponseEncodeError,
  type ApprovalInteractionOutcome,
  type DecodedInteractiveRequest,
  type PendingInteractionApprovalDecision,
  type PendingInteractionGrantablePermissionProfile,
  type PendingInteractionGrantedPermissionProfile,
  type ProviderInboundRequest,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { CodexMacOsPermissionItem } from "./extension-kinds.js";
import type { CommandExecutionRequestApprovalResponse } from "./generated/codex-app-server/schema/v2/CommandExecutionRequestApprovalResponse.js";
import type { FileChangeRequestApprovalResponse } from "./generated/codex-app-server/schema/v2/FileChangeRequestApprovalResponse.js";
import type { PermissionsRequestApprovalResponse } from "./generated/codex-app-server/schema/v2/PermissionsRequestApprovalResponse.js";
import { normalizePendingInteractionRequestedPermissionProfile } from "./pending-interaction-normalization.js";
import {
  codexCommandExecutionRequestApprovalParamsSchema,
  codexFileChangeRequestApprovalParamsSchema,
  codexPermissionsRequestApprovalParamsSchema,
  type CodexAdditionalPermissions,
  type CodexCommandApprovalDecision,
  type CodexRequestedPermissionProfile,
  type CodexSimpleCommandApprovalDecision,
} from "./schemas.js";

type CodexApprovalResponse =
  | CommandExecutionRequestApprovalResponse
  | FileChangeRequestApprovalResponse
  | PermissionsRequestApprovalResponse;

export interface CodexMacOsPermissionRequest {
  providerThreadId: string;
  turnId: string;
  item: CodexMacOsPermissionItem;
}

const DEFAULT_DECISIONS: readonly PendingInteractionApprovalDecision[] = [
  "allow_once",
  "allow_for_session",
  "deny",
];

const INBOUND_DECISION_MAP: Record<
  CodexSimpleCommandApprovalDecision,
  PendingInteractionApprovalDecision
> = {
  accept: "allow_once",
  acceptForSession: "allow_for_session",
  decline: "deny",
  cancel: "deny",
};

const OUTBOUND_DECISION_MAP: Record<
  PendingInteractionApprovalDecision,
  Exclude<CodexSimpleCommandApprovalDecision, "cancel">
> = {
  allow_once: "accept",
  allow_for_session: "acceptForSession",
  deny: "decline",
};

function toGrantableProfile(
  raw: CodexAdditionalPermissions | CodexRequestedPermissionProfile,
): PendingInteractionGrantablePermissionProfile {
  const macosInput = "macos" in raw && raw.macos ? { ...raw.macos } : null;
  const normalized = normalizePendingInteractionRequestedPermissionProfile({
    network: raw.network ? { enabled: raw.network.enabled } : null,
    fileSystem: raw.fileSystem
      ? {
          read: raw.fileSystem.read ?? [],
          write: raw.fileSystem.write ?? [],
        }
      : null,
    macos: macosInput,
  });
  return {
    network: normalized.network,
    fileSystem: normalized.fileSystem,
  };
}

function profileHasGrantableScope(
  profile: PendingInteractionGrantablePermissionProfile | null,
): boolean {
  if (!profile) return false;
  if (profile.network?.enabled === true) return true;
  if (!profile.fileSystem) return false;
  return (
    profile.fileSystem.read.length > 0 || profile.fileSystem.write.length > 0
  );
}

function stripSessionAllowWhenUngrantable(
  decisions: readonly PendingInteractionApprovalDecision[],
  grant: PendingInteractionGrantablePermissionProfile | null,
): PendingInteractionApprovalDecision[] {
  if (profileHasGrantableScope(grant)) return [...decisions];
  const remaining = decisions.filter((item) => item !== "allow_for_session");
  if (remaining.length === 0) {
    throw new ProviderRequestDecodeError(
      "Approval request did not include decisions compatible with the requested permissions",
    );
  }
  return remaining;
}

function decodeCommandDecisions(
  raw: readonly CodexCommandApprovalDecision[] | null | undefined,
): PendingInteractionApprovalDecision[] {
  if (!raw) return [...DEFAULT_DECISIONS];
  if (raw.length === 0) {
    throw new ProviderRequestDecodeError(
      "Command approval requests must include at least one available decision",
    );
  }

  const deduped = new Set<PendingInteractionApprovalDecision>();
  for (const decision of raw) {
    if (typeof decision === "string") {
      deduped.add(INBOUND_DECISION_MAP[decision]);
    }
  }

  if (deduped.size === 0) {
    throw new ProviderRequestDecodeError(
      "Command approval request did not include provider-neutral decisions",
    );
  }
  return Array.from(deduped);
}

function decodeCommandApproval(
  requestId: string | number,
  params: unknown,
): DecodedInteractiveRequest | null {
  const parsed =
    codexCommandExecutionRequestApprovalParamsSchema.safeParse(params);
  if (!parsed.success) return null;

  const decisions = decodeCommandDecisions(parsed.data.availableDecisions);
  if (!parsed.data.command) {
    throw new ProviderRequestDecodeError(
      "Command approval request did not include a command subject",
    );
  }

  const sessionGrant = parsed.data.additionalPermissions
    ? toGrantableProfile(parsed.data.additionalPermissions)
    : null;

  return {
    requestId,
    method: "item/commandExecution/requestApproval",
    providerThreadId: parsed.data.threadId,
    turnId: parsed.data.turnId,
    payload: {
      kind: "approval",
      subject: {
        kind: "command",
        itemId: parsed.data.itemId,
        command: parsed.data.command,
        cwd: parsed.data.cwd ?? null,
        actions: parsed.data.commandActions ?? [],
        sessionGrant: profileHasGrantableScope(sessionGrant)
          ? sessionGrant
          : null,
      },
      reason: parsed.data.reason ?? null,
      availableDecisions: stripSessionAllowWhenUngrantable(
        decisions,
        sessionGrant,
      ),
    },
  };
}

function decodeFileChangeApproval(
  requestId: string | number,
  params: unknown,
): DecodedInteractiveRequest | null {
  const parsed = codexFileChangeRequestApprovalParamsSchema.safeParse(params);
  if (!parsed.success) return null;

  const grantRoot = parsed.data.grantRoot ?? null;
  const sessionGrant: PendingInteractionGrantablePermissionProfile | null =
    grantRoot
      ? { network: null, fileSystem: { read: [], write: [grantRoot] } }
      : null;

  return {
    requestId,
    method: "item/fileChange/requestApproval",
    providerThreadId: parsed.data.threadId,
    turnId: parsed.data.turnId,
    payload: {
      kind: "approval",
      subject: {
        kind: "file_change",
        itemId: parsed.data.itemId,
        writeScope: grantRoot,
        sessionGrant,
      },
      reason: parsed.data.reason ?? null,
      availableDecisions: stripSessionAllowWhenUngrantable(
        DEFAULT_DECISIONS,
        sessionGrant,
      ),
    },
  };
}

function decodePermissionGrantApproval(
  requestId: string | number,
  params: unknown,
): DecodedInteractiveRequest | null {
  const parsed = codexPermissionsRequestApprovalParamsSchema.safeParse(params);
  if (!parsed.success) return null;

  return {
    requestId,
    method: "item/permissions/requestApproval",
    providerThreadId: parsed.data.threadId,
    turnId: parsed.data.turnId,
    payload: {
      kind: "approval",
      subject: {
        kind: "permission_grant",
        itemId: parsed.data.itemId,
        toolName: null,
        permissions: toGrantableProfile(parsed.data.permissions),
      },
      reason: parsed.data.reason,
      availableDecisions: [...DEFAULT_DECISIONS],
    },
  };
}

export function decodeCodexInteractiveRequest(
  request: ProviderInboundRequest,
): DecodedInteractiveRequest | null {
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    return null;
  }
  switch (request.method) {
    case "item/commandExecution/requestApproval":
      return decodeCommandApproval(request.id, request.params);
    case "item/fileChange/requestApproval":
      return decodeFileChangeApproval(request.id, request.params);
    case "item/permissions/requestApproval":
      return decodePermissionGrantApproval(request.id, request.params);
    default:
      return null;
  }
}

export function extractCodexMacOsPermissionRequest(
  request: ProviderInboundRequest,
): CodexMacOsPermissionRequest | null {
  if (request.method !== "item/commandExecution/requestApproval") {
    return null;
  }
  const parsed = codexCommandExecutionRequestApprovalParamsSchema.safeParse(
    request.params,
  );
  if (!parsed.success) return null;

  const macos = parsed.data.additionalPermissions?.macos;
  if (macos == null) return null;

  return {
    providerThreadId: parsed.data.threadId,
    turnId: parsed.data.turnId,
    item: {
      approvalItemId: parsed.data.itemId,
      reason: parsed.data.reason ?? null,
      permissions: macos,
    },
  };
}

function encodeGrantedPermissions(
  granted: PendingInteractionGrantedPermissionProfile,
): PermissionsRequestApprovalResponse["permissions"] {
  const result: PermissionsRequestApprovalResponse["permissions"] = {};
  if (granted.network) {
    result.network = { enabled: granted.network.enabled };
  }
  if (granted.fileSystem) {
    result.fileSystem = {
      read: granted.fileSystem.read.length > 0 ? granted.fileSystem.read : null,
      write:
        granted.fileSystem.write.length > 0 ? granted.fileSystem.write : null,
    };
  }
  return result;
}

export function buildCodexInteractiveResponse(
  outcome: ApprovalInteractionOutcome,
): CodexApprovalResponse {
  const { subject } = outcome.payload;
  const { resolution } = outcome;

  switch (subject.kind) {
    case "command":
    case "file_change":
      return { decision: OUTBOUND_DECISION_MAP[resolution.decision] };

    case "permission_grant": {
      if (resolution.decision === "deny") {
        return { permissions: {}, scope: "turn" };
      }
      if (resolution.grantedPermissions === null) {
        throw new ProviderResponseEncodeError(
          "Permission grant approval must include granted permissions",
        );
      }
      return {
        permissions: encodeGrantedPermissions(resolution.grantedPermissions),
        scope: resolution.decision === "allow_for_session" ? "session" : "turn",
      };
    }

    case "plan":
      throw new ProviderResponseEncodeError(
        "Codex plan-review interactive requests are unsupported",
      );

    case "tool_use":
      throw new ProviderResponseEncodeError(
        "tool_use approval subjects are not produced by the Codex bridge",
      );

    default: {
      const unreachable: never = subject;
      throw new ProviderResponseEncodeError(
        `Unexpected value: ${String(unreachable)}`,
      );
    }
  }
}
