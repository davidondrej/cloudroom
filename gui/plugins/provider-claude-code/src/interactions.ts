import {
  ProviderResponseEncodeError,
  approvalInteractionOutcomeSchema,
  isApprovalInteractionOutcome,
  userQuestionInteractionOutcomeSchema,
  type ApprovalInteractionOutcome,
  type ApprovalPendingInteractionPayload,
  type PendingInteractionApprovalDecision,
  type PendingInteractionApprovalSubject,
  type PendingInteractionGrantedPermissionProfile,
  type UserQuestionInteractionOutcome,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  CLAUDE_EXIT_PLAN_MODE_TOOL_NAME,
  CLAUDE_SANDBOX_NETWORK_TOOL_NAME,
  buildClaudePlanRejectionMessage,
  buildClaudeSessionPermissionUpdates,
  claudeExitPlanModeInputSchema,
  isClaudeConcreteFileChangeToolName,
  type ClaudeInteractiveResponse,
  type ClaudePermissionRequestApprovalParams,
} from "./interactive-contract.js";
import { claudeFileEditArgsSchema } from "./schemas.js";
import {
  getClaudeFileEditPath,
  parseClaudeBashCommand,
} from "./tool-classification.js";
import {
  buildClaudeUserQuestionPayload,
  encodeClaudeUserQuestionOutput,
} from "./user-question-codec.js";

export { buildClaudeUserQuestionPayload };

export const claudeInteractionOutcomeSchema = z.union([
  approvalInteractionOutcomeSchema,
  userQuestionInteractionOutcomeSchema,
]);
export type ClaudeInteractionOutcome =
  | ApprovalInteractionOutcome
  | UserQuestionInteractionOutcome;

function classifyApprovalSubject(
  params: ClaudePermissionRequestApprovalParams,
): PendingInteractionApprovalSubject {
  if (params.toolName === CLAUDE_EXIT_PLAN_MODE_TOOL_NAME) {
    const planParsed = claudeExitPlanModeInputSchema.safeParse(params.input);
    if (planParsed.success) {
      return {
        itemId: params.itemId,
        kind: "plan",
        plan: planParsed.data.plan,
        planFilePath: planParsed.data.planFilePath ?? null,
      };
    }
  }

  if (params.toolName === "Bash") {
    const cmd = parseClaudeBashCommand(params.input);
    if (cmd) {
      return {
        actions: [{ command: cmd.command, type: "unknown" }],
        command: cmd.command,
        cwd: cmd.cwd,
        itemId: params.itemId,
        kind: "command",
        sessionGrant: params.permissions,
      };
    }
  }

  if (isClaudeConcreteFileChangeToolName(params.toolName)) {
    const edit = claudeFileEditArgsSchema.safeParse(params.input);
    if (edit.success && getClaudeFileEditPath(edit.data)) {
      return {
        itemId: params.itemId,
        kind: "file_change",
        sessionGrant: params.permissions,
        writeScope: null,
      };
    }
  }

  return {
    itemId: params.itemId,
    kind: "permission_grant",
    permissions: params.permissions,
    toolName: params.toolName,
  };
}

function resolveAvailableDecisions(
  params: ClaudePermissionRequestApprovalParams,
): PendingInteractionApprovalDecision[] {
  if (params.toolName === CLAUDE_EXIT_PLAN_MODE_TOOL_NAME) {
    return ["allow_once", "deny"];
  }
  // Sandbox network approvals always persist for the session in Claude (#3082).
  if (params.toolName === CLAUDE_SANDBOX_NETWORK_TOOL_NAME) {
    return ["allow_for_session", "deny"];
  }
  const hasSessionGrant =
    buildClaudeSessionPermissionUpdates({
      permissions: params.permissions,
      toolName: params.toolName,
    }) !== undefined;
  return hasSessionGrant
    ? ["allow_once", "allow_for_session", "deny"]
    : ["allow_once", "deny"];
}

// Describe the exact scope granted by "Allow for session" (#3082).
function formatSessionGrantDescription(
  params: ClaudePermissionRequestApprovalParams,
): string {
  if (params.toolName === CLAUDE_SANDBOX_NETWORK_TOOL_NAME) {
    const host =
      typeof params.input.host === "string" ? params.input.host : "this host";
    return `Allow ${host} for this session`;
  }
  const clauses: string[] = [];
  const dirs = [
    ...new Set([
      ...(params.permissions.fileSystem?.read ?? []),
      ...(params.permissions.fileSystem?.write ?? []),
    ]),
  ];
  if (dirs.length > 0) {
    clauses.push(
      `Read and write anything in ${dirs.join(", ")} for this session`,
    );
  }
  if (params.permissions.network?.enabled === true) {
    clauses.push(`Allow all calls to ${params.toolName} for this session`);
  }
  return clauses.join("; ");
}

export function buildClaudeApprovalInteractionPayload(
  args: ClaudePermissionRequestApprovalParams,
): ApprovalPendingInteractionPayload {
  const availableDecisions = resolveAvailableDecisions(args);
  const label = availableDecisions.includes("allow_for_session")
    ? formatSessionGrantDescription(args)
    : "";
  return {
    availableDecisions,
    kind: "approval",
    reason: args.reason,
    subject: classifyApprovalSubject(args),
    ...(label ? { sessionGrantLabel: label } : {}),
  };
}

function verifySymmetricDirectoryGrant(
  granted: PendingInteractionGrantedPermissionProfile | null,
): PendingInteractionGrantedPermissionProfile {
  if (granted === null) {
    throw new ProviderResponseEncodeError(
      "Session approval resolution must include granted permissions",
    );
  }
  // Claude's addDirectories always opens both read and write (#3082).
  const readSet = new Set(granted.fileSystem?.read);
  const writeSet = new Set(granted.fileSystem?.write);
  const mismatch =
    readSet.size !== writeSet.size ||
    [...readSet].some((dir) => !writeSet.has(dir));
  if (mismatch) {
    throw new ProviderResponseEncodeError(
      "Claude session directory grants must allow both reads and writes",
    );
  }
  return granted;
}

function toolNameForApprovalSubject(
  subject: ApprovalPendingInteractionPayload["subject"],
): string | null {
  switch (subject.kind) {
    case "command":
      return "Bash";
    case "permission_grant":
      return subject.toolName;
    case "file_change":
    case "plan":
      return null;
    case "tool_use":
      throw new ProviderResponseEncodeError(
        "tool_use approval subjects are not produced by the Claude bridge",
      );
  }
}

export function buildClaudeInteractiveResponse(
  args: ClaudeInteractionOutcome,
): ClaudeInteractiveResponse {
  if (!isApprovalInteractionOutcome(args)) {
    return {
      behavior: "allow",
      kind: "user_question",
      updatedInput: encodeClaudeUserQuestionOutput(
        args.payload,
        args.resolution,
      ),
    };
  }

  const { decision } = args.resolution;
  if (decision === "deny") {
    return {
      behavior: "deny",
      decisionClassification: "user_reject",
      kind: "permission_request",
      message:
        args.payload.subject.kind === "plan"
          ? buildClaudePlanRejectionMessage()
          : "Permission request denied",
    };
  }

  if (decision === "allow_once") {
    return {
      behavior: "allow",
      decisionClassification: "user_temporary",
      kind: "permission_request",
    };
  }

  const verifiedPermissions = verifySymmetricDirectoryGrant(
    args.resolution.grantedPermissions,
  );
  const updatedPermissions = buildClaudeSessionPermissionUpdates({
    permissions: verifiedPermissions,
    toolName: toolNameForApprovalSubject(args.payload.subject),
  });
  return {
    behavior: "allow",
    decisionClassification: "user_permanent",
    kind: "permission_request",
    ...(updatedPermissions !== undefined ? { updatedPermissions } : {}),
  };
}
