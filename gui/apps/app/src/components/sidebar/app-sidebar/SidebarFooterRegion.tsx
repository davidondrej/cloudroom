import { useCallback } from "react";
import { useNavigate } from "react-router";
import { setSidebarCards } from "@cloudroom/shared-ui/lib/sidebar-cards";
import { OptionalLazy } from "@/components/AppErrorBoundary";
import { useAppCommandShortcut } from "@/components/commands/AppCommandProvider";
import {
  PluginSidebarFooterDisclosure,
  PluginSidebarFooterItems,
  usePluginSidebarFooterDisclosure,
} from "@/components/plugin/PluginSidebarFooterItems";
import { OverflowFade } from "@/components/ui/overflow-fade.js";
import { SidebarFooter, SidebarMenu } from "@/components/ui/sidebar.js";
import { SidebarPluginAttentionGlyph } from "../SidebarPluginAttentionGlyph";
import { SIDEBAR_FOOTER_ACTION_CLASS } from "../sidebarRowClasses";
import {
  LazyCloudCapacityChip,
  LazyCloudQueueChip,
  LazyMacAccessChip,
  LazyPlanCard,
  LazySidebarArchived,
  LazySidebarUpdatesBadge,
} from "./lazy-components";

export interface SidebarFooterRegionProps {
  compactCustomizeActive: boolean;
  isCompactViewport: boolean;
  isHiddenHostedBody: boolean;
  settingsRoutePath: string;
  closeOnMobile: () => void;
}

function FooterStatusChips({
  isCompactViewport,
  isHiddenHostedBody,
  onNavigate,
}: {
  isCompactViewport: boolean;
  isHiddenHostedBody: boolean;
  onNavigate: () => void;
}) {
  return (
    <>
      <SidebarPluginAttentionGlyph
        className={SIDEBAR_FOOTER_ACTION_CLASS}
        onNavigate={onNavigate}
      />
      {/* Mac-only on a phone: updating the Mac's tools and its computer access happen at the Mac. */}
      {!isCompactViewport ? (
        <OptionalLazy>
          <LazySidebarUpdatesBadge onNavigate={onNavigate} />
        </OptionalLazy>
      ) : null}
      <OptionalLazy>
        <LazyCloudQueueChip />
        <LazyCloudCapacityChip />
      </OptionalLazy>
      {!isCompactViewport ? (
        <OptionalLazy>
          <LazyMacAccessChip hidden={isHiddenHostedBody} />
        </OptionalLazy>
      ) : null}
    </>
  );
}

export function SidebarFooterRegion({
  compactCustomizeActive,
  isCompactViewport,
  isHiddenHostedBody,
  settingsRoutePath,
  closeOnMobile,
}: SidebarFooterRegionProps) {
  const navigate = useNavigate();
  const settingsHint = useAppCommandShortcut("settings.open");
  const disclosure = usePluginSidebarFooterDisclosure();

  const registerCardsHost = useCallback(
    (node: HTMLDivElement | null) =>
      setSidebarCards(node ? { element: node, close: closeOnMobile } : null),
    [closeOnMobile],
  );

  const builtInFooterActions = [
    {
      id: "settings" as const,
      href: settingsRoutePath,
      ariaLabel: settingsHint ? `Settings (${settingsHint.label})` : "Settings",
      ariaKeyShortcuts: settingsHint?.ariaKeyshortcuts,
      onActivate: () => {
        closeOnMobile();
        void navigate(settingsRoutePath);
      },
    },
  ];

  return (
    <SidebarFooter className="relative min-h-0">
      <OverflowFade placement="above" tone="sidebar" size="sm" />
      <PluginSidebarFooterDisclosure
        item={disclosure.activeItem}
        warmItem={disclosure.warmItem}
        onDismiss={disclosure.dismiss}
      />
      <div ref={registerCardsHost} className="empty:hidden" />
      <OptionalLazy>
        <LazyPlanCard />
      </OptionalLazy>
      {!compactCustomizeActive ? (
        <OptionalLazy>
          <LazySidebarArchived
            cardOpen={disclosure.activeKey !== null}
            onCloseCard={disclosure.dismiss}
            onNavigate={closeOnMobile}
          />
        </OptionalLazy>
      ) : null}
      <SidebarMenu className="flex-row flex-wrap-reverse items-center gap-1">
        <PluginSidebarFooterItems
          activeDisclosureKey={disclosure.activeKey}
          onDisclosureCommand={disclosure.handleCommand}
          onDisclosureWarm={disclosure.handleWarm}
          onNavigate={closeOnMobile}
          builtInActions={builtInFooterActions}
        />
        <li aria-hidden="true" className="min-w-0 flex-1" />
        <FooterStatusChips
          isCompactViewport={isCompactViewport}
          isHiddenHostedBody={isHiddenHostedBody}
          onNavigate={closeOnMobile}
        />
      </SidebarMenu>
    </SidebarFooter>
  );
}
