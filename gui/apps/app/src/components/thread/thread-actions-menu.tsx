import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { isThreadRead } from "@cloudroom/client-core";
import { DIRECTOR_PLUGIN_ID, isMentionableHiddenThread, type Thread } from "@cloudroom/domain";
import type {
  PluginThreadActionEntry,
  PluginThreadActionsContextMenuProps,
  PluginThreadActionsMenuProps,
  PluginThreadActionsTriggerProps,
} from "@cloudroom/plugin-sdk";
import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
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
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { toThreadActionTarget, usePluginThreadActions, useShowsThreadMenu } from "@/components/plugin/plugin-thread-actions";
import { promptMentionClipboardHtml } from "@/components/promptbox/mentions/prompt-mention-clipboard";
import { ActionMenuItem, ActionMenuSeparator } from "@/components/ui/action-menu-items";
import { appToast } from "@/components/ui/app-toast";
import { CompactLongPressMenu } from "@/components/ui/compact-long-press-menu";
import { SIDEBAR_CONTENT_SELECTOR } from "@/components/ui/sidebar";
import { useTeleportDirection, useTeleportLocal, useTeleportThread } from "@/hooks/queries/cloudroom-queries";
import { useSidebarProjects } from "@/hooks/queries/sidebar-navigation-query";
import { showCloudSignIn, useCloudLocked } from "@/hooks/useCloudLocked";
import { openTeleportLogin } from "@/lib/cloud-reconnect";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import { showMutationErrorToast } from "@/lib/display/errors";
import { sdk } from "@/lib/net/sdk";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import { useThreadActions } from "./ThreadActionsProvider";
import { useThreadSectionMove } from "./ThreadSectionMoveProvider";

const CLOUD_TO_LOCAL_PROVIDERS = new Set(["codex", "pi", "uncensored", "cloudroom-agent", "claude-code", "acp-cursor", "acp-grok", "acp-opencode", "acp-antigravity"]);
const LOCAL_TO_CLOUD_PROVIDERS = new Set(["codex", "pi", "claude-code", "acp-grok", "acp-opencode", "acp-antigravity"]);
const PR_RETURN_PROMPT =
  "Commit all your work on this thread's branch, push the branch to origin, and open a pull request into the default branch with gh. Reply with the pull request link.";

/** Cursor goes to Local but can't come back to Cloud yet (ADR 0260), so each way to start that move says so first (#4395). */
export const CURSOR_ONE_WAY = "Cursor threads can't Teleport back to Cloud yet.";
export const oneWayToLocal = (thread: Pick<Thread, "providerId">) => thread.providerId === "acp-cursor";
export const teleportLocalLabel = (thread: Pick<Thread, "providerId">) =>
  oneWayToLocal(thread) ? "Teleport to Local (one way)" : "Teleport to Local";

export function canTeleportLocalThread(thread: Thread): boolean {
  return (
    thread.executionTarget === "cloud" &&
    !thread.parentThreadId &&
    thread.originPluginId !== DIRECTOR_PLUGIN_ID &&
    thread.archivedAt == null &&
    CLOUD_TO_LOCAL_PROVIDERS.has(thread.providerId) &&
    (!thread.teleport || thread.teleport.phase === "complete" || thread.teleport.phase === "cancelled" || thread.teleport.phase === "error")
  );
}

export function canTeleportThread(thread: Thread): boolean {
  return (
    thread.executionTarget !== "cloud" &&
    !thread.parentThreadId &&
    thread.originPluginId !== DIRECTOR_PLUGIN_ID &&
    thread.archivedAt == null &&
    LOCAL_TO_CLOUD_PROVIDERS.has(thread.providerId) &&
    (!thread.teleport || thread.teleport.phase === "cancelled" || thread.teleport.phase === "error")
  );
}

/** Each cloud thread works on its own branch; the user decides how the work comes back (docs/scopes/sandboxes.md). */
export function canReturnCloudWork(thread: Thread): boolean {
  return thread.executionTarget === "cloud" && !thread.parentThreadId && thread.archivedAt == null && thread.deletedAt == null;
}

export async function moveThreadToProject(threadId: string, project: { id: string; name: string }): Promise<boolean> {
  try {
    const res = await sdk.threads.move({ threadId, projectId: project.id });
    appToast.success(res.moved ? `Moved to ${project.name}` : `Moves to ${project.name} when this turn ends`);
    return res.moved;
  } catch (error) {
    showMutationErrorToast({ error, fallbackMessage: "Could not move the thread" });
    return false;
  }
}

export interface ThreadActionsMenuResponsiveAction {
  icon: IconName;
  label: string;
  onSelect?: () => void | Promise<void>;
  children?: readonly ThreadActionsMenuResponsiveAction[];
}

interface MenuBaseProps {
  thread: Thread;
  onOpenInSplit?: () => void;
  /** Items of the plugin whose thread list shows this menu. */
  inline?: PluginThreadActionsMenuProps["inline"];
  /** Renames in place instead of in our popup. */
  requestRename?: (threadId: string) => void;
}

type MenuSurface = "context" | "dropdown";
/** In the drawer, a submenu is a step of its own. A plugin item's step is its key. */
type DrawerStep = string;
interface SubmenuShellProps {
  drawerStep?: boolean;
  isDrawer: boolean;
  onBack?: () => void;
  onOpenDrawerStep?: () => void;
  surface: MenuSurface;
}

function SubmenuShell({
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
}: SubmenuShellProps & { children: ReactNode; disabled?: boolean; heading?: string; icon: IconName; label: string }) {
  if (isDrawer) {
    if (!drawerStep) {
      return (
        <DropdownMenuItem disabled={disabled} onSelect={(e) => { e.preventDefault(); onOpenDrawerStep?.(); }}>
          <Icon name={icon} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <Icon name="ChevronRight" className="ml-auto" aria-hidden="true" />
        </DropdownMenuItem>
      );
    }
    return (
      <>
        <DropdownMenuItem onSelect={(e) => { e.preventDefault(); onBack?.(); }}>
          <Icon name="ChevronLeft" aria-hidden="true" />
          Back
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{heading ?? label}</DropdownMenuLabel>
        {children}
      </>
    );
  }
  const [Sub, Trigger, Content] =
    surface === "context"
      ? [ContextMenuSub, ContextMenuSubTrigger, ContextMenuSubContent]
      : [DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent];
  return (
    <Sub>
      <Trigger disabled={disabled}>
        <Icon name={icon} aria-hidden="true" />
        {label}
      </Trigger>
      <Content className="max-h-[min(24rem,calc(100vh-2rem))] min-w-44 overflow-y-auto">{children}</Content>
    </Sub>
  );
}

function SectionMoveSubmenu({ thread, ...shell }: SubmenuShellProps & { thread: Thread }) {
  const sectionMove = useThreadSectionMove();
  if (!sectionMove || thread.parentThreadId !== null || thread.archivedAt !== null) return null;
  if (!sectionMove.destinations.some((d) => thread.pinnedAt !== null || thread.sectionId !== d.sectionId)) return null;
  const Item = shell.surface === "context" ? ContextMenuItem : DropdownMenuItem;
  return (
    <SubmenuShell label="Move to section" icon="MoveTo" {...shell}>
      {sectionMove.destinations.map((dest) => {
        const current = thread.pinnedAt === null && thread.sectionId === dest.sectionId;
        return (
          <Item
            key={dest.sectionId ?? "threads"}
            aria-current={current ? "true" : undefined}
            className="flex items-center justify-between gap-3"
            disabled={current}
            onSelect={() => sectionMove.moveThread(thread, dest.sectionId)}
          >
            <span className="min-w-0 flex-1 truncate">{dest.label}</span>
            {current ? <Icon name="Check" className="ml-auto" aria-hidden="true" /> : null}
          </Item>
        );
      })}
    </SubmenuShell>
  );
}

function ProjectMoveSubmenu({ thread, ...shell }: SubmenuShellProps & { thread: Thread }) {
  const targets = useSidebarProjects().filter((p) => p.id !== thread.projectId);
  if (thread.parentThreadId !== null || thread.archivedAt !== null || targets.length === 0) return null;
  const Item = shell.surface === "context" ? ContextMenuItem : DropdownMenuItem;
  return (
    <SubmenuShell label="Move to project" icon="MoveTo" {...shell}>
      {targets.map((proj) => (
        <Item key={proj.id} onSelect={() => void moveThreadToProject(thread.id, proj)}>
          <span className="min-w-0 flex-1 truncate">{proj.name}</span>
        </Item>
      ))}
    </SubmenuShell>
  );
}

function PluginActionRow({ action: { choices, detail, disabled, icon, label, run, variant }, ...shell }: SubmenuShellProps & Pick<PluginThreadActionEntry, "action">) {
  if (!choices) {
    return (
      <ActionMenuItem surface={shell.surface} icon={icon} variant={variant} disabled={disabled} onSelect={() => void run()}>
        <span className="min-w-0">
          {label}
          {detail ? <span className="block truncate text-muted-foreground">{detail}</span> : null}
        </span>
      </ActionMenuItem>
    );
  }
  const Item = shell.surface === "context" ? ContextMenuItem : DropdownMenuItem;
  return (
    <SubmenuShell disabled={disabled} heading={choices.heading} icon={icon} label={label} {...shell}>
      {choices.items.map((opt) => (
        <Item key={opt.id} aria-current={opt.selected ? "true" : undefined} disabled={opt.disabled} onSelect={() => void run(opt.id)}>
          {opt.icon ? <Icon name={opt.icon} aria-hidden="true" /> : null}
          <span className="min-w-0 flex-1 truncate">{opt.label}</span>
          {opt.selected ? <Icon name="Check" className="ml-auto" aria-hidden="true" /> : null}
        </Item>
      ))}
      {choices.hint ? <p className="max-w-60 px-2 py-1 text-xs text-muted-foreground">{choices.hint}</p> : null}
    </SubmenuShell>
  );
}

function MenuBody({
  thread,
  inline,
  onOpenInSplit,
  requestRename: inlineRename,
  compactStep = "actions",
  onCompactStepChange,
  responsiveActions = [],
  surface,
}: MenuBaseProps & { compactStep?: DrawerStep; onCompactStepChange?: (step: DrawerStep) => void; responsiveActions?: readonly ThreadActionsMenuResponsiveAction[]; surface: MenuSurface }) {
  const { archiveThreadAndChildren, requestDelete, requestRename, togglePin, toggleRead, unarchiveThread } = useThreadActions();
  const compact = useIsCompactViewport();
  const isDrawer = surface === "dropdown" && compact;
  const showDividers = !isDrawer;
  const read = isThreadRead(thread);
  const archived = thread.archivedAt != null;
  const pinned = thread.pinnedAt !== null;
  const title = getThreadDisplayTitle(thread);

  const cloudLocked = useCloudLocked();
  const teleportCloud = useTeleportThread(thread.id);
  const teleportLocal = useTeleportLocal(thread.id);
  const movingToLocal = useTeleportDirection(thread) === "local";

  const triggerRename = () => (inlineRename ? inlineRename(thread.id) : window.setTimeout(() => requestRename(thread), 0));
  const pluginEntries = usePluginThreadActions(toThreadActionTarget(thread), { inline, requestRename: triggerRename });

  if (isDrawer) {
    const goBack = () => onCompactStepChange?.("actions");
    const activePlugin = pluginEntries.find(({ action, key }) => action.choices && key === compactStep);
    if (activePlugin) return <PluginActionRow action={activePlugin.action} drawerStep isDrawer onBack={goBack} surface={surface} />;
    if (compactStep === "project") return <ProjectMoveSubmenu drawerStep isDrawer onBack={goBack} surface={surface} thread={thread} />;
    if (compactStep === "move") return <SectionMoveSubmenu drawerStep isDrawer onBack={goBack} surface={surface} thread={thread} />;
  }

  const startCloudTeleport = async () => {
    if (cloudLocked) return showCloudSignIn();
    try {
      await teleportCloud.mutateAsync("start");
    } catch (error) {
      if (!openTeleportLogin(error, thread.providerId)) showMutationErrorToast({ error, fallbackMessage: "Could not start Teleport" });
    }
  };

  const promptAgent = async (text: string) => {
    try {
      await sdk.threads.send({ threadId: thread.id, mode: "auto", input: [{ type: "text", text, mentions: [] }] });
    } catch (error) {
      showMutationErrorToast({ error, fallbackMessage: "Could not send the request" });
    }
  };

  return (
    <>
      {canTeleportThread(thread) ? (
        <ActionMenuItem surface={surface} icon="Cloud" disabled={teleportCloud.isPending} onSelect={() => void startCloudTeleport()}>
          Teleport to Cloud
        </ActionMenuItem>
      ) : null}
      {canTeleportLocalThread(thread) ? (
        <ActionMenuItem surface={surface} icon="Laptop" disabled={movingToLocal} onSelect={() => teleportLocal.mutate()}>
          {teleportLocalLabel(thread)}
        </ActionMenuItem>
      ) : null}
      {canReturnCloudWork(thread) ? (
        <ActionMenuItem surface={surface} icon="GitPullRequestArrow" onSelect={() => void promptAgent(PR_RETURN_PROMPT)}>
          Open pull request
        </ActionMenuItem>
      ) : null}
      {responsiveActions.length > 0 ? (
        <>
          {responsiveActions.map((act) =>
            act.children && !isDrawer ? (
              <SubmenuShell key={act.label} icon={act.icon} label={act.label} isDrawer={false} surface={surface}>
                {act.children.map((child) => (
                  <ActionMenuItem key={child.label} surface={surface} icon={child.icon} onSelect={() => void child.onSelect?.()}>
                    {child.label}
                  </ActionMenuItem>
                ))}
              </SubmenuShell>
            ) : (
              (act.children ?? [act]).map((item) => (
                <ActionMenuItem key={item.label} surface={surface} icon={item.icon} onSelect={() => void item.onSelect?.()}>
                  {act.children ? `${act.label} ${item.label}` : item.label}
                </ActionMenuItem>
              ))
            ),
          )}
          {showDividers ? <ActionMenuSeparator surface={surface} /> : null}
        </>
      ) : null}
      {onOpenInSplit ? (
        <>
          <ActionMenuItem surface={surface} icon="Columns2" onSelect={onOpenInSplit}>Open in split</ActionMenuItem>
          {showDividers ? <ActionMenuSeparator surface={surface} /> : null}
        </>
      ) : null}
      <ActionMenuItem
        surface={surface}
        icon="Copy"
        onSelect={() =>
          void copyToClipboardWithToast(title, {
            html: promptMentionClipboardHtml({ kind: "thread", threadId: thread.id, projectId: thread.projectId, label: title }),
            successMessage: "Thread copied",
            errorMessage: "Failed to copy thread",
          })
        }
      >
        Copy thread
      </ActionMenuItem>
      <ActionMenuItem surface={surface} icon={read ? "Mail" : "MailOpen"} onSelect={() => toggleRead(thread)}>
        {read ? "Mark unread" : "Mark read"}
      </ActionMenuItem>
      <ActionMenuItem surface={surface} icon={pinned ? "PinOff" : "Pin"} onSelect={() => togglePin(thread)}>
        {pinned ? "Unpin" : "Pin"}
      </ActionMenuItem>
      <SectionMoveSubmenu isDrawer={isDrawer} onOpenDrawerStep={() => onCompactStepChange?.("move")} surface={surface} thread={thread} />
      <ProjectMoveSubmenu isDrawer={isDrawer} onOpenDrawerStep={() => onCompactStepChange?.("project")} surface={surface} thread={thread} />
      <ActionMenuItem surface={surface} icon="Edit" onSelect={triggerRename}>Rename</ActionMenuItem>
      {pluginEntries.length > 0 && showDividers ? <ActionMenuSeparator surface={surface} /> : null}
      {pluginEntries.map(({ action, key }) => (
        <PluginActionRow key={key} action={action} isDrawer={isDrawer} onOpenDrawerStep={() => onCompactStepChange?.(key)} surface={surface} />
      ))}
      {showDividers ? <ActionMenuSeparator surface={surface} /> : null}
      {!(archived && isMentionableHiddenThread(thread)) ? (
        <ActionMenuItem
          surface={surface}
          icon={archived ? "ArchiveRestore" : "Archive"}
          onSelect={() => (archived ? unarchiveThread(thread) : archiveThreadAndChildren(thread))}
        >
          {archived ? "Unarchive" : "Archive"}
        </ActionMenuItem>
      ) : null}
      <ActionMenuItem surface={surface} icon="Trash2" variant="destructive" onSelect={() => window.setTimeout(() => requestDelete(thread), 0)}>
        Delete
      </ActionMenuItem>
    </>
  );
}

function useMenuDrawerState(onOpenChange?: (open: boolean) => void) {
  const [step, setStep] = useState<DrawerStep>("actions");
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open) setStep("actions");
      onOpenChange?.(open);
    },
    [onOpenChange],
  );
  return { step, setStep, handleOpenChange };
}

export function ThreadArchiveQuickAction({ thread, className }: { thread: Thread; className?: string }) {
  const { archiveThreadAndChildren, unarchiveThread } = useThreadActions();
  const archived = thread.archivedAt != null;
  if (archived && isMentionableHiddenThread(thread)) return null;
  const label = archived ? "Unarchive" : "Archive";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn("rounded-md p-0", className)}
          aria-label={`${label} thread`}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (archived) unarchiveThread(thread);
            else archiveThreadAndChildren(thread);
          }}
        >
          <Icon name={archived ? "ArchiveRestore" : "Archive"} className={COARSE_POINTER_ICON_SIZE_CLASS} />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

/** The menu clones its trigger. A plugin's trigger is a function instead. */
function RenderPluginTrigger({ render, ...props }: PluginThreadActionsTriggerProps & { render: PluginThreadActionsMenuProps["trigger"] }) {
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
}: MenuBaseProps &
  Partial<Omit<PluginThreadActionsMenuProps, "thread">> & {
    triggerClassName?: string;
    responsiveActions?: readonly ThreadActionsMenuResponsiveAction[];
  }) {
  const { step, setStep, handleOpenChange } = useMenuDrawerState(onOpenChange);
  useShowsThreadMenu(thread.id);

  return (
    <DropdownMenu onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        {trigger ? (
          <RenderPluginTrigger render={trigger} />
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Thread actions"
            className={cn("rounded-md p-0 data-[state=open]:bg-state-active data-[state=open]:text-foreground", triggerClassName)}
            onClick={(e) => e.stopPropagation()}
          >
            <Icon name="MoreHorizontal" className={COARSE_POINTER_ICON_SIZE_CLASS} />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} {...contentProps}>
        <MenuBody
          thread={thread}
          inline={inline}
          onOpenInSplit={onOpenInSplit}
          requestRename={requestRename}
          compactStep={step}
          onCompactStepChange={setStep}
          responsiveActions={responsiveActions}
          surface="dropdown"
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type ContextMenuProps = MenuBaseProps & Omit<PluginThreadActionsContextMenuProps, "thread" | "dragging">;

function DesktopThreadContextMenu({ children, disabled, onCloseAutoFocus, onOpenChange, ...menuProps }: ContextMenuProps) {
  const [open, setOpen] = useState(false);
  const wasOpenRef = useRef(false);
  if (disabled && open) setOpen(false);
  const toggleOpen = useCallback(
    (next: boolean) => {
      setOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  useEffect(() => {
    const isOpen = open && !disabled;
    if (disabled && wasOpenRef.current) onOpenChange?.(false);
    wasOpenRef.current = isOpen;
    if (!isOpen) return;
    const onScroll = (e: Event) => {
      if (e.target instanceof Element && e.target.closest(SIDEBAR_CONTENT_SELECTOR)) toggleOpen(false);
    };
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", onScroll, { capture: true });
  }, [disabled, onOpenChange, open, toggleOpen]);

  return (
    <ContextMenu open={open && !disabled} onOpenChange={toggleOpen} modal={false}>
      <ContextMenuTrigger asChild disabled={disabled}>{children}</ContextMenuTrigger>
      {open && !disabled ? (
        <ContextMenuContent aria-label="Thread actions" onCloseAutoFocus={onCloseAutoFocus}>
          <MenuBody {...menuProps} surface="context" />
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
}

function CompactThreadContextMenu({ children, disabled, onOpenChange, onCloseAutoFocus: _, ...menuProps }: ContextMenuProps) {
  const { step, setStep, handleOpenChange } = useMenuDrawerState(onOpenChange);
  return (
    <CompactLongPressMenu
      disabled={disabled}
      label="Thread actions"
      onOpenChange={handleOpenChange}
      items={<MenuBody {...menuProps} compactStep={step} onCompactStepChange={setStep} surface="dropdown" />}
    >
      {children}
    </CompactLongPressMenu>
  );
}

export function ThreadActionsContextMenu(props: ContextMenuProps) {
  const compact = useIsCompactViewport();
  useShowsThreadMenu(props.thread.id);
  return compact ? <CompactThreadContextMenu {...props} /> : <DesktopThreadContextMenu {...props} />;
}
