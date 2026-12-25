import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@cloudroom/shared-ui/avatar";
import { cn } from "@cloudroom/shared-ui/lib/utils";

function extractInitials(displayName: string): string {
  const words = displayName.trim().split(/\s+/u).filter(Boolean).slice(0, 2);
  const letters = words
    .map((word) => word.charAt(0).toLocaleUpperCase())
    .join("");
  return letters.length > 0 ? letters : "?";
}

export function PluginAuthorAvatar({
  name,
  github,
  size,
}: {
  name: string;
  github: string | null;
  size: "detail" | "page";
}) {
  const isSmall = size === "detail";
  const pixelWidth = isSmall ? 40 : 80;
  const label = github ? `${name}'s GitHub avatar` : `${name}'s avatar`;

  return (
    <Avatar
      role="img"
      aria-label={label}
      className={cn(
        "border border-border bg-muted",
        isSmall ? "size-5" : "size-10",
      )}
    >
      {github ? (
        <AvatarImage
          src={`https://github.com/${github}.png?size=${pixelWidth}`}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
        />
      ) : null}
      <AvatarFallback
        aria-hidden
        className={cn(
          "font-semibold text-subtle-foreground",
          isSmall ? "text-2xs" : "text-xs",
        )}
      >
        {extractInitials(name)}
      </AvatarFallback>
    </Avatar>
  );
}
