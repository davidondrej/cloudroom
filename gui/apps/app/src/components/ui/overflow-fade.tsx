import { cn } from "@cloudroom/shared-ui/lib/utils";

export type OverflowFadeTone = "background" | "sidebar" | "surface-raised";

interface OverflowFadeProps {
  className?: string;
  placement: "above" | "below" | "left" | "right";
  tone?: OverflowFadeTone;
  inset?: boolean;
  size?: "default" | "sm" | "lg";
}

const WIDTH_CLASS = { default: "w-6", sm: "w-2", lg: "w-24" } as const;
const HEIGHT_CLASS = { default: "h-6", sm: "h-2", lg: "h-24" } as const;
const OUTSET_OFFSET = {
  above: { default: "-top-6", sm: "-top-2", lg: "-top-24" },
  below: { default: "-bottom-6", sm: "-bottom-2", lg: "-bottom-24" },
} as const;
const TONE_TO = {
  background: "to-background",
  sidebar: "to-sidebar",
  "surface-raised": "to-surface-raised-solid",
} as const;
const TONE_FROM = {
  background: "from-background",
  sidebar: "from-sidebar",
  "surface-raised": "from-surface-raised-solid",
} as const;

export function OverflowFade({
  className,
  placement,
  tone = "background",
  inset = false,
  size = "default",
}: OverflowFadeProps) {
  const horizontal = placement === "left" || placement === "right";
  const positionClass = horizontal
    ? cn(
        "inset-y-0",
        placement === "left" ? "left-0" : "right-0",
        WIDTH_CLASS[size],
      )
    : cn(
        "inset-x-0",
        HEIGHT_CLASS[size],
        inset
          ? placement === "above"
            ? "top-0"
            : "bottom-0"
          : OUTSET_OFFSET[placement][size],
      );
  const gradientClass = horizontal
    ? cn(
        placement === "left" ? "bg-gradient-to-l" : "bg-gradient-to-r",
        "from-transparent",
        TONE_TO[tone],
      )
    : (placement === "above") !== inset
      ? cn("bg-gradient-to-b from-transparent", TONE_TO[tone])
      : cn("bg-gradient-to-b", TONE_FROM[tone], "to-transparent");

  return (
    <div
      aria-hidden
      data-overflow-fade={placement}
      data-overflow-fade-tone={tone}
      data-overflow-fade-inset={inset ? "" : undefined}
      className={cn(
        "pointer-events-none absolute",
        positionClass,
        gradientClass,
        className,
      )}
    />
  );
}
