import { useEffect, useRef, type RefObject } from "react";
import { EditorContent, type Editor } from "@tiptap/react";
import { COARSE_POINTER_TEXT_BASE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { LiveText } from "@/lib/live-voice";
import {
  PromptMentionLinkContext,
  type PromptMentionLinkResolver,
} from "./editor/prompt-mention-link";

export type ComposerEditorLayout = "thread" | "root-compose";

const COMPOSER_EDITOR_MAX_HEIGHT_BY_LAYOUT: Record<
  ComposerEditorLayout,
  string
> = {
  thread: "calc(50dvh - 3rem)",
  "root-compose": "calc(70dvh - 3rem)",
};

export function blurPromptEditor(editor: Editor | null | undefined): void {
  editor?.view.dom.blur();
  window.getSelection()?.removeAllRanges();
}

/** What live voice heard so far, below the draft. Gray words may still change. */
function LiveVoiceText({
  text: { settled, changing },
  isAlone,
}: {
  text: LiveText;
  isAlone: boolean;
}) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const box = ref.current?.parentElement;
    if (box) box.scrollTop = box.scrollHeight;
  }, [settled, changing]);
  return (
    <p
      ref={ref}
      className={cn(
        "col-start-1 whitespace-pre-wrap break-words leading-[1.7]",
        isAlone && "row-start-1",
      )}
    >
      {settled && `${settled} `}
      <span className="text-subtle-foreground">{changing}</span>
    </p>
  );
}

export function ComposerEditorSlot({
  editor,
  liveText,
  scrollContainerRef,
  inputLocked,
  isCompactLayout,
  placeholder,
  placeholderHint,
  onPlaceholderHintClick,
  minHeight,
  layout,
  resolveMentionLink,
}: {
  editor: Editor | null;
  liveText: LiveText | null | undefined;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  inputLocked: boolean;
  isCompactLayout: boolean;
  placeholder: string;
  placeholderHint: string | undefined;
  onPlaceholderHintClick?: () => void;
  minHeight: number;
  layout: ComposerEditorLayout;
  resolveMentionLink: PromptMentionLinkResolver | undefined;
}) {
  return (
    <div
      ref={scrollContainerRef}
      data-promptbox-editor-scroll=""
      aria-busy={inputLocked || undefined}
      className={cn(
        "relative w-full overflow-y-auto bg-transparent px-4 pb-1 pr-14 pt-3 outline-none",
        COARSE_POINTER_TEXT_BASE_CLASS,
        "leading-relaxed",
        // The hint shares the editor's grid cell, so a long suggestion grows the box.
        !isCompactLayout && "grid grid-cols-[minmax(0,1fr)]",
        isCompactLayout && "h-12 overflow-hidden pb-0 pr-14 pt-0",
      )}
      style={{
        minHeight: isCompactLayout ? "48px" : `${minHeight}px`,
        height: isCompactLayout ? "48px" : undefined,
        maxHeight: isCompactLayout
          ? "48px"
          : COMPOSER_EDITOR_MAX_HEIGHT_BY_LAYOUT[layout],
      }}
    >
      {placeholderHint ? (
        <div
          aria-hidden={onPlaceholderHintClick ? undefined : true}
          data-promptbox-placeholder-hint=""
          className="pointer-events-none relative z-10 col-start-1 row-start-1 overflow-clip select-none whitespace-pre-wrap break-words font-light leading-[1.7]"
        >
          <span aria-hidden className="invisible">
            {placeholder}
          </span>
          {onPlaceholderHintClick ? (
            <button
              type="button"
              // Keep editor focus/selection stable; the click handler focuses it.
              onMouseDown={(event) => event.preventDefault()}
              onClick={onPlaceholderHintClick}
              className="pointer-events-auto relative block rounded-lg bg-foreground/5 px-2 py-0.5 text-xs font-medium text-subtle-foreground before:absolute before:-inset-x-2 before:-inset-y-3 before:content-['']"
            >
              {placeholderHint}
            </button>
          ) : (
            <span className="ml-3 text-subtle-foreground opacity-50 dark:opacity-40">
              {placeholderHint}
            </span>
          )}
        </div>
      ) : null}
      <PromptMentionLinkContext.Provider value={resolveMentionLink ?? null}>
        <EditorContent
          editor={editor}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            if (editor === null || editor.isEditable) return;
            event.preventDefault();
            blurPromptEditor(editor);
          }}
          data-promptbox-editor-content=""
          data-promptbox-compact-content={isCompactLayout ? "" : undefined}
          className={cn(
            "col-start-1 row-start-1 h-full min-h-full",
            isCompactLayout && "flex items-center",
            // Phones, for Safari: shrink back after a suggestion is used, and keep the caret before the grey text.
            !isCompactLayout && "pointer-coarse:grid pointer-coarse:h-auto pointer-coarse:min-h-0 pointer-coarse:grid-cols-[minmax(0,1fr)] pointer-coarse:[&_.ProseMirror]:min-h-0",
            "pointer-coarse:[&_.ProseMirror_p.is-editor-empty:first-child::before]:absolute",
            "[&_.ProseMirror]:min-h-full [&_.ProseMirror]:leading-[1.7] [&_.ProseMirror]:outline-none",
            "[&_.ProseMirror_p]:m-0",
            "[&_.ProseMirror_blockquote]:my-1 [&_.ProseMirror_blockquote]:border-l-2 [&_.ProseMirror_blockquote]:border-surface-selected-border [&_.ProseMirror_blockquote]:pl-3 [&_.ProseMirror_blockquote]:text-muted-foreground",
            "[&_.ProseMirror_h1]:my-1 [&_.ProseMirror_h1]:text-lg [&_.ProseMirror_h1]:font-semibold",
            "[&_.ProseMirror_h2]:my-1 [&_.ProseMirror_h2]:text-base [&_.ProseMirror_h2]:font-semibold",
            "[&_.ProseMirror_h3]:my-1 [&_.ProseMirror_h3]:text-sm [&_.ProseMirror_h3]:font-semibold",
            "[&_.ProseMirror_h4]:my-1 [&_.ProseMirror_h4]:text-sm [&_.ProseMirror_h4]:font-semibold [&_.ProseMirror_h5]:font-semibold [&_.ProseMirror_h6]:font-semibold",
            "[&_.ProseMirror_ul]:my-1 [&_.ProseMirror_ul]:list-disc [&_.ProseMirror_ul]:pl-5",
            "[&_.ProseMirror_ol]:my-1 [&_.ProseMirror_ol]:list-decimal [&_.ProseMirror_ol]:pl-5",
            "[&_.ProseMirror_li]:my-0.5 [&_.ProseMirror_li>p]:m-0",
            "[&_.ProseMirror_code]:rounded [&_.ProseMirror_code]:bg-surface-selected [&_.ProseMirror_code]:px-1 [&_.ProseMirror_code]:py-0.5 [&_.ProseMirror_code]:font-mono [&_.ProseMirror_code]:text-[0.9em]",
            "[&_.ProseMirror_p.is-editor-empty:first-child::before]:pointer-events-none",
            "[&_.ProseMirror_p.is-editor-empty:first-child::before]:float-left",
            "[&_.ProseMirror_p.is-editor-empty:first-child::before]:h-0",
            "[&_.ProseMirror_p.is-editor-empty:first-child::before]:text-subtle-foreground",
            "[&_.ProseMirror_p.is-editor-empty:first-child::before]:font-light",
            "[&_.ProseMirror_p.is-editor-empty:first-child::before]:opacity-90",
            "dark:[&_.ProseMirror_p.is-editor-empty:first-child::before]:opacity-70",
          )}
        />
      </PromptMentionLinkContext.Provider>
      {liveText ? (
        <LiveVoiceText text={liveText} isAlone={editor?.isEmpty !== false} />
      ) : null}
    </div>
  );
}
