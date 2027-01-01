import type { TerminalCreateTarget } from "@cloudroom/server-contract";
import type { MarkdownPreviewLinkHandler } from "@/components/ui/markdown-link";
import { ThreadTerminalView } from "./ThreadTerminalView";
import { useThreadTerminalController, type ThreadTerminalController, type ThreadTerminalTarget } from "./session-controller";

const STATUS_CLASS = "flex h-full items-center justify-center px-4 text-center text-sm";

export function ThreadTerminalContent({
  autoFocus = false,
  controller,
  onAutoFocusHandled,
  onOpenLink,
  onSelectionAddToChat,
}: {
  autoFocus?: boolean;
  controller: ThreadTerminalController;
  onAutoFocusHandled?: () => void;
  onOpenLink?: MarkdownPreviewLinkHandler;
  onSelectionAddToChat?: (text: string) => void;
}) {
  if (!controller.shouldMountTerminalView) return null;
  if (controller.hasTerminalQueryError) return <div className={`${STATUS_CLASS} text-destructive-text`}>Failed to load terminals.</div>;
  if (!controller.activeSession) return <div className={`${STATUS_CLASS} text-muted-foreground`}>No terminals</div>;
  const { status } = controller.activeSession;
  if (status === "starting" || status === "exited") {
    return <div className={`${STATUS_CLASS} font-medium text-foreground`}>{`Terminal ${status}`}</div>;
  }
  return (
    <ThreadTerminalView
      autoFocus={autoFocus}
      isPanelOpen={controller.isPanelOpen}
      onAutoFocusHandled={onAutoFocusHandled}
      onOpenLink={onOpenLink}
      onSelectionAddToChat={onSelectionAddToChat}
      onSessionChange={controller.handleActiveTerminalSessionChange}
      onTitleChange={controller.handleActiveTerminalTitleChange}
      session={controller.activeSession}
    />
  );
}

export function ThreadTerminalPanel({
  autoFocus = false,
  isPanelOpen,
  isPanelPersistedOpen,
  fixedPanelTarget,
  fixedTerminalId,
  onAutoFocusHandled,
  onOpenLink,
  onSelectionAddToChat,
  panelStateId,
  syncThreadId,
  terminalId,
  target,
}: {
  autoFocus?: boolean;
  isPanelOpen: boolean;
  isPanelPersistedOpen: boolean;
  fixedPanelTarget?: TerminalCreateTarget;
  fixedTerminalId?: string;
  onAutoFocusHandled?: () => void;
  onOpenLink?: MarkdownPreviewLinkHandler;
  onSelectionAddToChat?: (text: string) => void;
  panelStateId?: string;
  syncThreadId: string | null;
  terminalId?: string;
  target: ThreadTerminalTarget;
}) {
  const controller = useThreadTerminalController({
    isPanelOpen,
    isPanelPersistedOpen,
    fixedPanelTarget,
    fixedTerminalId,
    panelStateId,
    preferredTerminalId: terminalId,
    syncThreadId,
    target,
  });

  return (
    <section aria-label="Terminal" data-app-terminal="" className="flex h-full min-h-0 min-w-0 flex-col bg-sidebar">
      <div className="min-h-0 flex-1 overflow-hidden bg-sidebar">
        <ThreadTerminalContent
          autoFocus={autoFocus}
          controller={controller}
          onAutoFocusHandled={onAutoFocusHandled}
          onOpenLink={onOpenLink}
          onSelectionAddToChat={onSelectionAddToChat}
        />
      </div>
    </section>
  );
}
