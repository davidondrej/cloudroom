import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import type { PluginCatalogSearchEntry } from "@/hooks/queries/plugin-catalog-queries";
import { getPluginsRoutePath } from "@cloudroom/client-core";
import { isPluginsRoutePath } from "@/lib/links/routes";
import { pluginMarketplaceAuthorKey } from "./plugin-marketplace-author";

export function pluginAuthorPageSearch(
  existingSearch: string,
  authorKey: string,
): string {
  const query = new URLSearchParams(existingSearch);
  query.delete("view");
  query.set("author", authorKey);
  const serialized = query.toString();
  return serialized.length > 0 ? `?${serialized}` : "";
}

export function PluginAuthorLink({
  entry,
  className,
  children,
}: {
  entry: Pick<PluginCatalogSearchEntry, "author" | "marketplace">;
  className?: string;
  children: ReactNode;
}) {
  const { pathname, search } = useLocation();
  const key = pluginMarketplaceAuthorKey(entry);
  if (key === null) return <>{children}</>;

  const preservedSearch = isPluginsRoutePath(pathname) ? search : "";

  return (
    <Link
      to={{
        pathname: getPluginsRoutePath(),
        search: pluginAuthorPageSearch(preservedSearch, key),
      }}
      className={className}
      onClick={(event) => event.stopPropagation()}
    >
      {children}
    </Link>
  );
}
