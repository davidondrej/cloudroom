import type { ExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@cloudroom/shared-ui/context-menu";
import { useLocalOpenTargets } from "@/hooks/useLocalOpenTargets";
import { useResolvedLiveFileTarget } from "@/hooks/useResolvedLiveFileTarget";
import { useAppNavigationHost } from "@/lib/shell/navigation";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import {
  getExperimentalFileLocationStart,
  getFileBasename,
} from "@/lib/links/plugin-files";
import { usePluginSlots } from "@/lib/plugins/slots";

type FileMenuNode =
  | { kind: "separator"; id: string }
  | {
      kind: "item";
      id: string;
      label: string;
      disabled?: boolean;
      onChoose: () => void;
    }
  | {
      kind: "submenu";
      id: string;
      label: string;
      children: readonly { id: string; label: string; onChoose: () => void }[];
    };

function resolveFileExtension(filePath: string): string | null {
  const base = getFileBasename(filePath);
  const idx = base.lastIndexOf(".");
  return idx > 0 && idx < base.length - 1
    ? base.slice(idx + 1).toLowerCase()
    : null;
}

function copyText(value: string, noun: string): void {
  void copyToClipboardWithToast(value, {
    successMessage: `${noun} copied`,
    errorMessage: `Failed to copy ${noun.toLowerCase()}`,
  });
}

function renderMenuNode(node: FileMenuNode) {
  if (node.kind === "separator") {
    return <ContextMenuSeparator key={node.id} />;
  }
  if (node.kind === "item") {
    return (
      <ContextMenuItem
        key={node.id}
        disabled={node.disabled}
        onSelect={node.onChoose}
      >
        {node.label}
      </ContextMenuItem>
    );
  }
  return (
    <ContextMenuSub key={node.id}>
      <ContextMenuSubTrigger>{node.label}</ContextMenuSubTrigger>
      <ContextMenuSubContent className="min-w-52">
        {node.children.map((child) => (
          <ContextMenuItem key={child.id} onSelect={child.onChoose}>
            {child.label}
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

export function ExperimentalFileLinkMenu({
  intent,
}: {
  intent: ExperimentalFileOpenOptions;
}) {
  const { openFileExternally, openFilePreview } = useAppNavigationHost();
  const { fileOpeners } = usePluginSlots();
  const resolution = useResolvedLiveFileTarget(intent.target, {
    enabled: true,
  });
  const isAvailable = resolution.status === "available";
  const localTargets = useLocalOpenTargets(
    isAvailable
      ? { enabled: true, openContext: resolution.openContext }
      : { enabled: false },
  );

  const extension = resolveFileExtension(intent.target.path);
  const matchingOpeners =
    extension === null
      ? []
      : fileOpeners.filter((slot) => slot.extensions.includes(extension));
  const { columnNumber, lineNumber } = getExperimentalFileLocationStart(
    intent.location,
  );

  const nodes: FileMenuNode[] = [
    {
      kind: "item",
      id: "preview",
      label: "Open preview",
      onChoose: () => openFilePreview(intent),
    },
  ];

  if (matchingOpeners.length > 0) {
    nodes.push({
      kind: "submenu",
      id: "open-with",
      label: "Open with",
      children: [
        {
          id: "builtin",
          label: "Cloudroom preview",
          onChoose: () => openFilePreview({ ...intent, viewer: "builtin" }),
        },
        ...matchingOpeners.map((slot) => ({
          id: `${slot.pluginId}:${slot.id}`,
          label: slot.title,
          onChoose: () =>
            openFilePreview({
              ...intent,
              viewer: { pluginId: slot.pluginId, openerId: slot.id },
            }),
        })),
      ],
    });
  }

  nodes.push({
    kind: "item",
    id: "external",
    label: "Open externally",
    disabled:
      !isAvailable ||
      localTargets.isLoading ||
      !localTargets.canOpenPreferredFileTarget,
    onChoose: () => openFileExternally(intent),
  });

  if (isAvailable && localTargets.fileOpenTargets.length > 0) {
    nodes.push({
      kind: "submenu",
      id: "open-in",
      label: "Open in",
      children: localTargets.fileOpenTargets.map((target) => ({
        id: target.id,
        label: target.label,
        onChoose: () => {
          void localTargets.openPathInFileTarget({
            columnNumber,
            lineNumber,
            path: resolution.absolutePath,
            rememberTarget: false,
            targetId: target.id,
          });
        },
      })),
    });
  }

  nodes.push(
    { kind: "separator", id: "copy-sep" },
    {
      kind: "item",
      id: "copy-path",
      label: "Copy file path",
      onChoose: () =>
        copyText(
          isAvailable ? resolution.absolutePath : intent.target.path,
          "File path",
        ),
    },
    {
      kind: "item",
      id: "copy-name",
      label: "Copy file name",
      onChoose: () =>
        copyText(getFileBasename(intent.target.path), "File name"),
    },
  );

  return <>{nodes.map(renderMenuNode)}</>;
}
