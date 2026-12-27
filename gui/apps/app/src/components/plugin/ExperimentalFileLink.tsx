import {
  lazy,
  Suspense,
  useCallback,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type {
  ExperimentalFileLinkProps,
  ExperimentalFileOpenOptions,
} from "@cloudroom/plugin-sdk";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@cloudroom/shared-ui/context-menu";
import { RouteAnchor } from "@/components/ui/app-route-anchor";
import { useAppNavigationHost } from "@/lib/shell/navigation";
import { normalizeExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk/internal/file-navigation-validation";

const LazyContextMenuBody = lazy(async () => {
  const mod = await import("./ExperimentalFileLinkMenu");
  return { default: mod.ExperimentalFileLinkMenu };
});

function shouldInterceptClick(
  event: ReactMouseEvent<HTMLAnchorElement>,
): boolean {
  const hasModifier =
    event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !hasModifier &&
    !event.currentTarget.hasAttribute("download")
  );
}

function InteractiveFileLink({
  intent,
  onClick,
  anchorProps,
}: {
  intent: ExperimentalFileOpenOptions;
  onClick: ExperimentalFileLinkProps["onClick"];
  anchorProps: Omit<
    ExperimentalFileLinkProps,
    "target" | "location" | "onClick"
  >;
}) {
  const { openFilePreview } = useAppNavigationHost();
  const [opened, setOpened] = useState(false);

  const onAnchorClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>) => {
      onClick?.(event);
      if (!shouldInterceptClick(event)) return;
      event.preventDefault();
      openFilePreview(intent);
    },
    [intent, onClick, openFilePreview],
  );

  return (
    <ContextMenu onOpenChange={setOpened}>
      <ContextMenuTrigger asChild>
        <RouteAnchor
          {...anchorProps}
          href={`./${encodeURIComponent(intent.target.path)}`}
          onClick={onAnchorClick}
        />
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-52">
        {opened ? (
          <Suspense
            fallback={<ContextMenuItem disabled>Loading…</ContextMenuItem>}
          >
            <LazyContextMenuBody intent={intent} />
          </Suspense>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}

export function ExperimentalFileLink({
  target,
  location = null,
  onClick,
  ...anchorProps
}: ExperimentalFileLinkProps) {
  const intent = useMemo(
    () => normalizeExperimentalFileOpenOptions({ target, location }),
    [location, target],
  );

  if (intent === null) {
    return <RouteAnchor {...anchorProps} href={undefined} onClick={onClick} />;
  }

  return (
    <InteractiveFileLink
      intent={intent}
      onClick={onClick}
      anchorProps={anchorProps}
    />
  );
}
