import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Icon } from "@cloudroom/shared-ui/icon";
import type { HostPlatform } from "@cloudroom/domain";
import { OS_LOGOS, type OsKind } from "@cloudroom/shared-ui/os-logo";

export type { OsKind };

export function osFromPlatform(platform: HostPlatform | null | undefined): OsKind | null {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (platform === "linux" || platform === "wsl") return "linux";
  return null;
}

export function osFromName(name: string | null | undefined): OsKind | null {
  if (!name) return null;
  const lower = name.toLowerCase();
  if (lower.startsWith("ubuntu")) return "ubuntu";
  if (lower.startsWith("debian")) return "debian";
  if (lower.startsWith("windows")) return "windows";
  return "linux";
}

export function shortOsName(name: string): string {
  return name.match(/^([A-Za-z]+)(?: GNU\/Linux| Linux)? (\d+(?:\.\d+)?)/u)?.slice(1, 3).join(" ") ?? name;
}

const TILE_CLASS = "grid size-8 shrink-0 place-items-center rounded-lg";

export function OsTile({ os, className }: { os: OsKind | "cloud" | null; className?: string }) {
  if (os === "cloud") {
    return (
      <span className={cn(TILE_CLASS, "bg-primary text-primary-foreground", className)}>
        <Icon name="Cloud" className="size-4" aria-hidden />
      </span>
    );
  }
  if (os === null) {
    return (
      <span className={cn(TILE_CLASS, "bg-muted text-foreground", className)}>
        <Icon name="Laptop" className="size-4" aria-hidden />
      </span>
    );
  }
  const logo = OS_LOGOS[os];
  return (
    <span className={cn(TILE_CLASS, className)} style={{ background: logo.background, color: logo.color }} data-os={os}>
      <svg viewBox="0 0 24 24" className="size-4" fill="currentColor" aria-hidden>
        <path d={logo.path} />
      </svg>
    </span>
  );
}

// The new-thread environment picker's options, as a still label: where a machine shows up in that picker.
const PLACES = {
  local: { icon: "Laptop", label: "Local", iconClass: "text-muted-foreground" },
  cloud: { icon: "Cloud", label: "Cloud", iconClass: "cloud-icon" },
  vps: { icon: "Server", label: "VPS", iconClass: "text-muted-foreground" },
} as const;

export function PlaceChip({ place, className }: { place: keyof typeof PLACES; className?: string }) {
  const { icon, label, iconClass } = PLACES[place];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-1.5 py-0.5 align-middle text-xs leading-none text-foreground",
        className,
      )}
    >
      <Icon name={icon} className={cn("size-3.5", iconClass)} aria-hidden />
      {label}
    </span>
  );
}
