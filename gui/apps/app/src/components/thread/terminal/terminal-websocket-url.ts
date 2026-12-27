import {
  buildTerminalWebSocketPath,
  type BuildTerminalWebSocketPathArgs,
} from "@cloudroom/client-core";
import { buildBrowserWebSocketUrl } from "@/lib/net/socket-url";

type BuildTerminalWebSocketUrlArgs = BuildTerminalWebSocketPathArgs;

export function buildTerminalWebSocketUrl(
  args: BuildTerminalWebSocketUrlArgs,
): string {
  return buildBrowserWebSocketUrl(buildTerminalWebSocketPath(args));
}
