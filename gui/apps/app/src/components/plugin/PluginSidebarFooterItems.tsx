import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link, useNavigate } from "react-router";
import type { ExperimentalSidebarFooterCommandKind } from "@cloudroom/plugin-sdk/internal/plugin-app-collector";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@cloudroom/shared-ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  SIDEBAR_FOOTER_MORE_ID,
  useSidebarFooterPreferences,
  type BuiltinFooterId,
  type FooterItem,
} from "@/components/sidebar/sidebarFooterPreferences";
import { SIDEBAR_FOOTER_ACTION_CLASS } from "@/components/sidebar/sidebarRowClasses";
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar.js";
import {
  usePluginSlots,
  type PluginSidebarFooterItemSlot,
} from "@/lib/plugins/slots";
import {
  getPluginConfigurationRoutePath,
  getSettingsRoutePath,
} from "@cloudroom/client-core";
import { PluginIcon, pluginIconName } from "./PluginIcon";
import { PluginSlotMount } from "./PluginSlotMount";
import {
  createPluginRemountKey,
  invokePluginCallbackSafely,
} from "./plugin-runtime-helpers";

/** How long a hovered disclosure stays mounted hidden after the pointer leaves. */
const DISCLOSURE_WARM_DURATION_MS = 30_000;

function disclosureDomId(slot: PluginSidebarFooterItemSlot): string {
  return `plugin-sidebar-footer-disclosure-${slot.pluginId}-${slot.id}-${slot.generation}`;
}

function triggerDomId(slot: PluginSidebarFooterItemSlot): string {
  return `plugin-sidebar-footer-trigger-${slot.pluginId}-${slot.id}-${slot.generation}`;
}

function footerButtonTestId(slot: PluginSidebarFooterItemSlot): string {
  const prefix =
    slot.source === "sidebarFooterAction"
      ? "plugin-sidebar-footer-action"
      : "plugin-sidebar-footer-item";
  return `${prefix}-${slot.pluginId}-${slot.id}`;
}

export interface BuiltinFooterAction {
  id: BuiltinFooterId;
  onActivate(): void;
  href?: string;
  ariaLabel?: string;
  ariaKeyShortcuts?: string;
}

export function usePluginSidebarFooterDisclosure() {
  const { sidebarFooterItems } = usePluginSlots();
  const disclosureSlots = useMemo(
    () => sidebarFooterItems.filter((entry) => entry.kind === "disclosure"),
    [sidebarFooterItems],
  );

  const [openKey, setOpenKey] = useState<string | null>(null);
  const [preheatedKey, setPreheatedKey] = useState<string | null>(null);
  const [focusReturnKey, setFocusReturnKey] = useState<string | null>(null);
  const coolDownTimerRef = useRef<number | null>(null);
  const lastSequenceRef = useRef(0);

  const findDisclosureByKey = useCallback(
    (targetKey: string | null): PluginSidebarFooterItemSlot | null => {
      if (targetKey === null) return null;
      return (
        disclosureSlots.find(
          (entry) => createPluginRemountKey(entry) === targetKey,
        ) ?? null
      );
    },
    [disclosureSlots],
  );

  const activeItem = useMemo(
    () => findDisclosureByKey(openKey),
    [findDisclosureByKey, openKey],
  );
  const warmItem = useMemo(
    () => findDisclosureByKey(preheatedKey),
    [findDisclosureByKey, preheatedKey],
  );
  const focusReturnItem = useMemo(
    () => findDisclosureByKey(focusReturnKey),
    [findDisclosureByKey, focusReturnKey],
  );

  const cancelCoolDown = useCallback(() => {
    if (coolDownTimerRef.current !== null) {
      window.clearTimeout(coolDownTimerRef.current);
      coolDownTimerRef.current = null;
    }
  }, []);

  useEffect(() => cancelCoolDown, [cancelCoolDown]);

  const handleWarm = useCallback(
    (itemKey: string, warm: boolean) => {
      cancelCoolDown();
      if (warm) {
        setPreheatedKey(itemKey);
        return;
      }
      coolDownTimerRef.current = window.setTimeout(() => {
        coolDownTimerRef.current = null;
        setPreheatedKey((prev) => (prev === itemKey ? null : prev));
      }, DISCLOSURE_WARM_DURATION_MS);
    },
    [cancelCoolDown],
  );

  const handleCommand = useCallback(
    (
      itemKey: string,
      command: ExperimentalSidebarFooterCommandKind,
      sequence?: number,
    ) => {
      if (sequence !== undefined) {
        if (sequence <= lastSequenceRef.current) return;
        lastSequenceRef.current = sequence;
      }

      const closingCurrent =
        openKey === itemKey && (command === "close" || command === "toggle");
      setFocusReturnKey(closingCurrent ? itemKey : null);
      setOpenKey((current) => {
        if (command === "open") return itemKey;
        if (command === "close") return current === itemKey ? null : current;
        return current === itemKey ? null : itemKey;
      });
    },
    [openKey],
  );

  const dismiss = useCallback(() => {
    if (activeItem !== null) {
      setFocusReturnKey(createPluginRemountKey(activeItem));
    }
    setOpenKey(null);
  }, [activeItem]);

  useLayoutEffect(() => {
    if (focusReturnItem === null || activeItem !== null) return;
    const focusTarget =
      document.getElementById(triggerDomId(focusReturnItem)) ??
      document.getElementById(SIDEBAR_FOOTER_MORE_ID);
    focusTarget?.focus({ preventScroll: true });
  }, [activeItem, focusReturnItem]);

  useEffect(() => {
    if (activeItem === null) return;
    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismiss();
    };
    window.addEventListener("keydown", handleCaptureKeyDown, true);
    return () =>
      window.removeEventListener("keydown", handleCaptureKeyDown, true);
  }, [activeItem, dismiss]);

  return {
    activeItem,
    activeKey: activeItem === null ? null : openKey,
    warmItem,
    dismiss,
    handleCommand,
    handleWarm,
  };
}

export function PluginSidebarFooterDisclosure({
  item: activeItem,
  warmItem = null,
  onDismiss,
}: {
  item: PluginSidebarFooterItemSlot | null;
  warmItem?: PluginSidebarFooterItemSlot | null;
  onDismiss: () => void;
}) {
  const renderedSlot = activeItem ?? warmItem;
  const innerRef = useRef<HTMLDivElement | null>(null);
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    const node = innerRef.current;
    if (!node) return;
    const syncHeight = () => {
      setMeasuredHeight(node.getBoundingClientRect().height);
    };
    syncHeight();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncHeight);
    observer.observe(node);
    return () => observer.disconnect();
  }, [renderedSlot]);

  if (renderedSlot === null || renderedSlot.kind !== "disclosure") {
    return null;
  }

  const DisclosureBody = renderedSlot.component;
  const isHiddenPreheat = activeItem === null;

  return (
    <section
      id={disclosureDomId(renderedSlot)}
      aria-label={renderedSlot.label}
      data-testid={`plugin-sidebar-footer-disclosure-${renderedSlot.pluginId}-${renderedSlot.id}`}
      className={cn(
        "absolute bottom-full left-2 z-[70] w-[calc(100%-1rem)] overflow-hidden rounded-lg border border-sidebar-border bg-sidebar shadow-xl transition-[height] duration-200 ease-out motion-reduce:transition-none",
        isHiddenPreheat && "invisible pointer-events-none",
      )}
      style={{ height: measuredHeight ?? undefined }}
    >
      <div ref={innerRef} className="max-h-[calc(100dvh-8rem)] overflow-auto">
        <PluginSlotMount
          pluginId={renderedSlot.pluginId}
          slotKind="experimental_sidebarFooter"
          slotId={renderedSlot.id}
        >
          <DisclosureBody dismiss={onDismiss} />
        </PluginSlotMount>
      </div>
    </section>
  );
}

function FooterSlotCommandBridge({
  slot,
  onDisclosureCommand,
}: {
  slot: PluginSidebarFooterItemSlot;
  onDisclosureCommand: (
    itemKey: string,
    command: ExperimentalSidebarFooterCommandKind,
    sequence?: number,
  ) => void;
}) {
  const runtimeState = useSyncExternalStore(
    slot.runtime.subscribe,
    slot.runtime.getSnapshot,
    slot.runtime.getSnapshot,
  );
  const pendingCommand = runtimeState.command;

  useEffect(() => {
    if (pendingCommand === null || slot.kind !== "disclosure") return;
    onDisclosureCommand(
      createPluginRemountKey(slot),
      pendingCommand.kind,
      pendingCommand.sequence,
    );
    slot.runtime.acknowledgeCommand(pendingCommand.sequence);
  }, [onDisclosureCommand, pendingCommand, slot]);

  return null;
}

function FooterSlotAlertBadge({ slot }: { slot: PluginSidebarFooterItemSlot }) {
  const snapshot = useSyncExternalStore(
    slot.runtime.subscribe,
    slot.runtime.getSnapshot,
    slot.runtime.getSnapshot,
  );
  if (snapshot.alert === null) return null;

  return (
    <>
      <span
        aria-hidden="true"
        data-footer-alert=""
        className="pointer-events-none absolute right-0.5 top-0.5 size-2.5 rounded-full bg-destructive ring-2 ring-sidebar"
      />
      <span role="status" className="sr-only">
        {snapshot.alert}
      </span>
    </>
  );
}

export function FooterItemIcon({ item }: { item: FooterItem }) {
  const usePluginBranding =
    item.kind === "plugin" && item.slot.source === "sidebarFooterAction";

  return (
    <>
      {usePluginBranding ? (
        <PluginIcon pluginId={item.slot.pluginId} icon={item.icon} />
      ) : (
        <Icon
          name={pluginIconName(item.icon)}
          className="size-4 shrink-0"
          aria-hidden="true"
        />
      )}
      {item.kind === "plugin" ? (
        <FooterSlotAlertBadge slot={item.slot} />
      ) : null}
    </>
  );
}

function VisibleFooterButton({
  item,
  builtinAction,
  isActive,
  onActivate,
  onDisclosureWarm,
  onHide,
  onCustomize,
  onNavigate,
}: {
  item: FooterItem;
  builtinAction: BuiltinFooterAction | undefined;
  isActive: boolean;
  onActivate: (item: FooterItem) => void;
  onDisclosureWarm?: (itemKey: string, warm: boolean) => void;
  onHide: (key: string) => void;
  onCustomize: () => void;
  onNavigate?: () => void;
}) {
  const label = builtinAction?.ariaLabel ?? item.label;
  const isDisclosure =
    item.kind === "plugin" && item.slot.kind === "disclosure";
  const disclosureProps = isDisclosure
    ? {
        "aria-expanded": isActive,
        "aria-controls": disclosureDomId(item.slot),
        onPointerEnter: () =>
          onDisclosureWarm?.(createPluginRemountKey(item.slot), true),
        onPointerLeave: () =>
          onDisclosureWarm?.(createPluginRemountKey(item.slot), false),
      }
    : {};

  const innerContent = (
    <>
      <FooterItemIcon item={item} />
      <span className="sr-only">{item.label}</span>
    </>
  );

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <SidebarMenuItem className="min-w-0" data-footer-item={item.key}>
          <SidebarMenuButton
            asChild={builtinAction?.href !== undefined}
            id={
              item.kind === "plugin"
                ? triggerDomId(item.slot)
                : `sidebar-footer-${item.id}`
            }
            aria-label={label}
            aria-keyshortcuts={builtinAction?.ariaKeyShortcuts}
            tooltip={{ children: label, hidden: false, side: "top" }}
            className={cn(
              SIDEBAR_FOOTER_ACTION_CLASS,
              "relative",
              isActive &&
                "bg-sidebar-accent text-sidebar-accent-foreground [&>[data-icon-root]]:opacity-100",
            )}
            data-testid={
              item.kind === "plugin" ? footerButtonTestId(item.slot) : undefined
            }
            {...disclosureProps}
            onClick={
              builtinAction?.href === undefined
                ? () => onActivate(item)
                : undefined
            }
          >
            {builtinAction?.href !== undefined ? (
              <Link to={builtinAction.href} onClick={onNavigate}>
                {innerContent}
              </Link>
            ) : (
              innerContent
            )}
          </SidebarMenuButton>
        </SidebarMenuItem>
      </ContextMenuTrigger>
      <ContextMenuContent
        onPointerUpCapture={(event) => {
          if (event.button !== 0) event.preventDefault();
        }}
      >
        <ContextMenuItem onSelect={() => onHide(item.key)}>
          <Icon name="EyeOff" />
          Hide
        </ContextMenuItem>
        <ContextMenuItem onSelect={onCustomize}>
          Customize footer
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export function PluginSidebarFooterItems({
  activeDisclosureKey,
  onDisclosureCommand,
  onDisclosureWarm,
  onNavigate,
  builtInActions = [],
}: {
  activeDisclosureKey: string | null;
  onDisclosureCommand: (
    itemKey: string,
    command: ExperimentalSidebarFooterCommandKind,
    sequence?: number,
  ) => void;
  onDisclosureWarm?: (itemKey: string, warm: boolean) => void;
  onNavigate?: () => void;
  builtInActions?: readonly BuiltinFooterAction[];
}) {
  const navigate = useNavigate();
  const prefs = useSidebarFooterPreferences();
  const priorHiddenRef = useRef(prefs.hidden);

  const builtinById = useMemo(
    () => new Map(builtInActions.map((action) => [action.id, action])),
    [builtInActions],
  );
  const eligibleItems = useMemo(
    () =>
      prefs.items.filter(
        (entry) => entry.kind === "plugin" || builtinById.has(entry.id),
      ),
    [builtinById, prefs.items],
  );

  const hiddenSet = useMemo(() => new Set(prefs.hidden), [prefs.hidden]);
  const visibleItems = useMemo(
    () => eligibleItems.filter((entry) => !hiddenSet.has(entry.key)),
    [eligibleItems, hiddenSet],
  );
  const overflowItems = useMemo(
    () => eligibleItems.filter((entry) => hiddenSet.has(entry.key)),
    [eligibleItems, hiddenSet],
  );

  useEffect(() => {
    const previouslyHidden = new Set(priorHiddenRef.current);
    for (const entry of eligibleItems) {
      if (
        entry.kind === "plugin" &&
        entry.slot.kind === "disclosure" &&
        hiddenSet.has(entry.key) &&
        !previouslyHidden.has(entry.key)
      ) {
        onDisclosureCommand(createPluginRemountKey(entry.slot), "close");
      }
    }
    priorHiddenRef.current = prefs.hidden;
  }, [eligibleItems, hiddenSet, onDisclosureCommand, prefs.hidden]);

  const handleActivate = useCallback(
    (entry: FooterItem) => {
      if (entry.kind === "builtin") {
        builtinById.get(entry.id)?.onActivate();
        return;
      }

      const slot = entry.slot;
      if (slot.kind === "disclosure") {
        onDisclosureCommand(createPluginRemountKey(slot), "toggle");
        return;
      }

      onNavigate?.();
      const slotLabel =
        slot.source === "sidebarFooterAction"
          ? "sidebarFooterAction"
          : "experimental_sidebarFooter item";
      invokePluginCallbackSafely({
        pluginId: slot.pluginId,
        slotLabel,
        itemId: slot.id,
        execute: () =>
          slot.onActivate({
            openPluginDetails: () => {
              void navigate(
                getPluginConfigurationRoutePath({ pluginId: slot.pluginId }),
              );
            },
          }),
      });
    },
    [builtinById, navigate, onDisclosureCommand, onNavigate],
  );

  const openCustomizePage = useCallback(() => {
    onNavigate?.();
    void navigate(getSettingsRoutePath("appearance"));
  }, [navigate, onNavigate]);

  const hideFooterItem = useCallback(
    (key: string) => {
      prefs.setVisible(key, false);
    },
    [prefs],
  );

  return (
    <>
      {eligibleItems.map((entry) =>
        entry.kind === "plugin" ? (
          <FooterSlotCommandBridge
            key={createPluginRemountKey(entry.slot)}
            slot={entry.slot}
            onDisclosureCommand={onDisclosureCommand}
          />
        ) : null,
      )}
      {visibleItems.map((entry) => {
        const builtin =
          entry.kind === "builtin" ? builtinById.get(entry.id) : undefined;
        const isActive =
          entry.kind === "plugin" &&
          createPluginRemountKey(entry.slot) === activeDisclosureKey;
        return (
          <VisibleFooterButton
            key={entry.key}
            item={entry}
            builtinAction={builtin}
            isActive={isActive}
            onActivate={handleActivate}
            onDisclosureWarm={onDisclosureWarm}
            onHide={hideFooterItem}
            onCustomize={openCustomizePage}
            onNavigate={onNavigate}
          />
        );
      })}
      {overflowItems.length > 0 ? (
        <SidebarMenuItem className="min-w-0">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <SidebarMenuButton
                id={SIDEBAR_FOOTER_MORE_ID}
                aria-label="More footer actions"
                tooltip={{ children: "More", hidden: false, side: "top" }}
                className={SIDEBAR_FOOTER_ACTION_CLASS}
              >
                <Icon name="MoreHorizontal" />
                <span className="sr-only">More</span>
              </SidebarMenuButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side="top"
              align="start"
              mobileTitle="More footer actions"
            >
              {overflowItems.map((entry) => (
                <DropdownMenuItem
                  key={entry.key}
                  onSelect={() => handleActivate(entry)}
                >
                  <FooterItemIcon item={entry} />
                  {entry.label}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={openCustomizePage}>
                Customize footer
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SidebarMenuItem>
      ) : null}
    </>
  );
}
