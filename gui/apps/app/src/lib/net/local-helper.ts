import {
  createHostDaemonLocalClient,
  DEFAULT_HOST_DAEMON_LOCAL_BIND_HOST,
  type OpenInTargetRequest,
  type StatusResponse,
  type WorkspaceOpenTarget,
  workspaceOpenTargetsResponseSchema,
} from "@cloudroom/host-daemon-contract";
import { isLoopbackHostname } from "@/lib/links/addresses";

export type HostDaemonStatusSnapshot = StatusResponse;

export type LocalHostDaemonAccessState =
  | "available"
  | "unavailable"
  | "denied"
  | "permission-required"
  | "unsupported";

/** The browser's permission for local network pages, newest name first. */
const PERMISSION_NAMES = ["loopback-network", "local-network-access"] as const;

const ACCESS_BY_PERMISSION = {
  granted: "available",
  prompt: "permission-required",
  denied: "denied",
} as const satisfies Record<PermissionState, LocalHostDaemonAccessState>;

interface LocalNetworkPermissionQuery {
  query: (descriptor: {
    name: (typeof PERMISSION_NAMES)[number];
  }) => Promise<{ state: PermissionState }>;
}

const helper = (port: number) =>
  createHostDaemonLocalClient(
    `http://${DEFAULT_HOST_DAEMON_LOCAL_BIND_HOST}:${port}`,
  );

export async function fetchHostStatus(
  port: number,
): Promise<HostDaemonStatusSnapshot | null> {
  try {
    const response = await helper(port).status.$get();
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

export async function fetchWorkspaceOpenTargets(
  port: number,
  { path }: { path?: string } = {},
): Promise<WorkspaceOpenTarget[]> {
  const response = await helper(port)["workspace-open-targets"].$get({
    query: { path },
  });
  const status: number = response.status;
  // An older helper has no such route.
  if (status === 404) return [];
  if (!response.ok)
    throw new Error(`Workspace open target discovery failed: HTTP ${status}`);
  return workspaceOpenTargetsResponseSchema.parse(await response.json())
    .targets;
}

function helperMessage(text: string): string {
  try {
    const { message } = JSON.parse(text);
    if (typeof message === "string") return message;
  } catch {
    // Not JSON: the text is the message.
  }
  return text;
}

export async function openInTarget(
  port: number,
  request: OpenInTargetRequest,
): Promise<void> {
  const response = await helper(port)["open-in-target"].$post({
    json: request,
  });
  if (response.ok) return;
  throw new Error(
    helperMessage((await response.text().catch(() => "")).trim()) ||
      `Failed to open target: HTTP ${response.status}`,
  );
}

export function getBrowserLocalNetworkPermissionQuery(): LocalNetworkPermissionQuery | null {
  // `object`, because TypeScript's permission names don't include these two yet.
  const permissions: object | null =
    typeof navigator === "undefined" ? null : (navigator.permissions ?? null);
  return permissions as LocalNetworkPermissionQuery | null;
}

/** May the page ask the local helper? Never causes a browser prompt itself. */
export async function resolveLocalHostDaemonAccess(args: {
  configuredPorts: readonly number[];
  hostname: string | null;
  isDesktop: boolean;
  permissions: LocalNetworkPermissionQuery | null;
  sessionAccessGranted: boolean;
}): Promise<LocalHostDaemonAccessState> {
  if (args.configuredPorts.length === 0) return "unavailable";
  if (
    args.isDesktop ||
    args.sessionAccessGranted ||
    (args.hostname !== null && isLoopbackHostname(args.hostname))
  )
    return "available";
  for (const name of args.permissions ? PERMISSION_NAMES : []) {
    try {
      const status = await args.permissions?.query({ name });
      if (status) return ACCESS_BY_PERMISSION[status.state];
    } catch {
      // This browser doesn't know the name: try the older one.
    }
  }
  return "unsupported";
}

const NO_PORTS: readonly number[] = [];

/** Probing in any other state would open a browser prompt nobody asked for. */
export function resolveLocalHostDaemonProbePorts(
  configuredPorts: readonly number[],
  accessState: LocalHostDaemonAccessState,
): readonly number[] {
  return accessState !== "available" ? NO_PORTS : configuredPorts;
}
