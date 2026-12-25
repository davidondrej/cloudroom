import {
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type {
  DiffProps,
  ExperimentalFileLinkProps,
  MarkdownProps,
  PluginThreadActionsContextMenuProps,
  PluginThreadActionsMenuProps,
  PluginThreadStatusGlyphProps,
  SourceCodeProps,
  ThreadChatProps,
  UrlLinkProps,
} from "@cloudroom/plugin-sdk";
import { normalizeExperimentalFileOpenOptions } from "../../internal/file-navigation-validation.js";
import {
  noopRenameEditor,
  useResolvedThreadActions,
  useSlotEnv,
} from "./slot-env-context.js";
import { formatBoolAttr } from "./stub-pickers.js";

const TRIGGER_MARKER_CLASS = "bb-test-thread-actions-trigger";

const INLINE_BROWSING_TARGETS: ReadonlySet<string> = new Set([
  "",
  "_self",
  "_parent",
  "_top",
  "_unfencedtop",
]);

function isModifiedOrDownloadClick(
  ev: ReactMouseEvent<HTMLAnchorElement>,
): boolean {
  if (ev.defaultPrevented || ev.button !== 0) return true;
  if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return true;
  return ev.currentTarget.hasAttribute("download");
}

function useToggleableMenu(
  onOpenChange?: (open: boolean) => void,
  onCloseAutoFocus?: (event: Event) => void,
) {
  const [isOpen, setIsOpen] = useState(false);

  const show = () => {
    setIsOpen(true);
    onOpenChange?.(true);
  };

  const hide = () => {
    setIsOpen(false);
    onOpenChange?.(false);
    onCloseAutoFocus?.(new Event("focus", { cancelable: true }));
  };

  return { isOpen, show, hide };
}

function ActionMenuItems(props: {
  hookName: string;
  thread: PluginThreadActionsMenuProps["thread"];
  extra?: PluginThreadActionsMenuProps["inline"];
  requestRename?: (threadId: string) => void;
  dismiss: () => void;
}) {
  const renameHandler = props.requestRename ?? noopRenameEditor;
  const hostEntries = useResolvedThreadActions(props.hookName, props.thread, {
    requestRename: renameHandler,
  });

  const rows = [
    ...hostEntries.map((entry) => ({
      id: entry.key,
      text: entry.action.label,
      disabled: entry.action.disabled,
      execute: () => entry.action.run(),
    })),
    ...(props.extra ?? []).map((entry) => ({
      id: entry.key,
      text: entry.action.label,
      disabled: entry.action.disabled,
      execute: () => entry.action.run({ requestRename: renameHandler }),
    })),
  ];

  return (
    <div role="menu" aria-label="Thread actions">
      {rows.map((row) => (
        <button
          key={row.id}
          type="button"
          role="menuitem"
          data-thread-action={row.id}
          disabled={row.disabled}
          onClick={() => {
            void row.execute();
            props.dismiss();
          }}
        >
          {row.text}
        </button>
      ))}
    </div>
  );
}

export function TestThreadTitle({ threadId }: { threadId: string }) {
  const sidebar = useSlotEnv("ThreadTitle").sidebarThreads;
  const row = sidebar.threads.find((entry) => entry.id === threadId);
  return row ? (
    <span data-thread-title={threadId}>{row.displayTitle}</span>
  ) : null;
}

export function TestThreadStatusGlyph(props: PluginThreadStatusGlyphProps) {
  const archived = props.archived ?? false;
  const rowStatus = props.rowStatus ?? null;
  if (!archived && props.indicator === "none" && rowStatus === null) {
    return null;
  }
  return (
    <span
      data-thread-status-glyph={archived ? "archived" : props.indicator}
      data-row-status={rowStatus?.label}
      data-row-status-tone={rowStatus?.tone}
      data-hide-idle-draft-label={props.hideIdleDraftLabel ? "" : undefined}
      data-size={props.size ?? "default"}
    />
  );
}

export function TestThreadActionsMenu(props: PluginThreadActionsMenuProps) {
  const menu = useToggleableMenu(props.onOpenChange, props.onCloseAutoFocus);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    const el = buttonRef.current;
    if (el?.getAttribute("aria-haspopup") !== "menu") {
      throw new Error(
        "experimental_ThreadActionsMenu: `trigger` must spread the props and ref it receives onto the button it renders, or the menu never opens",
      );
    }
    if (!el.classList.contains(TRIGGER_MARKER_CLASS)) {
      throw new Error(
        "experimental_ThreadActionsMenu: `trigger` replaced the host's className; merge props.className into its own",
      );
    }
  });

  return (
    <span data-testid="bb-thread-actions-menu" data-thread-id={props.thread.id}>
      {props.trigger({
        ref: buttonRef,
        type: "button",
        className: TRIGGER_MARKER_CLASS,
        "aria-haspopup": "menu",
        "aria-expanded": menu.isOpen,
        onClick: menu.show,
      })}
      {menu.isOpen ? (
        <ActionMenuItems
          hookName="experimental_ThreadActionsMenu"
          thread={props.thread}
          extra={props.inline}
          requestRename={props.requestRename}
          dismiss={menu.hide}
        />
      ) : null}
    </span>
  );
}

export function TestThreadActionsContextMenu(
  props: PluginThreadActionsContextMenuProps,
) {
  const menu = useToggleableMenu(props.onOpenChange, props.onCloseAutoFocus);
  const blocked = props.disabled === true || props.dragging === true;

  return (
    <div
      data-testid="bb-thread-actions-context-menu"
      data-thread-id={props.thread.id}
      data-disabled={formatBoolAttr(props.disabled)}
      data-dragging={formatBoolAttr(props.dragging)}
      className="contents"
      onContextMenu={(ev) => {
        if (blocked) return;
        ev.preventDefault();
        menu.show();
      }}
    >
      {props.children}
      {menu.isOpen ? (
        <ActionMenuItems
          hookName="experimental_ThreadActionsContextMenu"
          thread={props.thread}
          extra={props.inline}
          requestRename={props.requestRename}
          dismiss={menu.hide}
        />
      ) : null}
    </div>
  );
}

export function TestThreadChat(props: ThreadChatProps) {
  const actions = props.messageActions ?? [];
  return (
    <div
      data-testid="bb-thread-chat"
      data-thread-id={props.threadId}
      data-variant={props.variant ?? "full"}
      data-layout={props.layout ?? "contained"}
      data-focus-request={props.focusRequest ?? 0}
      data-permission-policy={props.permissionPolicy ?? "inherit"}
      data-message-actions={actions.map((a) => a.id).join(" ")}
      className={props.className}
    >
      {props.leadingContent !== undefined ? (
        <div data-testid="bb-thread-chat-leading-content">
          {props.leadingContent}
        </div>
      ) : null}
      ThreadChat stub ({props.threadId})
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          data-testid={`bb-thread-chat-action-${action.id}`}
          data-roles={action.roles ? action.roles.join(" ") : ""}
          onClick={() => {
            void action.run({
              id: "test-message",
              threadId: props.threadId,
              role: action.roles?.[0] ?? "assistant",
              text: "test message text",
              sourceSeqEnd: 1,
              experimental_messageSeq: 1,
            });
          }}
        >
          {action.title}
        </button>
      ))}
    </div>
  );
}

export function TestMarkdown({ content, className }: MarkdownProps) {
  return (
    <div data-testid="bb-markdown" className={className}>
      {content}
    </div>
  );
}

function hardenRelForTarget(
  target: string | undefined,
  rel: string | undefined,
): string | undefined {
  if (
    target === undefined ||
    INLINE_BROWSING_TARGETS.has(target.toLowerCase())
  ) {
    return rel;
  }
  const existing = rel ? rel.split(/\s+/u).filter(Boolean) : [];
  const lowered = new Set(existing.map((word) => word.toLowerCase()));
  if (lowered.has("opener")) return rel;
  for (const required of ["noopener", "noreferrer"]) {
    if (!lowered.has(required)) existing.push(required);
  }
  return existing.join(" ");
}

export function TestUrlLink(props: UrlLinkProps) {
  const { href, onClick, rel, target, ...rest } = props;
  const { navigate } = useSlotEnv("UrlLink");
  return (
    <a
      {...rest}
      href={href}
      target={target}
      rel={hardenRelForTarget(target, rel)}
      onClick={(ev: ReactMouseEvent<HTMLAnchorElement>) => {
        onClick?.(ev);
        if (
          isModifiedOrDownloadClick(ev) ||
          ev.currentTarget.hasAttribute("target")
        ) {
          return;
        }
        if (navigate.openUrl(href)) {
          ev.preventDefault();
        }
      }}
    />
  );
}

export function TestFileLink(props: ExperimentalFileLinkProps) {
  const { target, location = null, onClick, ...rest } = props;
  const { navigate } = useSlotEnv("experimental_FileLink");
  const resolved = normalizeExperimentalFileOpenOptions({ target, location });
  return (
    <a
      {...rest}
      href={
        resolved !== null
          ? `./${encodeURIComponent(resolved.target.path)}`
          : undefined
      }
      onClick={(ev: ReactMouseEvent<HTMLAnchorElement>) => {
        onClick?.(ev);
        if (resolved === null || isModifiedOrDownloadClick(ev)) return;
        ev.preventDefault();
        navigate.experimental_openFilePreview(resolved);
      }}
    />
  );
}

export function TestSourceCode(props: SourceCodeProps) {
  const highlightRange =
    props.highlightedLines != null
      ? `${props.highlightedLines.start}-${props.highlightedLines.end}`
      : "";
  return (
    <pre
      data-testid="bb-source-code"
      data-path={props.path}
      data-overflow={props.overflow ?? "scroll"}
      data-highlighted-lines={highlightRange}
      className={props.className}
    >
      {props.content}
    </pre>
  );
}

export function TestDiff(props: DiffProps) {
  return (
    <pre
      data-testid="bb-diff"
      data-path={props.path}
      data-view={props.view ?? "unified"}
      data-overflow={props.overflow ?? "scroll"}
      data-show-line-numbers={formatBoolAttr(props.showLineNumbers ?? true)}
      data-has-full-file-contents={formatBoolAttr(
        props.experimental_fullFileContents !== undefined,
      )}
      className={props.className}
    >
      {props.patch}
    </pre>
  );
}
