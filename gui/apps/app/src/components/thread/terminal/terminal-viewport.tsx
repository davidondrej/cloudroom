import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type TouchEvent as ReactTouchEvent } from "react";
import type { TerminalSession } from "@cloudroom/server-contract";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@cloudroom/shared-ui/context-menu";
import {
  anchorPointFromMouseEvent,
  selectionAnchorFromPointerRelease,
  type MessageProseSelection,
  type SelectionAnchor,
  type SelectionAnchorPoint,
} from "@/components/thread/timeline/SelectableMessageProse.js";
import { TimelineSelectionMenu } from "@/components/thread/timeline/TimelineSelectionMenu.js";
import type { MarkdownPreviewLinkHandler } from "@/components/ui/markdown-link";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { useAppNavigationHost } from "@/lib/shell/navigation";
import {
  buildTerminalSelection,
  captureTerminalContextMenuState,
  focusTerminalFromTouchRelease,
  startTerminalTouchFocusGesture,
  updateTerminalTouchFocusGesture,
  type TerminalContextSnapshot,
  type TouchPoint,
  type TouchTapState,
} from "./emulator-helpers";
import { requestTerminalLinkOpen, TerminalLinkOpenDialog, type TerminalLinkTarget } from "./link-routing";
import { useTerminalMount } from "./use-terminal-mount";

const toTouchPoints = (list: ReactTouchEvent<HTMLDivElement>["touches"]): TouchPoint[] =>
  Array.from(list, (t) => ({ identifier: t.identifier, x: t.clientX, y: t.clientY }));

interface ThreadTerminalViewProps {
  autoFocus: boolean;
  isPanelOpen: boolean;
  onAutoFocusHandled?: () => void;
  onOpenLink?: MarkdownPreviewLinkHandler;
  onSelectionAddToChat?: (text: string) => void;
  onSessionChange?: (session: TerminalSession) => void;
  onTitleChange?: (title: string) => void;
  session: TerminalSession;
}

export function ThreadTerminalView(props: ThreadTerminalViewProps) {
  return <TerminalViewportBody key={props.session.id} {...props} />;
}

function TerminalViewportBody({
  autoFocus,
  isPanelOpen,
  onAutoFocusHandled,
  onOpenLink,
  onSelectionAddToChat,
  onSessionChange,
  onTitleChange,
  session,
}: ThreadTerminalViewProps) {
  const [selection, setSelection] = useState<MessageProseSelection | null>(null);
  const [hoveredLink, setHoveredLink] = useState<TerminalLinkTarget | null>(null);
  const [confirmLink, setConfirmLink] = useState<TerminalLinkTarget | null>(null);
  const [menuState, setMenuState] = useState<TerminalContextSnapshot>({ link: null, selectionText: "" });

  const hostRef = useRef<HTMLDivElement | null>(null);
  const pointerDownRef = useRef(false);
  const gestureRef = useRef<{
    hovered: TerminalLinkTarget | null;
    origin: SelectionAnchorPoint | null;
    lastAnchor: SelectionAnchor | null;
    tap: TouchTapState | null;
  }>({ hovered: null, origin: null, lastAnchor: null, tap: null });

  const navigation = useAppNavigationHost();
  const effectiveLinkHandler: MarkdownPreviewLinkHandler = onOpenLink ?? (({ href }) => navigation.openUrl({ url: href }));
  const linkHandlerRef = useRef<MarkdownPreviewLinkHandler>(effectiveLinkHandler);
  useLayoutEffect(() => {
    linkHandlerRef.current = effectiveLinkHandler;
  });

  const openUri = useCallback((uri: string) => {
    if (!linkHandlerRef.current({ href: uri })) openUrlInExternalBrowser(uri);
  }, []);

  const activateLink = useCallback(
    (target: TerminalLinkTarget) => requestTerminalLinkOpen({ openLink: openUri, requestConfirmation: setConfirmLink, target }),
    [openUri],
  );

  const setHover = useCallback((target: TerminalLinkTarget | null) => {
    gestureRef.current.hovered = target;
    setHoveredLink(target);
  }, []);

  const publishSelectionRef = useRef<(anchor: SelectionAnchor | null) => void>(() => {});
  const terminalRef = useTerminalMount({
    autoFocus,
    containerRef: hostRef,
    isPanelOpen,
    isPointerDownRef: pointerDownRef,
    onAutoFocusHandled,
    onHoverLink: setHover,
    onLinkActivate: activateLink,
    onSelectionChanged: () => publishSelectionRef.current(gestureRef.current.lastAnchor),
    onSessionChange,
    onTitleChange,
    session,
  });

  useLayoutEffect(() => {
    publishSelectionRef.current = (anchor) => {
      const term = terminalRef.current;
      const el = hostRef.current;
      setSelection(term && el ? buildTerminalSelection(el, term.getSelection(), anchor) : null);
    };
  }, [terminalRef]);

  const clearSelection = useCallback(() => {
    terminalRef.current?.clearSelection();
    setSelection(null);
  }, [terminalRef]);

  const copy = (text: string, successMessage: string) =>
    void copyToClipboardWithToast(text, { successMessage, errorMessage: "Failed to copy" });

  return (
    <ContextMenu onOpenChange={(open) => !open && setMenuState({ link: null, selectionText: "" })}>
      <ContextMenuTrigger asChild disabled={hoveredLink === null && selection === null}>
        <div
          className="h-full min-h-0 w-full overflow-hidden bg-sidebar p-2"
          onContextMenuCapture={() =>
            setMenuState(captureTerminalContextMenuState({ link: gestureRef.current.hovered, terminal: terminalRef.current }))
          }
          onPointerDown={(ev: ReactPointerEvent<HTMLDivElement>) => {
            pointerDownRef.current = true;
            gestureRef.current.origin = anchorPointFromMouseEvent(ev);
          }}
          onPointerUp={(ev: ReactPointerEvent<HTMLDivElement>) => {
            const anchor = selectionAnchorFromPointerRelease(gestureRef.current.origin, { clientX: ev.clientX, clientY: ev.clientY });
            gestureRef.current.lastAnchor = anchor;
            pointerDownRef.current = false;
            gestureRef.current.origin = null;
            window.requestAnimationFrame(() => publishSelectionRef.current(anchor));
          }}
          onPointerCancel={() => {
            pointerDownRef.current = false;
            gestureRef.current.origin = null;
            window.requestAnimationFrame(() => publishSelectionRef.current(gestureRef.current.lastAnchor));
          }}
          onTouchStart={(ev) => {
            gestureRef.current.tap = startTerminalTouchFocusGesture(toTouchPoints(ev.touches), ev.timeStamp);
          }}
          onTouchMove={(ev) => {
            gestureRef.current.tap = updateTerminalTouchFocusGesture(gestureRef.current.tap, toTouchPoints(ev.touches));
          }}
          onTouchEnd={(ev) => {
            const tap = gestureRef.current.tap;
            gestureRef.current.tap = null;
            focusTerminalFromTouchRelease({
              changedTouches: toTouchPoints(ev.changedTouches),
              focus: () => terminalRef.current?.focus(),
              gesture: tap,
              releasedAt: ev.timeStamp,
              remainingTouchCount: ev.touches.length,
            });
          }}
          onTouchCancel={() => {
            gestureRef.current.tap = null;
          }}
        >
          {/* ghostty-web makes this host contenteditable; hide the browser caret it draws. */}
          <div ref={hostRef} className="h-full min-h-0 w-full overflow-hidden caret-transparent" />
        </div>
      </ContextMenuTrigger>

      <ContextMenuContent className="min-w-36">
        {menuState.link ? (
          <>
            <ContextMenuItem onSelect={() => activateLink(menuState.link!)}>Open Link</ContextMenuItem>
            <ContextMenuItem onSelect={() => copy(menuState.link!.uri, "Link copied")}>Copy Link</ContextMenuItem>
          </>
        ) : null}
        {menuState.link && menuState.selectionText ? <ContextMenuSeparator /> : null}
        {menuState.selectionText ? (
          <ContextMenuItem onSelect={() => copy(menuState.selectionText, "Selection copied")}>Copy</ContextMenuItem>
        ) : null}
      </ContextMenuContent>

      <TimelineSelectionMenu
        selection={selection}
        onAddToChat={
          onSelectionAddToChat
            ? (text) => {
                onSelectionAddToChat(text);
                clearSelection();
              }
            : undefined
        }
        onDismiss={clearSelection}
      />

      <TerminalLinkOpenDialog
        target={confirmLink}
        onConfirm={(target) => {
          setConfirmLink(null);
          openUri(target.uri);
        }}
        onOpenChange={(open) => !open && setConfirmLink(null)}
      />
    </ContextMenu>
  );
}
