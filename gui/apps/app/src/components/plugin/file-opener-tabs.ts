import type { PluginFileOpenerProps } from "@cloudroom/plugin-sdk";
import type { ThreadTabFileOpenerOwner } from "@cloudroom/server-contract";
import {
  createPluginPanelFixedPanelTab,
  type PluginPanelFixedPanelTab,
  type SecondaryFileFixedPanelTab,
} from "@/components/right-panel/store/tab-model";
import type { OpenSecondaryPanelTabRequest } from "@/components/right-panel/store/use-panel-tabs";
import type { FileOpenerPreferenceMap } from "@/lib/file-opener-preference";
import {
  resolveFileOpenerReplacement,
  type FileOpenerOverride,
} from "@/lib/plugin-slot-resolvers";
import type { PluginFileOpenerSlot } from "@/lib/plugin-slots";

const OPENER_ACTION_PREFIX = "file-opener:";
const ORIGINAL_TAB_ID_SUFFIX = ":file-opener-original";

type OpenerFileDescriptor = Pick<PluginFileOpenerProps, "path" | "source">;
type OpenerSourceKind = OpenerFileDescriptor["source"]["kind"];

const VALID_SOURCE_KINDS = new Set<OpenerSourceKind>([
  "workspace",
  "host",
  "thread-storage",
]);

export type FileOpenerOriginalTab = Extract<
  SecondaryFileFixedPanelTab,
  {
    kind:
      | "workspace-file-preview"
      | "host-file-preview"
      | "thread-storage-file-preview";
  }
>;

export function fileOpenerIdFromActionId(actionId: string): string | null {
  if (!actionId.startsWith(OPENER_ACTION_PREFIX)) return null;
  return actionId.slice(OPENER_ACTION_PREFIX.length);
}

function basenameOf(filePath: string): string {
  const slashIndex = filePath.lastIndexOf("/");
  return slashIndex === -1 ? filePath : filePath.slice(slashIndex + 1);
}

export function buildFileOpenerPanelTab(
  opener: Pick<PluginFileOpenerSlot, "id" | "pluginId">,
  file: OpenerFileDescriptor,
  owner: ThreadTabFileOpenerOwner,
): PluginPanelFixedPanelTab {
  const baseTab = createPluginPanelFixedPanelTab({
    actionId: `${OPENER_ACTION_PREFIX}${opener.id}`,
    paramsJson: JSON.stringify({ path: file.path, source: file.source }),
    pluginId: opener.pluginId,
    title: basenameOf(file.path),
  });
  return {
    ...baseTab,
    fileOpenerOwner: owner,
  };
}

function asNullableString(raw: unknown): string | null {
  return typeof raw === "string" ? raw : null;
}

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null;
}

export function parseFileOpenerParams(
  paramsJson: string | null,
): OpenerFileDescriptor | null {
  if (paramsJson === null) return null;

  let decoded: unknown;
  try {
    decoded = JSON.parse(paramsJson);
  } catch {
    return null;
  }

  if (!isPlainRecord(decoded)) return null;
  const pathValue = decoded.path;
  const sourceValue = decoded.source;
  if (typeof pathValue !== "string" || pathValue.length === 0) return null;
  if (!isPlainRecord(sourceValue)) return null;

  const kind = sourceValue.kind;
  if (
    typeof kind !== "string" ||
    !VALID_SOURCE_KINDS.has(kind as OpenerSourceKind)
  ) {
    return null;
  }

  const hostId =
    typeof sourceValue.experimental_hostId === "string"
      ? sourceValue.experimental_hostId
      : undefined;

  return {
    path: pathValue,
    source: {
      kind: kind as OpenerSourceKind,
      threadId: asNullableString(sourceValue.threadId),
      environmentId: asNullableString(sourceValue.environmentId),
      projectId: asNullableString(sourceValue.projectId),
      ...(hostId !== undefined ? { experimental_hostId: hostId } : {}),
    },
  };
}

export function createFileOpenerOriginalTab(
  tab: PluginPanelFixedPanelTab,
): FileOpenerOriginalTab | null {
  const owner = tab.fileOpenerOwner;
  const file = parseFileOpenerParams(tab.paramsJson);
  if (!owner || !file) return null;

  const originalId = `${tab.id}${ORIGINAL_TAB_ID_SUFFIX}`;

  if (
    owner.kind === "workspace-file-preview" &&
    file.source.kind === "workspace"
  ) {
    return {
      ...owner.tab,
      id: originalId,
      kind: "workspace-file-preview",
      path: file.path,
      environmentId: file.source.environmentId,
      projectId: file.source.projectId,
    };
  }

  if (owner.kind === "host-file-preview" && file.source.kind === "host") {
    return {
      ...owner.tab,
      id: originalId,
      kind: "host-file-preview",
      path: file.path,
      environmentId: file.source.environmentId,
      hostId: file.source.experimental_hostId ?? null,
      threadId: file.source.threadId,
    };
  }

  if (
    owner.kind === "thread-storage-file-preview" &&
    file.source.kind === "thread-storage"
  ) {
    return {
      ...owner.tab,
      id: originalId,
      kind: "thread-storage-file-preview",
      path: file.path,
      environmentId: file.source.environmentId,
      threadId: file.source.threadId,
      isPinned: false,
    };
  }

  return null;
}

interface ResolveOwnerArgs {
  projectId: string | null;
  request: OpenSecondaryPanelTabRequest;
  resolvedEnvironmentId: string | null | undefined;
  threadId: string | null | undefined;
}

function buildOwnerFromOpenRequest({
  projectId,
  request,
  resolvedEnvironmentId,
  threadId,
}: ResolveOwnerArgs): ThreadTabFileOpenerOwner | null {
  if (request.kind === "workspace-file-preview") {
    const hasEnvironmentContext =
      request.environmentId !== undefined ||
      resolvedEnvironmentId !== undefined;
    if (!hasEnvironmentContext) return null;
    if (request.tab.source.kind !== "working-tree") return null;
    if (request.tab.statusLabel === "deleted") return null;

    const environmentId =
      request.environmentId ?? resolvedEnvironmentId ?? null;
    return {
      kind: "workspace-file-preview",
      environmentId,
      projectId: environmentId === null ? projectId : null,
      tab: request.tab,
      threadId: threadId ?? null,
    };
  }

  if (request.kind === "host-file-preview") {
    if (request.hostId !== undefined) {
      return {
        kind: "host-file-preview",
        environmentId: null,
        hostId: request.hostId,
        tab: request.tab,
        threadId: null,
      };
    }
    if (!threadId || resolvedEnvironmentId === undefined) return null;
    return {
      kind: "host-file-preview",
      environmentId: resolvedEnvironmentId,
      hostId: null,
      tab: request.tab,
      threadId,
    };
  }

  if (request.kind === "thread-storage-file-preview") {
    const ownerThreadId = request.threadId ?? threadId;
    if (!ownerThreadId) return null;
    return {
      kind: "thread-storage-file-preview",
      environmentId: resolvedEnvironmentId ?? null,
      tab: request.tab,
      threadId: ownerThreadId,
    };
  }

  return null;
}

function buildFileFromOwner(
  owner: ThreadTabFileOpenerOwner,
  projectHostId: string | null | undefined,
): OpenerFileDescriptor {
  if (owner.kind === "workspace-file-preview") {
    const includeHost =
      owner.environmentId === null &&
      owner.projectId !== null &&
      Boolean(projectHostId);
    return {
      path: owner.tab.path,
      source: {
        kind: "workspace",
        environmentId: owner.environmentId,
        projectId: owner.projectId,
        threadId: owner.threadId,
        ...(includeHost && projectHostId
          ? { experimental_hostId: projectHostId }
          : {}),
      },
    };
  }

  if (owner.kind === "host-file-preview") {
    return {
      path: owner.tab.path,
      source: {
        kind: "host",
        environmentId: owner.environmentId,
        ...(owner.hostId !== null ? { experimental_hostId: owner.hostId } : {}),
        projectId: null,
        threadId: owner.threadId,
      },
    };
  }

  return {
    path: owner.tab.path,
    source: {
      kind: "thread-storage",
      environmentId: owner.environmentId,
      projectId: null,
      threadId: owner.threadId,
    },
  };
}

interface CreateFileOpenerTabArgs {
  fileOpeners: readonly PluginFileOpenerSlot[];
  preference: FileOpenerPreferenceMap;
  projectHostId?: string | null;
  projectId: string | null;
  request: OpenSecondaryPanelTabRequest;
  resolvedEnvironmentId: string | null | undefined;
  threadId: string | null | undefined;
  viewer?: FileOpenerOverride;
}

export function createFileOpenerTabForRequest({
  fileOpeners,
  preference,
  projectHostId,
  projectId,
  request,
  resolvedEnvironmentId,
  threadId,
  viewer,
}: CreateFileOpenerTabArgs): PluginPanelFixedPanelTab | null {
  const owner = buildOwnerFromOpenRequest({
    projectId,
    request,
    resolvedEnvironmentId,
    threadId,
  });
  if (!owner) return null;

  const descriptor = buildFileFromOwner(owner, projectHostId);
  // Built-in HTML previews require a thread surface, plus an environment for workspace files.
  const builtInRendersHtml =
    Boolean(threadId) &&
    (owner.kind !== "workspace-file-preview" || owner.environmentId !== null);

  const match = resolveFileOpenerReplacement({
    registrations: fileOpeners,
    preference,
    path: descriptor.path,
    builtInRendersHtml,
    ...(viewer !== undefined ? { override: viewer } : {}),
  });

  if (match.kind !== "plugin") return null;
  return buildFileOpenerPanelTab(match.registration, descriptor, owner);
}
