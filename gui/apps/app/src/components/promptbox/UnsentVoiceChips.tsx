import type { ReactNode } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@cloudroom/shared-ui/context-menu";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { ActionMenuItem } from "@/components/ui/action-menu-items";
import { CompactLongPressMenu } from "@/components/ui/compact-long-press-menu";
import type { PromptDraftScope } from "@/hooks/usePromptDraftStorage";
import {
  discardVoice,
  downloadVoice,
  retryVoice,
  useUnsentVoice,
} from "@/hooks/useUnsentVoice";

/**
 * Voice messages that didn't send, in a new thread's message box, like attachments: it has no chat to show them in yet.
 * A thread shows them in its chat (UnsentVoiceMessages).
 */
export function UnsentVoiceChips({
  scope,
  compact = false,
}: {
  scope: PromptDraftScope;
  compact?: boolean;
}) {
  const voices = useUnsentVoice(scope);
  if (voices.length === 0) return null;
  const chips = (compact ? voices.slice(-1) : voices).map((voice) => (
    <VoiceMenu key={voice.id} id={voice.id}>
      <span
        data-unsent-voice={voice.status}
        className={cn(
          "inline-flex h-7 shrink-0 select-none items-center bg-surface-recessed text-xs text-foreground",
          compact
            ? "ml-3 rounded-md"
            : "rounded-lg border border-foreground/10",
        )}
      >
        <button
          type="button"
          aria-label={
            voice.status === "retrying"
              ? "Retrying voice message"
              : voice.status === "kept"
                ? "Check the voice text. Try again"
                : "Voice message not sent. Try again"
          }
          onClick={() => retryVoice(voice.id)}
          className="inline-flex h-full items-center gap-1.5 px-2"
        >
          <Icon name="Mic" className="size-3.5 text-muted-foreground" />
          <VoiceLength seconds={voice.seconds} />
          {voice.status === "retrying" ? (
            <Icon name="Spinner" className="size-3.5 animate-spin" />
          ) : (
            <Icon name="RotateCcw" className="size-3.5 text-primary-text" />
          )}
        </button>
        {compact ? null : (
          <button
            type="button"
            aria-label="Discard voice message"
            onClick={() => discardVoice(voice.id)}
            className="mr-1.5 inline-flex size-4 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            <Icon name="X" className="size-3" />
          </button>
        )}
      </span>
    </VoiceMenu>
  ));
  if (compact) return chips;
  const reason = voices.findLast((voice) => voice.reason)?.reason;
  return (
    <div className="mx-3 mb-1 mt-1 flex flex-wrap items-center gap-1.5">
      {chips}
      {reason ? (
        <span className="text-xs text-muted-foreground">{reason}</span>
      ) : null}
    </div>
  );
}

/** Download and Discard: hold on a phone, right-click on a computer. */
export function VoiceMenu({ id, children }: { id: number; children: ReactNode }) {
  const isPhone = useIsCompactViewport();
  const surface = isPhone ? "dropdown" : "context";
  const items = (
    <>
      <ActionMenuItem
        surface={surface}
        icon="Download"
        onSelect={() => downloadVoice(id)}
      >
        Download
      </ActionMenuItem>
      <ActionMenuItem
        surface={surface}
        icon="Trash2"
        variant="destructive"
        onSelect={() => discardVoice(id)}
      >
        Discard
      </ActionMenuItem>
    </>
  );
  return isPhone ? (
    <CompactLongPressMenu label="Voice message" items={items}>
      {children}
    </CompactLongPressMenu>
  ) : (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent aria-label="Voice message">{items}</ContextMenuContent>
    </ContextMenu>
  );
}

export function VoiceLength({ seconds }: { seconds: number | undefined }) {
  if (seconds === undefined) return null;
  return (
    <span className="tabular-nums text-muted-foreground">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}
