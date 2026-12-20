import { useCallback, type MouseEvent as ReactMouseEvent } from "react";
import type { UrlLinkProps } from "@cloudroom/plugin-sdk";
import { RouteAnchor } from "@/components/ui/app-route-anchor";
import { useAppNavigationHost } from "@/lib/app-navigation-host";
import { resolveRouteHref } from "@/lib/route-paths";

const SAME_CONTEXT_TARGETS = new Set([
  "",
  "_self",
  "_parent",
  "_top",
  "_unfencedtop",
]);

function isPlainPrimaryAnchorClick(
  event: ReactMouseEvent<HTMLAnchorElement>,
): boolean {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return false;
  }
  const anchor = event.currentTarget;
  return !anchor.hasAttribute("download") && !anchor.hasAttribute("target");
}

function pointsToInternalAppRoute(href: string): boolean {
  if (typeof window === "undefined") return false;
  return (
    resolveRouteHref({ currentOrigin: window.location.origin, href }) !== null
  );
}

function hardenRelForTarget(
  target: string | undefined,
  rel: string | undefined,
): string | undefined {
  if (target === undefined) return rel;
  if (SAME_CONTEXT_TARGETS.has(target.toLowerCase())) return rel;

  const existingTokens = rel ? rel.split(/\s+/u).filter(Boolean) : [];
  const lowered = new Set(existingTokens.map((token) => token.toLowerCase()));
  if (lowered.has("opener")) return rel;

  const next = [...existingTokens];
  if (!lowered.has("noopener")) next.push("noopener");
  if (!lowered.has("noreferrer")) next.push("noreferrer");
  return next.join(" ");
}

export function PluginUrlLink({
  href,
  onClick,
  rel,
  target,
  ...restAnchorProps
}: UrlLinkProps) {
  const navHost = useAppNavigationHost();

  const handleAnchorClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>) => {
      onClick?.(event);
      if (!isPlainPrimaryAnchorClick(event)) return;
      if (pointsToInternalAppRoute(href)) return;
      if (navHost.openUrl({ url: href })) {
        event.preventDefault();
      }
    },
    [href, navHost, onClick],
  );

  const safeRel = hardenRelForTarget(target, rel);

  if (target !== undefined) {
    return (
      <a
        {...restAnchorProps}
        href={href}
        target={target}
        rel={safeRel}
        onClick={handleAnchorClick}
      />
    );
  }

  return (
    <RouteAnchor
      {...restAnchorProps}
      href={href}
      rel={safeRel}
      onClick={handleAnchorClick}
    />
  );
}
