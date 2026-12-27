// What a plugin can do in a message box on screen: insert at the caret, and open its popup beside it.
import { useLayoutEffect, useRef, useState } from "react";
import type { PluginComposerScope } from "@cloudroom/plugin-sdk";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@cloudroom/shared-ui/popover";
import { useResolvedComposerPopups } from "@/components/plugin/composer-slot-hooks";
import { PluginSlotMount } from "@/components/plugin/PluginSlotMount";
import { registerComposerOnScreen } from "@/lib/composer/registry";
import { toMentionResource } from "@/lib/plugins/composer";
import { leaf } from "./editor/composer-text-range";
import { promptEditorInlineContentFromValue } from "./editor/prompt-editor-serialization";
import { COMPOSER_MENU_CLASS } from "./mentions/MentionMenu";
import { useLatest, type PromptDocument } from "./usePromptEditor";

/** What still misses for an empty line between this text and the block beside it. */
const missingBreak = (text: string, edge: RegExp) =>
  text.trim() ? "\n\n".slice(edge.exec(text)?.[0].length) : "";

export function PluginComposerPopup({
  composerKey,
  editor: doc,
  placement,
  scopeKind,
}: {
  composerKey: string;
  editor: PromptDocument;
  placement: "top" | "bottom";
  /** Null where plugins may not add anything. */
  scopeKind: PluginComposerScope["kind"] | null;
}) {
  const popups = useResolvedComposerPopups(scopeKind);
  // The last one stays while it fades out.
  const [last, setLast] = useState({ key: "", isOpen: false });
  const shown = popups.find(({ key }) => key === last.key);
  const close = () => setLast(({ key }) => ({ key, isOpen: false }));
  const latest = useLatest({ close, popups, openIn: last.isOpen && shown });
  const contentRef = useRef<HTMLDivElement>(null);
  const isTouched = useRef(false);
  const touch = () => {
    isTouched.current = true;
  };

  useLayoutEffect(
    () =>
      registerComposerOnScreen(composerKey, {
        insertAtCaret({ text, mentions }, block) {
          const editor = doc.ref.current;
          if (!editor || editor.isDestroyed) return false;
          const { doc: content, selection } = editor.state;
          const textOf = (from: number, to: number) =>
            block ? content.textBetween(from, to, "\n", leaf) : "";
          const lead = missingBreak(textOf(0, selection.from), /\n*$/u);
          const trail = missingBreak(
            textOf(selection.to, content.content.size),
            /^\n*/u,
          );
          const value = {
            text: lead + text + trail,
            mentions: mentions.map((mention) => ({
              start: mention.from + lead.length,
              end: mention.to + lead.length,
              resource: toMentionResource(mention),
            })),
          };
          editor.commands.insertContent(
            promptEditorInlineContentFromValue(value),
          );
          doc.reveal();
          return true;
        },
        openPopup(pluginId, popupId) {
          const found = latest.current.popups.find(
            (entry) =>
              entry.pluginId === pluginId && entry.popup.id === popupId,
          );
          if (!found) return false;
          isTouched.current = false;
          setLast({ key: found.key, isOpen: true });
          return true;
        },
        closePopup(pluginId) {
          const { close, openIn } = latest.current;
          const isOpen = openIn && openIn.pluginId === pluginId;
          if (isOpen) close();
          return isOpen === true;
        },
      }),
    [composerKey, doc, latest],
  );

  const isCompact = useIsCompactViewport();
  if (!shown) return null;
  const { customizationId, pluginId, popup } = shown;
  return (
    <Popover
      open={last.isOpen}
      onOpenChange={(isOpen) => {
        if (!isOpen) close();
      }}
    >
      <PopoverAnchor className="pointer-events-none absolute -inset-x-px inset-y-0" />
      <PopoverContent
        ref={contentRef}
        onKeyDownCapture={touch}
        onPointerDownCapture={touch}
        // Until the person touches it, only what opened it still moves the focus, like a closing menu.
        onFocusOutside={(event) => {
          if (!last.isOpen || isTouched.current) return;
          event.preventDefault();
          const { relatedTarget } = event.detail.originalEvent;
          if (contentRef.current?.contains(relatedTarget as Node | null)) {
            (relatedTarget as HTMLElement).focus();
          }
        }}
        align="start"
        side={placement}
        sideOffset={8}
        aria-label={popup.label}
        mobileTitle={popup.label}
        className={
          isCompact
            ? undefined
            : cn(
                COMPOSER_MENU_CLASS,
                "w-(--radix-popover-trigger-width) p-0 shadow-none",
              )
        }
      >
        <PluginSlotMount
          key={shown.key}
          pluginId={pluginId}
          slotKind="composerPopup"
          slotId={`${customizationId}/${popup.id}`}
        >
          <popup.component />
        </PluginSlotMount>
      </PopoverContent>
    </Popover>
  );
}
