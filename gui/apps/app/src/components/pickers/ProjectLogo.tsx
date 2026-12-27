import { useState } from "react";
import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { booleanLocalStorage } from "@/lib/settings/storage";
import { buildProjectLogoUrl } from "@/lib/links/content-urls";

// Settings → Appearance → Project logos. Off by default: the project menu has no icons (onboarding scope).
const projectLogosAtom = atomWithStorage(
  "cloudroom.projectLogos",
  false,
  booleanLocalStorage,
  { getOnInit: true },
);

export function useProjectLogos() {
  return useAtom(projectLogosAtom);
}

// Projects whose logo request failed this session, so rows don't refetch and flash on every open.
const projectsWithoutLogo = new Set<string>();

/** The logo file from the project's folder, or its first letter on a gray tile. */
export function ProjectLogo({
  projectId,
  name,
  className,
}: {
  projectId: string;
  name: string;
  className?: string;
}) {
  // Keyed by id: the menu button reuses this component when the project changes.
  const [failedId, setFailedId] = useState<string | null>(null);
  if (failedId === projectId || projectsWithoutLogo.has(projectId)) {
    return (
      <span
        aria-hidden
        className={cn(
          "grid shrink-0 place-items-center rounded-[4px] bg-muted-foreground/15 text-[0.625rem] leading-none font-semibold text-muted-foreground uppercase",
          className,
        )}
      >
        {name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?"}
      </span>
    );
  }
  return (
    <img
      src={buildProjectLogoUrl(projectId)}
      alt=""
      aria-hidden
      draggable={false}
      className={cn("shrink-0 rounded-[4px] object-contain", className)}
      onError={() => {
        projectsWithoutLogo.add(projectId);
        setFailedId(projectId);
      }}
    />
  );
}
