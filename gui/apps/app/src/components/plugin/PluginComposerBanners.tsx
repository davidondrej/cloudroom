import type { ReactNode } from "react";
import type { ComposerView } from "@cloudroom/plugin-sdk";
import { PromptStackCard } from "@/components/promptbox/banner/PromptStackCard";
import { useResolvedComposerBanners } from "./composer-slot-hooks";
import { PluginSlotMount } from "./PluginSlotMount";
import {
  composerScopeIdentity,
  PluginComposerViewProvider,
  useOptionalPluginComposerView,
} from "./plugin-composer-host";

function MountedComposerBanners({
  ownerPlacement,
  children,
}: {
  ownerPlacement: "before" | "after";
  children?: ReactNode;
}) {
  const currentView = useOptionalPluginComposerView();
  const contributions = useResolvedComposerBanners(
    currentView?.scope.kind ?? null,
  );
  const scopeTag = currentView
    ? composerScopeIdentity(currentView.scope)
    : "unbound";

  const renderedBanners = contributions.map(
    ({ key, pluginId, customizationId, banner }) => {
      const BannerBody = banner.component;
      return (
        <PluginSlotMount
          key={`${key}/${scopeTag}`}
          pluginId={pluginId}
          slotKind="composerBanner"
          slotId={`${customizationId}/${banner.id}`}
          crashFallback={<></>}
        >
          {banner.chrome === "bare" ? (
            <BannerBody />
          ) : (
            <PromptStackCard ariaLabel={pluginId} className="empty:hidden">
              <BannerBody />
            </PromptStackCard>
          )}
        </PluginSlotMount>
      );
    },
  );

  return (
    <>
      {ownerPlacement === "before" ? children : null}
      {renderedBanners}
      {ownerPlacement === "after" ? children : null}
    </>
  );
}

export function ComposerBannersSlot({
  view,
  children,
  ownerPlacement = "after",
}: {
  view?: ComposerView;
  children?: ReactNode;
  ownerPlacement?: "before" | "after";
}) {
  const rows = (
    <MountedComposerBanners ownerPlacement={ownerPlacement}>
      {children}
    </MountedComposerBanners>
  );

  if (view === undefined) return rows;
  return (
    <PluginComposerViewProvider value={view}>{rows}</PluginComposerViewProvider>
  );
}
