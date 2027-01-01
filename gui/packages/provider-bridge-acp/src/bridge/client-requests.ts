import { pendingInteractionResolutionSchema } from "@cloudroom/domain";
import { BRIDGE_INBOUND_REQUEST_METHODS } from "@cloudroom/provider-bridge-protocol";
import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { ACP_FS_WRITE_METHOD } from "../bridge-protocol.js";
import {
  buildAcpPermissionInteractionPayload,
  findAcpSessionOption,
  resolveAcpPermissionDecision,
} from "../interactions.js";
import {
  acpReadTextFileParamsSchema,
  acpRequestPermissionParamsSchema,
  acpWriteTextFileParamsSchema,
  type AcpPermissionOption,
} from "../wire.js";
import type { AcpAgentRequestResponder } from "./agent-connection.js";
import {
  emitForSession,
  type AcpThreadSession,
  type BridgeIoPort,
  type PendingAcpPermission,
} from "./bridge-types.js";
import type { SessionRegistry } from "./session-registry.js";
import { isPathInsideRoots } from "./workspace-path.js";

export interface ClientRequestDeps {
  readonly io: BridgeIoPort;
  readonly registry: SessionRegistry;
  getReadableSkillRootPaths(): readonly string[];
}

function findOptionIdByKinds(
  options: readonly AcpPermissionOption[],
  kinds: readonly AcpPermissionOption["kind"][],
): string | undefined {
  for (const kind of kinds) {
    const match = options.find((option) => option.kind === kind);
    if (match) return match.optionId;
  }
  return undefined;
}

function pickPermissionOptionId(
  options: readonly AcpPermissionOption[],
  decision: "allow_once" | "allow_for_session" | "deny",
): string | undefined {
  switch (decision) {
    case "allow_once":
      return findOptionIdByKinds(options, ["allow_once", "allow_always"]);
    case "allow_for_session":
      return findAcpSessionOption(options)?.optionId;
    case "deny":
      return findOptionIdByKinds(options, ["reject_once", "reject_always"]);
  }
}

function answerPermission(
  pending: PendingAcpPermission,
  decision: "allow_once" | "allow_for_session" | "deny" | null,
): void {
  if (decision === null) {
    pending.responder.result({ outcome: { outcome: "cancelled" } });
    return;
  }
  const optionId = pickPermissionOptionId(pending.options, decision);
  if (optionId === undefined) {
    pending.responder.result({ outcome: { outcome: "cancelled" } });
    return;
  }
  pending.responder.result({ outcome: { outcome: "selected", optionId } });
}

export function cancelPendingPermissions(session: AcpThreadSession): void {
  for (const pending of session.pendingPermissions) {
    pending.responder.result({ outcome: { outcome: "cancelled" } });
  }
  session.pendingPermissions.clear();
}

function sliceLines(
  content: string,
  line: number | null | undefined,
  limit: number | null | undefined,
): string {
  if (line == null && limit == null) return content;
  const lines = content.split("\n");
  const start = line == null ? 0 : Math.max(0, line - 1);
  const end = limit == null ? lines.length : start + limit;
  return lines.slice(start, end).join("\n");
}

function copyDefinedFields<
  T extends Record<string, unknown>,
  K extends keyof T,
>(source: T, keys: readonly K[]): Partial<Pick<T, K>> {
  const result: Partial<Pick<T, K>> = {};
  for (const key of keys) {
    if (source[key] !== undefined) {
      result[key] = source[key];
    }
  }
  return result;
}

const PERMISSION_NOTE_KEYS = [
  "title",
  "kind",
  "rawKind",
  "locations",
  "rawInput",
  "rawOutput",
] as const;

const PERMISSION_PAYLOAD_KEYS = [
  "title",
  "kind",
  "rawKind",
  "content",
  "rawInput",
  "locations",
] as const;

function handlePermissionRequest(
  deps: ClientRequestDeps,
  session: AcpThreadSession,
  params: unknown,
  responder: AcpAgentRequestResponder,
  // Grok's plan (`planRequest`). Like Claude's, it waits for the user even in Full access.
  plan?: string,
): void {
  const parsed = acpRequestPermissionParamsSchema.safeParse(params);
  if (!parsed.success) {
    responder.error(-32602, "Invalid session/request_permission params");
    return;
  }

  const expectedGeneration = session.generation;
  if (
    !deps.registry.isCurrentActive(session.threadId, expectedGeneration) ||
    session.cancelRequested ||
    // Nobody can approve a plan outside a turn.
    (plan !== undefined && deps.registry.getPromptKind(session) !== "turn")
  ) {
    responder.result({ outcome: { outcome: "cancelled" } });
    return;
  }

  if (deps.registry.getPromptKind(session) !== "turn") {
    if (session.policy.permissionMode === "full") {
      answerPermission(
        { responder, options: parsed.data.options },
        "allow_once",
      );
    } else {
      responder.error(
        -32000,
        "Permission denied: Cloudroom cannot request approval outside an active turn in accept-edits mode.",
      );
    }
    return;
  }

  const call = parsed.data.toolCall;
  const bound =
    call?.toolCallId !== undefined
      ? session.translator.notePermissionToolCall(session.threadId, {
          toolCallId: call.toolCallId,
          ...copyDefinedFields(call, PERMISSION_NOTE_KEYS),
        })
      : undefined;

  const pending: PendingAcpPermission = {
    responder,
    options: parsed.data.options,
  };

  if (session.policy.permissionMode === "full" && plan === undefined) {
    answerPermission(pending, "allow_once");
    return;
  }

  session.pendingPermissions.add(pending);

  const normalizedToolCall =
    call?.toolCallId !== undefined && bound !== undefined
      ? {
          toolCallId: bound.toolCallId,
          ...copyDefinedFields(call, PERMISSION_PAYLOAD_KEYS),
          startedToolCall: bound.event,
          injectedTool: session.translator.getInjectedToolBinding(
            session.threadId,
            bound.toolCallId,
          ),
        }
      : undefined;

  const payload = buildAcpPermissionInteractionPayload({
    toolCall: normalizedToolCall,
    plan,
    options: parsed.data.options,
    cwd: session.cwd,
    classifyToolCall: session.dialect.classifyToolCall,
    streamedArgsTitle:
      bound?.event?.toolCallId === call?.toolCallId &&
      call?.rawOutput === undefined
        ? session.dialect.streamedArgsTitle
        : undefined,
    commandTitleInCodeTicks: session.dialect.commandTitleInCodeTicks,
  });

  const settlePermission = (
    decision: "allow_once" | "allow_for_session" | "deny" | null,
  ): void => {
    if (!session.pendingPermissions.delete(pending)) return;
    if (!deps.registry.isCurrentActive(session.threadId, expectedGeneration)) {
      return;
    }
    session.wake.touch();
    answerPermission(pending, decision);
  };

  void deps.io
    .sendRuntimeRequest(BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest, {
      providerThreadId: session.providerThreadId,
      threadId: session.threadId,
      turnId: null,
      payload,
    })
    .then(
      (result) => {
        const resolution = pendingInteractionResolutionSchema.safeParse(result);
        const resolved = resolution.success
          ? resolveAcpPermissionDecision({
              payload,
              resolution: resolution.data,
            })
          : null;
        settlePermission(resolved?.decision ?? null);
      },
      () => settlePermission(null),
    );
}

async function handleFsReadTextFile(
  deps: ClientRequestDeps,
  session: AcpThreadSession,
  params: unknown,
  responder: AcpAgentRequestResponder,
): Promise<void> {
  const parsed = acpReadTextFileParamsSchema.safeParse(params);
  if (!parsed.success) {
    responder.error(-32602, "Invalid fs/read_text_file params");
    return;
  }
  const expectedGeneration = session.generation;
  // Skill roots remain readable across catalog updates so instructions can reference SKILL.md (#4264).
  if (
    session.policy.permissionMode === "accept-edits" &&
    !(await isPathInsideRoots(parsed.data.path, [
      ...session.policy.workspaceWriteRoots,
      ...deps.getReadableSkillRootPaths(),
    ]))
  ) {
    if (!deps.registry.isCurrentActive(session.threadId, expectedGeneration)) {
      responder.error(-32000, "ACP session stopped");
      return;
    }
    responder.error(
      -32000,
      `File reads outside the workspace are denied by Cloudroom's accept-edits permission mode: ${parsed.data.path}`,
    );
    return;
  }
  if (!deps.registry.isCurrentActive(session.threadId, expectedGeneration)) {
    responder.error(-32000, "ACP session stopped");
    return;
  }
  try {
    const content = await fs.readFile(parsed.data.path, "utf8");
    if (!deps.registry.isCurrentActive(session.threadId, expectedGeneration)) {
      responder.error(-32000, "ACP session stopped");
      return;
    }
    responder.result({
      content: sliceLines(content, parsed.data.line, parsed.data.limit),
    });
  } catch (error) {
    responder.error(
      -32603,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function handleFsWriteTextFile(
  deps: ClientRequestDeps,
  session: AcpThreadSession,
  params: unknown,
  responder: AcpAgentRequestResponder,
): Promise<void> {
  const parsed = acpWriteTextFileParamsSchema.safeParse(params);
  if (!parsed.success) {
    responder.error(-32602, "Invalid fs/write_text_file params");
    return;
  }
  const expectedGeneration = session.generation;
  if (
    session.policy.permissionMode === "accept-edits" &&
    !(await isPathInsideRoots(
      parsed.data.path,
      session.policy.workspaceWriteRoots,
    ))
  ) {
    if (!deps.registry.isCurrentActive(session.threadId, expectedGeneration)) {
      responder.error(-32000, "ACP session stopped");
      return;
    }
    responder.error(
      -32000,
      `File writes outside the workspace are denied by Cloudroom's accept-edits permission mode: ${parsed.data.path}`,
    );
    return;
  }

  try {
    let oldText: string | undefined;
    try {
      oldText = await fs.readFile(parsed.data.path, "utf8");
    } catch {
      oldText = undefined;
    }
    if (!deps.registry.isCurrentActive(session.threadId, expectedGeneration)) {
      responder.error(-32000, "ACP session stopped");
      return;
    }
    await fs.mkdir(dirname(parsed.data.path), { recursive: true });
    if (!deps.registry.isCurrentActive(session.threadId, expectedGeneration)) {
      responder.error(-32000, "ACP session stopped");
      return;
    }
    await fs.writeFile(parsed.data.path, parsed.data.content, "utf8");
    // Generation fence after the async write: a stopped or replaced session must emit no delta.
    if (!deps.registry.isCurrentActive(session.threadId, expectedGeneration)) {
      responder.error(-32000, "ACP session stopped");
      return;
    }
    emitForSession(deps.io, session, ACP_FS_WRITE_METHOD, {
      threadId: session.threadId,
      path: parsed.data.path,
      kind: oldText === undefined ? "add" : "update",
      ...(oldText === undefined ? {} : { oldText }),
      content: parsed.data.content,
    });
    // Return `{}` (never `null`) so strict Rust ACP SDKs do not parse it as an error (#2061).
    responder.result({});
  } catch (error) {
    responder.error(
      -32603,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function handleDialectClientRequest(
  deps: ClientRequestDeps,
  session: AcpThreadSession,
  method: string,
  params: unknown,
  responder: AcpAgentRequestResponder,
): void {
  const outcome = session.dialect.handleClientRequest?.(method, params);
  if (outcome === undefined) {
    responder.error(-32601, `Unsupported ACP client method "${method}"`);
    return;
  }
  if (
    outcome.delegation !== undefined &&
    deps.registry.isCurrentActive(session.threadId, session.generation)
  ) {
    deps.io.sendThreadDeltas(
      session.threadId,
      session.translator.noteDelegationReport(
        session.threadId,
        outcome.delegation,
      ),
    );
  }
  responder.result(outcome.result);
}

export function handleAgentClientRequest(
  deps: ClientRequestDeps,
  session: AcpThreadSession,
  method: string,
  params: unknown,
  responder: AcpAgentRequestResponder,
): void {
  switch (method) {
    case "session/request_permission":
      handlePermissionRequest(deps, session, params, responder);
      return;
    case "fs/read_text_file":
      void handleFsReadTextFile(deps, session, params, responder);
      return;
    case "fs/write_text_file":
      void handleFsWriteTextFile(deps, session, params, responder);
      return;
    default: {
      const request = session.dialect.planRequest?.(method, params);
      if (request === undefined) {
        handleDialectClientRequest(deps, session, method, params, responder);
        return;
      }
      const { toolCallId, plan } = request;
      handlePermissionRequest(
        deps,
        session,
        {
          sessionId: session.providerThreadId,
          toolCall: { toolCallId, kind: "switch_mode" },
          options: [
            { optionId: "approved", name: "Approve", kind: "allow_once" },
            { optionId: "cancelled", name: "Revise", kind: "reject_once" },
          ],
        },
        {
          error: responder.error,
          result: (answer) => {
            const { outcome } = answer as { outcome: { optionId?: string } };
            responder.result({ outcome: outcome.optionId ?? "cancelled" });
          },
        },
        plan,
      );
    }
  }
}
