import {
  ActionMenuItem,
  ActionMenuSeparator,
} from "@/components/ui/action-menu-items";
import { DIRECTOR_PLUGIN_ID, isMentionableHiddenThread, type Thread } from "@cloudroom/domain";
import type {
  PluginThreadActionEntry,
  PluginThreadActionsContextMenuProps,
  PluginThreadActionsMenuProps,
  PluginThreadActionsTriggerProps,
} from "@cloudroom/plugin-sdk";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@cloudroom/shared-ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { Button } from "@cloudroom/shared-ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { CompactLongPressMenu } from "@/components/ui/compact-long-press-menu";
import {
  toThreadActionTarget,
  usePluginThreadActions,
  useShowsThreadMenu,
} from "@/components/plugin/plugin-thread-actions";
import { isThreadRead } from "@cloudroom/client-core";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import { promptMentionClipboardHtml } from "@/components/promptbox/mentions/prompt-mention-clipboard";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import { useThreadActions } from "./ThreadActionsProvider";
import { useThreadSectionMove } from "./ThreadSectionMoveProvider";
import { sdk } from "@/lib/net/sdk";
import { openTeleportLogin } from "@/lib/cloud-reconnect";
import { showMutationErrorToast } from "@/lib/display/errors";
import { useTeleportDirection, useTeleportLocal, useTeleportThread } from "@/hooks/queries/cloudroom-queries";
import { showCloudSignIn, useCloudLocked } from "@/hooks/useCloudLocked";
import { useReviewTeleport } from "./TeleportReview";
import { appToast } from "@/components/ui/app-toast";
import { useSidebarProjects } from "@/hooks/queries/sidebar-navigation-query";
import { SIDEBAR_CONTENT_SELECTOR } from "@/components/ui/sidebar";

interface ThreadActionsMenuBaseProps {
  thread: Thread;
  onOpenInSplit?: () => void;
  /** Items of the plugin whose thread list shows this menu. */
  inline?: PluginThreadActionsMenuProps["inline"];
  /** Renames in place instead of in our popup. */
  requestRename?: (threadId: string) => void;
}

export interface ThreadActionsMenuResponsiveAction {
  icon: IconName;
  label: string;
  onSelect?: () => void | Promise<void>;
  children?: readonly ThreadActionsMenuResponsiveAction[];
}

interface ThreadActionsMenuProps
  extends
    ThreadActionsMenuBaseProps,
    Partial<Omit<PluginThreadActionsMenuProps, "thread">> {
  triggerClassName?: string;
  responsiveActions?: readonly ThreadActionsMenuResponsiveAction[];
}

interface ThreadActionsContextMenuProps
  extends
    ThreadActionsMenuBaseProps,
    Omit<PluginThreadActionsContextMenuProps, "thread" | "dragging"> {}

type ThreadActionsMenuSurface = "context" | "dropdown";
/** In the drawer, a submenu is a step of its own. A plugin item's step is its key. */
type ThreadActionsCompactStep = string;

interface ThreadActionsMenuItemsProps extends ThreadActionsMenuBaseProps {
  compactStep?: ThreadActionsCompactStep;
  onCompactStepChange?: (step: ThreadActionsCompactStep) => void;
  responsiveActions?: readonly ThreadActionsMenuResponsiveAction[];
  surface: ThreadActionsMenuSurface;
}

export function canTeleportLocalThread(thread: Thread): boolean {
  return thread.executionTarget === "cloud" && !thread.parentThreadId && thread.originPluginId !== DIRECTOR_PLUGIN_ID && thread.archivedAt == null && ["codex", "pi", "uncensored", "cloudroom-agent", "claude-code", "acp-cursor", "acp-opencode", "acp-antigravity"].includes(thread.providerId) && (!thread.teleport || ["complete", "cancelled", "error"].includes(thread.teleport.phase));
}

/** Each cloud thread works on its own branch; the user decides how the work comes back (docs/scopes/sandboxes.md). */
export function canReturnCloudWork(thread: Thread): boolean {
  return thread.executionTarget === "cloud" && !thread.parentThreadId && thread.archivedAt == null && thread.deletedAt == null;
}
const RETURN_PR_PROMPT = "Commit all your work on this thread's branch, push the branch to origin, and open a pull request into the default branch with gh. Reply with the pull request link.";

/** Cursor goes to Local but can't come back to Cloud yet (ADR 0260), so each way to start that move says so first (#4395). */
export const CURSOR_ONE_WAY = "Cursor threads can't Teleport back to Cloud yet.";
export function oneWayToLocal(thread: Pick<Thread, "providerId">): boolean {
  return thread.providerId === "acp-cursor";
}
export function teleportLocalLabel(thread: Pick<Thread, "providerId">): string {
  return oneWayToLocal(thread) ? "Teleport to Local (one way)" : "Teleport to Local";
}

export function canTeleportThread(thread: Thread): boolean {
  return thread.executionTarget !== "cloud" && !thread.parentThreadId && thread.originPluginId !== DIRECTOR_PLUGIN_ID && thread.archivedAt == null && ["codex", "pi", "claude-code", "acp-opencode", "acp-antigravity"].includes(thread.providerId) && (!thread.teleport || ["cancelled", "error"].includes(thread.teleport.phase));
}

interface SubmenuProps {
  drawerStep?: boolean;
  isDrawer: boolean;
  onBack?: () => void;
  onOpenDrawerStep?: () => void;
  surface: ThreadActionsMenuSurface;
}

function ThreadSectionMoveMenu({
  thread,
  ...submenu
}: SubmenuProps & { thread: Thread }) {
  const sectionMove = useThreadSectionMove();
  if (
    !sectionMove ||
    thread.parentThreadId !== null ||
    thread.archivedAt !== null
  ) {
    return null;
  }

  const hasValidDestination = sectionMove.destinations.some(
    (destination) =>
      thread.pinnedAt !== null || thread.sectionId !== destination.sectionId,
  );
  if (!hasValidDestination) return null;

  const Item = submenu.surface === "context" ? ContextMenuItem : DropdownMenuItem;
  const items = sectionMove.destinations.map((destination) => {
    const isCurrent =
      thread.pinnedAt === null && thread.sectionId === destination.sectionId;
    return (
      <Item
        key={destination.sectionId ?? "threads"}
        aria-current={isCurrent ? "true" : undefined}
        className="flex items-center justify-between gap-3"
        disabled={isCurrent}
        onSelect={() => sectionMove.moveThread(thread, destination.sectionId)}
      >
        <span className="min-w-0 flex-1 truncate">{destination.label}</span>
        {isCurrent ? (
          <Icon name="Check" className="ml-auto" aria-hidden="true" />
        ) : null}
      </Item>
    );
  });

  return (
    <ActionSubmenu
      label="Move to section"
      icon="MoveTo"
      {...submenu}
    >
      {items}
    </ActionSubmenu>
  );
}

export async function moveThreadToProject(
  threadId: string,
  project: { id: string; name: string },
): Promise<boolean> {
  try {
    const result = await sdk.threads.move({ threadId, projectId: project.id });
    appToast.success(
      result.moved
        ? `Moved to ${project.name}`
        : `Moves to ${project.name} when this turn ends`,
    );
    return result.moved;
  } catch (error) {
    showMutationErrorToast({ error, fallbackMessage: "Could not move the thread" });
    return false;
  }
}

function ThreadProjectMoveMenu({
  thread,
  ...submenu
}: SubmenuProps & { thread: Thread }) {
  const projects = useSidebarProjects().filter(
    (project) => project.id !== thread.projectId,
  );
  if (
    thread.parentThreadId !== null ||
    thread.archivedAt !== null ||
    projects.length === 0
  ) {
    return null;
  }
  const Item = submenu.surface === "context" ? ContextMenuItem : DropdownMenuItem;
  return (
    <ActionSubmenu
      label="Move to project"
      icon="MoveTo"
      {...submenu}
    >
      {projects.map((project) => (
        <Item key={project.id} onSelect={() => void moveThreadToProject(thread.id, project)}>
          <span className="min-w-0 flex-1 truncate">{project.name}</span>
        </Item>
      ))}
    </ActionSubmenu>
  );
}

function ActionSubmenu({
  children,
  disabled,
  drawerStep,
  heading,
  icon,
  isDrawer,
  label,
  onBack,
  onOpenDrawerStep,
  surface,
}: SubmenuProps & {
  children: ReactNode;
  disabled?: boolean;
  heading?: string;
  icon: IconName;
  label: string;
}) {
  if (isDrawer) {
    if (!drawerStep) {
      return (
        <DropdownMenuItem
          disabled={disabled}
          onSelect={(event) => {
            event.preventDefault();
            onOpenDrawerStep?.();
          }}
        >
          <Icon name={icon} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <Icon name="ChevronRight" className="ml-auto" aria-hidden="true" />
        </DropdownMenuItem>
      );
    }
    return (
      <>
        <DropdownMenuItem
          onSelect={(event) => {
            event.preventDefault();
            onBack?.();
          }}
        >
          <Icon name="ChevronLeft" aria-hidden="true" />
          Back
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{heading ?? label}</DropdownMenuLabel>
        {children}
      </>
    );
  }

  const Sub = surface === "context" ? ContextMenuSub : DropdownMenuSub;
  const SubTrigger =
    surface === "context" ? ContextMenuSubTrigger : DropdownMenuSubTrigger;
  const SubContent =
    surface === "context" ? ContextMenuSubContent : DropdownMenuSubContent;

  return (
    <Sub>
      <SubTrigger disabled={disabled}>
        <Icon name={icon} aria-hidden="true" />
        {label}
      </SubTrigger>
      <SubContent className="max-h-[min(24rem,calc(100vh-2rem))] min-w-44 overflow-y-auto">
        {children}
      </SubContent>
    </Sub>
  );
}

/** A plugin's item. */
function PluginThreadActionItem({
  action: { choices, detail, disabled, icon, label, run, variant },
  ...submenu
}: SubmenuProps & Pick<PluginThreadActionEntry, "action">) {
  const { surface } = submenu;
  if (choices === undefined) {
    return (
      <ActionMenuItem
        surface={surface}
        icon={icon}
        variant={variant}
        disabled={disabled}
        onSelect={() => void run()}
      >
        <span className="min-w-0">
          {label}
          {detail ? (
            <span className="block truncate text-muted-foreground">{detail}</span>
          ) : null}
        </span>
      </ActionMenuItem>
    );
  }
  const Item = surface === "context" ? ContextMenuItem : DropdownMenuItem;
  return (
    <ActionSubmenu
      disabled={disabled}
      heading={choices.heading}
      icon={icon}
      label={label}
      {...submenu}
    >
      {choices.items.map((choice) => (
        <Item
          key={choice.id}
          aria-current={choice.selected ? "true" : undefined}
          disabled={choice.disabled}
          onSelect={() => void run(choice.id)}
        >
          {choice.icon ? <Icon name={choice.icon} aria-hidden="true" /> : null}
          <span className="min-w-0 flex-1 truncate">{choice.label}</span>
          {choice.selected ? (
            <Icon name="Check" className="ml-auto" aria-hidden="true" />
          ) : null}
        </Item>
      ))}
      {choices.hint ? (
        <p className="max-w-60 px-2 py-1 text-xs text-muted-foreground">
          {choices.hint}
        </p>
      ) : null}
    </ActionSubmenu>
  );
}

function ThreadActionsMenuItems({
  thread,
  inline,
  onOpenInSplit,
  requestRename: renameInPlace,
  compactStep = "actions",
  onCompactStepChange,
  responsiveActions = [],
  surface,
}: ThreadActionsMenuItemsProps) {
  const {
    archiveThreadAndChildren,
    requestRename,
    requestDelete,
    togglePin,
    toggleRead,
    unarchiveThread,
  } = useThreadActions();
  const isCompactViewport = useIsCompactViewport();
  const isDrawer = surface === "dropdown" && isCompactViewport;
  const showSeparators = !isDrawer;
  const isRead = isThreadRead(thread);
  const isArchived = thread.archivedAt != null;
  const isPinned = thread.pinnedAt !== null;
  const threadName = getThreadDisplayTitle(thread);
  const teleport = useTeleportThread(thread.id);
  const cloudLocked = useCloudLocked();
  const reviewTeleport = useReviewTeleport();
  const startTeleport = () => {
    if (cloudLocked) return showCloudSignIn();
    reviewTeleport({ title: threadName, start: async () => {
      try { await teleport.mutateAsync("start"); }
      catch (error) { if (!openTeleportLogin(error, thread.providerId)) showMutationErrorToast({ error, fallbackMessage: "Could not start Teleport" }); }
    } });
  };
  const canTeleport = canTeleportThread(thread);
  const teleportLocal = useTeleportLocal(thread.id);
  const movingToLocal = useTeleportDirection(thread) === "local";
  const startRename = () =>
    renameInPlace
      ? renameInPlace(thread.id)
      : window.setTimeout(() => requestRename(thread), 0);
  const pluginItems = usePluginThreadActions(toThreadActionTarget(thread), {
    inline,
    requestRename: startRename,
  });
  const askAgent = async (text: string) => {
    try { await sdk.threads.send({ threadId: thread.id, mode: "auto", input: [{ type: "text", text, mentions: [] }] }); }
    catch (error) { showMutationErrorToast({ error, fallbackMessage: "Could not send the request" }); }
  };

  const pluginStep = pluginItems.find(
    ({ action, key }) => action.choices && key === compactStep,
  );
  if (isDrawer && pluginStep) {
    return (
      <PluginThreadActionItem
        action={pluginStep.action}
        drawerStep
        isDrawer
        onBack={() => onCompactStepChange?.("actions")}
        surface={surface}
      />
    );
  }

  if (isDrawer && compactStep === "project") {
    return (
      <ThreadProjectMoveMenu
        drawerStep
        isDrawer
        onBack={() => onCompactStepChange?.("actions")}
        surface={surface}
        thread={thread}
      />
    );
  }

  if (isDrawer && compactStep === "move") {
    return (
      <ThreadSectionMoveMenu
        drawerStep
        isDrawer
        onBack={() => onCompactStepChange?.("actions")}
        surface={surface}
        thread={thread}
      />
    );
  }

  return (
    <>
      {canTeleport && <ActionMenuItem surface={surface} icon="Cloud" disabled={teleport.isPending} onSelect={() => void startTeleport()}>Teleport to Cloud</ActionMenuItem>}
      {canTeleportLocalThread(thread) && <ActionMenuItem surface={surface} icon="Laptop" disabled={movingToLocal} onSelect={() => teleportLocal.mutate()}>{teleportLocalLabel(thread)}</ActionMenuItem>}
      {canReturnCloudWork(thread) && <ActionMenuItem surface={surface} icon="GitPullRequestArrow" onSelect={() => void askAgent(RETURN_PR_PROMPT)}>Open pull request</ActionMenuItem>}
      {responsiveActions.length > 0 ? (
        <>
          {responsiveActions.map((action) =>
            action.children && !isDrawer ? (
              <ActionSubmenu key={action.label} icon={action.icon} label={action.label} isDrawer={false} surface={surface}>
                {action.children.map((item) => (
                  <ActionMenuItem key={item.label} surface={surface} icon={item.icon} onSelect={() => void item.onSelect?.()}>
                    {item.label}
                  </ActionMenuItem>
                ))}
              </ActionSubmenu>
            ) : (
              (action.children ?? [action]).map((item) => (
                <ActionMenuItem
                  key={item.label}
                  surface={surface}
                  icon={item.icon}
                  onSelect={() => {
                    void item.onSelect?.();
                  }}
                >
                  {action.children ? `${action.label} ${item.label}` : item.label}
                </ActionMenuItem>
              ))
            ),
          )}
          {showSeparators ? <ActionMenuSeparator surface={surface} /> : null}
        </>
      ) : null}
      {onOpenInSplit ? (
        <>
          <ActionMenuItem
            surface={surface}
            icon="Columns2"
            onSelect={() => {
              onOpenInSplit();
            }}
          >
            Open in split
          </ActionMenuItem>
          {showSeparators ? <ActionMenuSeparator surface={surface} /> : null}
        </>
      ) : null}
      <ActionMenuItem
        surface={surface}
        icon="Copy"
        onSelect={() => {
          void copyToClipboardWithToast(threadName, {
            html: promptMentionClipboardHtml({
              kind: "thread",
              threadId: thread.id,
              projectId: thread.projectId,
              label: threadName,
            }),
            successMessage: "Thread copied",
            errorMessage: "Failed to copy thread",
          });
        }}
      >
        Copy thread
      </ActionMenuItem>
      <ActionMenuItem
        surface={surface}
        icon={isRead ? "Mail" : "MailOpen"}
        onSelect={() => {
          toggleRead(thread);
        }}
      >
        {isRead ? "Mark unread" : "Mark read"}
      </ActionMenuItem>
      <ActionMenuItem
        surface={surface}
        icon={isPinned ? "PinOff" : "Pin"}
        onSelect={() => {
          togglePin(thread);
        }}
      >
        {isPinned ? "Unpin" : "Pin"}
      </ActionMenuItem>
      <ThreadSectionMoveMenu
        isDrawer={isDrawer}
        onOpenDrawerStep={() => onCompactStepChange?.("move")}
        surface={surface}
        thread={thread}
      />
      <ThreadProjectMoveMenu
        isDrawer={isDrawer}
        onOpenDrawerStep={() => onCompactStepChange?.("project")}
        surface={surface}
        thread={thread}
      />
      <ActionMenuItem
        surface={surface}
        icon="Edit"
        onSelect={startRename}
      >
        Rename
      </ActionMenuItem>
      {pluginItems.length > 0 && showSeparators ? <ActionMenuSeparator surface={surface} /> : null}
      {pluginItems.map(({ action, key }) => (
        <PluginThreadActionItem
          key={key}
          action={action}
          isDrawer={isDrawer}
          onOpenDrawerStep={() => onCompactStepChange?.(key)}
          surface={surface}
        />
      ))}
      {showSeparators ? <ActionMenuSeparator surface={surface} /> : null}
      {isArchived && isMentionableHiddenThread(thread) ? null : (
        <ActionMenuItem
          surface={surface}
          icon={isArchived ? "ArchiveRestore" : "Archive"}
          onSelect={() => {
            if (isArchived) {
              unarchiveThread(thread);
              return;
            }
            archiveThreadAndChildren(thread);
          }}
        >
          {isArchived ? "Unarchive" : "Archive"}
        </ActionMenuItem>
      )}
      <ActionMenuItem
        surface={surface}
        icon="Trash2"
        variant="destructive"
        onSelect={() => {
          window.setTimeout(() => {
            requestDelete(thread);
          }, 0);
        }}
      >
        Delete
      </ActionMenuItem>
    </>
  );
}

function useThreadActionsMenuLifecycle(onOpenChange?: (open: boolean) => void) {
  const [compactStep, setCompactStep] =
    useState<ThreadActionsCompactStep>("actions");
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open) {
        setCompactStep("actions");
      }
      onOpenChange?.(open);
    },
    [onOpenChange],
  );

  return { compactStep, setCompactStep, handleOpenChange };
}

export function ThreadArchiveQuickAction({
  thread,
  className,
}: {
  thread: Thread;
  className?: string;
}) {
  const { archiveThreadAndChildren, unarchiveThread } = useThreadActions();
  const isArchived = thread.archivedAt != null;
  if (isArchived && isMentionableHiddenThread(thread)) {
    return null;
  }
  const label = isArchived ? "Unarchive" : "Archive";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn("rounded-md p-0", className)}
          aria-label={`${label} thread`}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (isArchived) {
              unarchiveThread(thread);
              return;
            }
            archiveThreadAndChildren(thread);
          }}
        >
          <Icon
            name={isArchived ? "ArchiveRestore" : "Archive"}
            className={COARSE_POINTER_ICON_SIZE_CLASS}
          />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

/** The menu clones its trigger. A plugin's trigger is a function instead. */
function PluginTrigger({
  render,
  ...props
}: PluginThreadActionsTriggerProps & {
  render: PluginThreadActionsMenuProps["trigger"];
}) {
  return render(props);
}

export function ThreadActionsMenu({
  thread,
  inline,
  onOpenInSplit,
  requestRename,
  responsiveActions,
  onOpenChange,
  trigger,
  triggerClassName,
  align = "end",
  ...contentProps
}: ThreadActionsMenuProps) {
  const { compactStep, setCompactStep, handleOpenChange } =
    useThreadActionsMenuLifecycle(onOpenChange);
  useShowsThreadMenu(thread.id);

  return (
    <DropdownMenu onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        {trigger ? <PluginTrigger render={trigger} /> : <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            "rounded-md p-0",
            "data-[state=open]:bg-state-active data-[state=open]:text-foreground",
            triggerClassName,
          )}
          aria-label="Thread actions"
          onClick={(event) => {
            event.stopPropagation();
          }}
        >
          <Icon
            name="MoreHorizontal"
            className={COARSE_POINTER_ICON_SIZE_CLASS}
          />
        </Button>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} {...contentProps}>
        <ThreadActionsMenuItems
          thread={thread}
          inline={inline}
          onOpenInSplit={onOpenInSplit}
          requestRename={requestRename}
          compactStep={compactStep}
          onCompactStepChange={setCompactStep}
          responsiveActions={responsiveActions}
          surface="dropdown"
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ThreadActionsContextMenu(props: ThreadActionsContextMenuProps) {
  const isCompactViewport = useIsCompactViewport();
  useShowsThreadMenu(props.thread.id);
  if (isCompactViewport) {
    return <ThreadActionsCompactLongPressMenu {...props} />;
  }
  return <ThreadActionsDesktopContextMenu {...props} />;
}

function ThreadActionsCompactLongPressMenu({
  children,
  disabled,
  inline,
  thread,
  onOpenInSplit,
  requestRename,
  onOpenChange,
}: ThreadActionsContextMenuProps) {
  const { compactStep, setCompactStep, handleOpenChange } =
    useThreadActionsMenuLifecycle(onOpenChange);

  return (
    <CompactLongPressMenu
      disabled={disabled}
      label="Thread actions"
      onOpenChange={handleOpenChange}
      items={
        <ThreadActionsMenuItems
          thread={thread}
          inline={inline}
          onOpenInSplit={onOpenInSplit}
          requestRename={requestRename}
          compactStep={compactStep}
          onCompactStepChange={setCompactStep}
          surface="dropdown"
        />
      }
    >
      {children}
    </CompactLongPressMenu>
  );
}

function ThreadActionsDesktopContextMenu({
  children,
  disabled,
  inline,
  thread,
  onCloseAutoFocus,
  onOpenInSplit,
  requestRename,
  onOpenChange,
}: ThreadActionsContextMenuProps) {
  const [open, setOpen] = useState(false);
  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [onOpenChange],
  );
  useEffect(() => {
    if (!open) return;
    if (disabled) return handleOpenChange(false);
    const closeOnSidebarScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(SIDEBAR_CONTENT_SELECTOR)) {
        handleOpenChange(false);
      }
    };
    window.addEventListener("scroll", closeOnSidebarScroll, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", closeOnSidebarScroll, { capture: true });
  }, [disabled, open, handleOpenChange]);

  return (
    <ContextMenu open={open} onOpenChange={handleOpenChange} modal={false}>
      <ContextMenuTrigger asChild disabled={disabled}>
        {children}
      </ContextMenuTrigger>
      {open ? (
        <ContextMenuContent
          aria-label="Thread actions"
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <ThreadActionsMenuItems
            thread={thread}
            inline={inline}
            onOpenInSplit={onOpenInSplit}
            requestRename={requestRename}
            surface="context"
          />
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
}
