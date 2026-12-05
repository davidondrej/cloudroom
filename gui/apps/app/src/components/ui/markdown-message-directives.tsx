import { createContext, useContext, type ReactNode } from "react";
import type { Nodes, Parent, RootContent, Text } from "mdast";
import type {
  PluginMessageDirectiveProps,
  RoomNavigate,
} from "@cloudroom/plugin-sdk";
import { PluginSlotMount } from "@/components/plugin/PluginSlotMount.js";
import { PluginThreadPanelNavigationProvider } from "@/components/plugin/plugin-thread-panel-navigation.js";
import {
  resolveMessageDirectiveRegistry,
  type ResolvedMessageDirective,
} from "@/lib/plugin-slot-resolvers.js";
import type { PluginMessageDirectiveSlot } from "@/lib/plugin-slots.js";

export const MESSAGE_DIRECTIVE_MOUNT_LIMIT = 32;

const NON_NEGATIVE_INT_RE = /^\d+$/u;

export type MessageDirectiveRegistry = ReadonlyMap<
  string,
  ResolvedMessageDirective
>;

export interface MountedMessageDirective {
  attributes: Readonly<Record<string, string>>;
  index: number;
  slot: PluginMessageDirectiveSlot;
  source: string;
}

export type MarkdownMessageDirectiveOpenThreadPanel = (
  options: Parameters<RoomNavigate["openThreadPanel"]>[0] & {
    pluginId: string;
  },
) => boolean;

export interface MarkdownMessageDirectives {
  registry: MessageDirectiveRegistry;
  message: PluginMessageDirectiveProps["message"];
  openWorkspaceFile: PluginMessageDirectiveProps["openWorkspaceFile"];
  openThreadPanel: MarkdownMessageDirectiveOpenThreadPanel | null;
}

export type BuildMessageDirectiveComponentArgs = Omit<
  MarkdownMessageDirectives,
  "registry"
>;

export interface MessageDirectiveElementProps {
  "data-directive-index"?: string;
}

export type MessageDirectiveViewProps = MessageDirectiveElementProps &
  BuildMessageDirectiveComponentArgs;

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "room-message-directive": MessageDirectiveElementProps;
    }
  }
}

interface RawDirectiveNode {
  type: "textDirective" | "leafDirective";
  name?: unknown;
  attributes?: Record<string, string | null | undefined> | null;
  position?: {
    start?: { offset?: number | undefined };
    end?: { offset?: number | undefined };
  };
}

export const EMPTY_MOUNTED_MESSAGE_DIRECTIVES: readonly MountedMessageDirective[] =
  [];

export const MessageDirectiveMountsContext = createContext<
  readonly MountedMessageDirective[]
>(EMPTY_MOUNTED_MESSAGE_DIRECTIVES);

const MessageDirectiveRegistryContext =
  createContext<MessageDirectiveRegistry | null>(null);

export function buildMessageDirectiveRegistry(
  slots: readonly PluginMessageDirectiveSlot[],
  options?: { warn?: (message: string) => void },
): MessageDirectiveRegistry {
  const warn = options?.warn ?? ((message: string) => console.warn(message));
  const registry = resolveMessageDirectiveRegistry(slots);
  for (const [id, entry] of registry) {
    if (entry.status === "collision") {
      warn(
        `[plugin] message directive "${id}" claimed by multiple plugins (${entry.pluginIds.join(", ")}); rendering as literal text`,
      );
    }
  }
  return registry;
}

export function normalizeDirectiveAttributes(
  attributes: Record<string, string | null | undefined> | null | undefined,
): Record<string, string> {
  if (!attributes) return {};
  return Object.fromEntries(
    Object.entries(attributes).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

export function reconstructDirectiveSource(
  name: string,
  attributes: Readonly<Record<string, string>>,
  marker = "::",
): string {
  const body = Object.entries(attributes)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(" ");
  return body ? `${marker}${name}{${body}}` : `${marker}${name}`;
}

function readDirectiveSource(
  node: RawDirectiveNode,
  markdownSource: string,
  name: string,
  attributes: Readonly<Record<string, string>>,
): string {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (
    typeof start === "number" &&
    typeof end === "number" &&
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    end >= start &&
    end <= markdownSource.length
  ) {
    return markdownSource.slice(start, end);
  }
  return reconstructDirectiveSource(
    name,
    attributes,
    node.type === "textDirective" ? ":" : "::",
  );
}

function isPlainTextNode(node: unknown): node is Text {
  return (
    typeof node === "object" &&
    node !== null &&
    (node as Text).type === "text" &&
    (node as Text).data?.hName === undefined
  );
}

function asDirectiveNode(node: unknown): RawDirectiveNode | null {
  if (typeof node !== "object" || node === null) return null;
  const type = (node as { type?: unknown }).type;
  return type === "textDirective" || type === "leafDirective"
    ? (node as RawDirectiveNode)
    : null;
}

function appendPlainText(out: Parent["children"], text: string): void {
  const last = out[out.length - 1];
  if (isPlainTextNode(last)) {
    out[out.length - 1] = { type: "text", value: last.value + text };
  } else {
    out.push({ type: "text", value: text });
  }
}

export function remarkMessageDirectives({
  indexBase,
  limit,
  mounts,
  registry,
}: {
  indexBase: number;
  limit: number;
  mounts: MountedMessageDirective[];
  registry: MessageDirectiveRegistry;
}) {
  return (tree: Nodes, file?: { value: unknown }): void => {
    const markdownSource =
      typeof file?.value === "string" ? file.value : String(file?.value ?? "");
    mounts.length = 0;

    const walk = (parent: Parent): void => {
      const children = parent.children;
      let out: Parent["children"] | null = null;
      let mergeNextText = false;

      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        const directive = asDirectiveNode(child);

        if (directive !== null) {
          out ??= children.slice(0, i);
          const name = typeof directive.name === "string" ? directive.name : "";
          const attributes = normalizeDirectiveAttributes(directive.attributes);
          const source = readDirectiveSource(
            directive,
            markdownSource,
            name,
            attributes,
          );

          if (directive.type === "textDirective") {
            appendPlainText(out, source);
            mergeNextText = true;
            continue;
          }

          mergeNextText = false;
          const entry = name ? registry.get(name) : undefined;
          let replacement: RootContent;
          if (entry?.status === "ok" && mounts.length < limit) {
            const index = indexBase + mounts.length;
            mounts.push({ attributes, index, slot: entry.slot, source });
            replacement = {
              type: "paragraph",
              children: [],
              data: {
                hName: "room-message-directive",
                hProperties: { dataDirectiveIndex: index },
              },
            };
          } else {
            replacement = {
              type: "paragraph",
              children: [{ type: "text", value: source }],
            };
          }
          out.push(replacement as Parent["children"][number]);
          continue;
        }

        if (mergeNextText && isPlainTextNode(child)) {
          mergeNextText = false;
          appendPlainText(out!, child.value);
          continue;
        }

        mergeNextText = false;
        if ("children" in child && Array.isArray(child.children)) {
          walk(child as Parent);
        }
        if (out !== null) out.push(child);
      }

      if (out !== null) parent.children = out;
    };

    if ("children" in tree && Array.isArray(tree.children)) {
      walk(tree as Parent);
    }
  };
}

function parseDirectiveIndex(raw: unknown): number | null {
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && NON_NEGATIVE_INT_RE.test(raw)
        ? Number(raw)
        : -1;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function MessageDirectiveView({
  message,
  openWorkspaceFile,
  openThreadPanel,
  ...props
}: MessageDirectiveViewProps) {
  const mounts = useContext(MessageDirectiveMountsContext);
  const index = parseDirectiveIndex(props["data-directive-index"]);
  const mount = index === null ? undefined : mounts[index];
  if (mount === undefined) return null;

  const { slot, attributes, source } = mount;
  const Component = slot.component;
  const content = (
    <Component
      attributes={attributes}
      source={source}
      message={message}
      openWorkspaceFile={openWorkspaceFile}
    />
  );
  return (
    <PluginSlotMount
      key={`${slot.pluginId}/${slot.id}/${slot.generation}`}
      pluginId={slot.pluginId}
      slotKind="messageDirective"
      slotId={slot.id}
      crashFallback={source}
    >
      {openThreadPanel == null ? (
        content
      ) : (
        <PluginThreadPanelNavigationProvider openThreadPanel={openThreadPanel}>
          {content}
        </PluginThreadPanelNavigationProvider>
      )}
    </PluginSlotMount>
  );
}

export function MessageDirectiveRegistryProvider({
  registry,
  children,
}: {
  registry: MessageDirectiveRegistry;
  children: ReactNode;
}) {
  return (
    <MessageDirectiveRegistryContext.Provider value={registry}>
      {children}
    </MessageDirectiveRegistryContext.Provider>
  );
}

export function useMessageDirectiveRegistry(): MessageDirectiveRegistry | null {
  return useContext(MessageDirectiveRegistryContext);
}
