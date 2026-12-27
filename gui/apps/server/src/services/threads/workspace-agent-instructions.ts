import { joinHostPathSegments } from "../lib/host-path.js";
import fs from "node:fs";
import { Buffer } from "node:buffer";
import path from "node:path";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import type { LoggedWorkSessionDeps, ServerLogger } from "../../types.js";
import { callHostRetryableOnlineRpc } from "../hosts/online-rpc.js";
import { requireDaemonFileContentResult } from "../hosts/daemon-file-response.js";
import { isFsErrorWithCode } from "../lib/fs-errors.js";

export const DATA_DIR_AGENT_INSTRUCTIONS_RELATIVE_PATH = "AGENTS.md";

export const WORKSPACE_AGENT_INSTRUCTIONS_RELATIVE_PATH = ".cloudroom/AGENTS.md";
export const LEGACY_WORKSPACE_AGENT_INSTRUCTIONS_RELATIVE_PATH = ".bb/AGENTS.md";

function readAgentInstructionsFile(
  logger: ServerLogger,
  filePath: string,
): string | null {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error instanceof Error && isFsErrorWithCode(error, "ENOENT")) {
      return null;
    }
    logger.warn(
      {
        filePath,
        reason: error instanceof Error ? error.message : String(error),
      },
      "Skipping unreadable agent instructions file",
    );
    return null;
  }

  const trimmed = content.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function readDataDirAgentInstructions(
  logger: ServerLogger,
  dataDir: string,
): string | null {
  return readAgentInstructionsFile(
    logger,
    path.join(dataDir, DATA_DIR_AGENT_INSTRUCTIONS_RELATIVE_PATH),
  );
}

export async function readWorkspaceAgentInstructions(
  deps: LoggedWorkSessionDeps,
  args: { hostId: string; workspacePath: string },
): Promise<string | null> {
  for (const relativePath of [
    WORKSPACE_AGENT_INSTRUCTIONS_RELATIVE_PATH,
    LEGACY_WORKSPACE_AGENT_INSTRUCTIONS_RELATIVE_PATH,
  ]) {
    const filePath = joinHostPathSegments(args.workspacePath, relativePath);
    let result;
    try {
      result = await callHostRetryableOnlineRpc(deps, {
        hostId: args.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
        command: {
          type: "host.read_file",
          path: filePath,
          rootPath: args.workspacePath,
        },
      });
    } catch (error) {
      if (error instanceof ApiError && error.body.code === "ENOENT") {
        continue;
      }
      // The host refuses a symlinked workspace root: skip the file, not the message (#1764).
      // Anything else, like a dropped host, still fails so dispatch can retry.
      if (!(error instanceof ApiError && error.body.code === "invalid_path")) {
        throw error;
      }
      deps.logger.warn(
        {
          filePath,
          reason: error instanceof Error ? error.message : String(error),
        },
        "Skipping unreadable agent instructions file",
      );
      return null;
    }

    const contentResult = requireDaemonFileContentResult(result);
    const content =
      contentResult.contentEncoding === "utf8"
        ? contentResult.content
        : Buffer.from(contentResult.content, "base64").toString("utf8");
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}
