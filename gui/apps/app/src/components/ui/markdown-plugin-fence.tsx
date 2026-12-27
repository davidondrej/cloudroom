import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { ExperimentalCodeFenceRendererProps } from "@cloudroom/plugin-sdk";
import { PluginReplacementSlot } from "@/components/plugin/PluginReplacementSlot";
import {
  PluginThreadPanelNavigationProvider,
  usePluginThreadPanelOpenHandler,
  type PluginThreadPanelOpenHandler,
} from "@/components/plugin/plugin-thread-panel-navigation";
import {
  resolveCodeFenceRenderers,
  type CodeFenceRenderers,
} from "@/lib/plugins/resolvers";
import {
  getPluginSlotSnapshot,
  subscribePluginSlots,
  type PluginCodeFenceRendererSlot,
} from "@/lib/plugins/slots";

/** What a plugin's code blocks need from the reply they are in. */
export interface MarkdownPluginFences {
  message: ExperimentalCodeFenceRendererProps["message"];
  openThreadPanel?: PluginThreadPanelOpenHandler | null;
  renderers: CodeFenceRenderers;
  streaming: boolean;
}

/** Only a complete first line: "```ui" may still become "```uikit". */
const FENCE_LANGUAGE_RE = /(?:`{3,}|~{3,})[ \t]*([^\s`]+).*\n/gu;
/** The closing delimiter arrives in pieces. */
const PARTIAL_CLOSE_RE = /(?:^|\n)[ \t]*(?:`+|~+)$/u;

const renderersBySlots = new WeakMap<
  readonly PluginCodeFenceRendererSlot[],
  CodeFenceRenderers
>();
function getRenderers(): CodeFenceRenderers {
  const slots = getPluginSlotSnapshot().codeFenceRenderers;
  const renderers =
    renderersBySlots.get(slots) ?? resolveCodeFenceRenderers(slots);
  renderersBySlots.set(slots, renderers);
  return renderers;
}

/** Undefined for a reply without a code block that a plugin draws. */
export function usePluginFences(
  text: string,
  {
    message,
    openThreadPanel,
    streaming,
  }: Omit<MarkdownPluginFences, "renderers">,
): MarkdownPluginFences | undefined {
  const renderers = useSyncExternalStore(
    subscribePluginSlots,
    getRenderers,
    getRenderers,
  );
  const hasFence = useMemo(
    () =>
      renderers.size > 0 &&
      [...text.matchAll(FENCE_LANGUAGE_RE)].some(([, language = ""]) =>
        renderers.get(language.toLowerCase()),
      ),
    [renderers, text],
  );
  return useMemo(
    () =>
      hasFence ? { message, openThreadPanel, renderers, streaming } : undefined,
    [hasFence, message, openThreadPanel, renderers, streaming],
  );
}

export function PluginCodeFence({
  code,
  index,
  isOpen,
  language,
  message,
  openThreadPanel,
  original,
  renderers,
  streaming,
}: MarkdownPluginFences & {
  code: string;
  index: number;
  isOpen: boolean;
  language: string;
  original: ReactNode;
}) {
  const outerOpenThreadPanel = usePluginThreadPanelOpenHandler();
  const slot = renderers.get(language);
  if (!slot) return original;
  const status = !isOpen ? "closed" : streaming ? "streaming" : "unclosed";
  const body =
    status === "streaming" ? code.replace(PARTIAL_CLOSE_RE, "") : code;
  return (
    <PluginThreadPanelNavigationProvider
      openThreadPanel={openThreadPanel ?? outerOpenThreadPanel}
    >
      <PluginReplacementSlot
        instanceId={`${message.id}#${language}#${index}`}
        original={original}
        replacement={{ kind: "plugin", registration: slot }}
        retryKey={`${status}:${body}`}
        slotKind="codeFenceRenderer"
      >
        {({ component: Component }, Original) => (
          <Component
            code={body}
            index={index}
            language={language}
            message={message}
            Original={Original}
            status={status}
          />
        )}
      </PluginReplacementSlot>
    </PluginThreadPanelNavigationProvider>
  );
}
