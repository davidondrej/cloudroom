import { createContext, useContext, type ReactNode } from "react";
import { useMediaQuery } from "./use-media-query.js";

export const COMPACT_VIEWPORT_QUERY = "(max-width: 767px)";

const CompactViewportOverrideContext = createContext<boolean | null>(null);

export function CompactViewportOverrideProvider({
  children,
  isCompactViewport,
}: {
  children: ReactNode;
  isCompactViewport: boolean;
}) {
  return (
    <CompactViewportOverrideContext value={isCompactViewport}>
      {children}
    </CompactViewportOverrideContext>
  );
}

export function useIsCompactViewport(): boolean {
  const override = useContext(CompactViewportOverrideContext);
  const matches = useMediaQuery(COMPACT_VIEWPORT_QUERY);
  return override ?? matches;
}
