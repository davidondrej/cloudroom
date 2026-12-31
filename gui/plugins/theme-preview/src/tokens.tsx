import { Badge } from "@cloudroom/shared-ui/badge";
import { Button } from "@cloudroom/shared-ui/button";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@cloudroom/shared-ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@cloudroom/shared-ui/hover-card";
import { Input } from "@cloudroom/shared-ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { Switch } from "@cloudroom/shared-ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { toast } from "sonner";
import { contrastGrade, wcagContrast } from "./contrast.js";

export const TOKEN_SECTIONS = [
  {
    id: "surfaces",
    title: "Surfaces",
    checkContrast: false,
    tokens: ["canvas", "sidebar", "card", "popover", "secondary", "muted", "surface-recessed-solid", "surface-scrim"],
  },
  {
    id: "ink",
    title: "Ink",
    checkContrast: true,
    tokens: ["ink", "foreground", "muted-foreground", "subtle-foreground", "readback-foreground", "sidebar-foreground"],
  },
  {
    id: "accent",
    title: "Accent",
    checkContrast: false,
    tokens: ["primary", "file-accent", "timeline-accent", "surface-selected", "state-hover", "state-active"],
  },
  {
    id: "status",
    title: "Status",
    checkContrast: true,
    tokens: ["success", "warning", "attention", "destructive", "pr-merged", "diff-added", "diff-removed"],
  },
  {
    id: "lines",
    title: "Lines",
    checkContrast: false,
    tokens: ["border", "border-hairline", "border-seam", "sidebar-border", "input", "ring"],
  },
] as const;

export const RADIUS_ITEMS = [
  { label: "Small", expr: "calc(var(--radius) - 4px)" },
  { label: "Medium", expr: "calc(var(--radius) - 2px)" },
  { label: "Base", expr: "var(--radius)" },
  { label: "XL", expr: "calc(var(--radius) + 4px)" },
] as const;

export function OverlayShowcase() {
  return (
    <div className="flex flex-wrap gap-2">
      <Dialog>
        <DialogTrigger asChild>
          <Button variant="outline" size="sm">Dialog</Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Theme dialog sample</DialogTitle>
            <DialogDescription>Checks overlay surface, border, and primary action contrast.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" size="sm">Close</Button>
            </DialogClose>
            <DialogClose asChild>
              <Button size="sm">Confirm</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm">Menu</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuLabel>Actions</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem>Inspect tokens</DropdownMenuItem>
          <DropdownMenuItem>Copy CSS variable</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Popover>
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm">Popover</Button>
        </PopoverTrigger>
        <PopoverContent className="w-56 text-xs">
          Popover content painted with <span className="font-mono">--popover</span> and <span className="font-mono">--border</span>.
        </PopoverContent>
      </Popover>

      <HoverCard>
        <HoverCardTrigger asChild>
          <Button variant="outline" size="sm">Hover card</Button>
        </HoverCardTrigger>
        <HoverCardContent className="w-56 text-xs">Hover card surface preview.</HoverCardContent>
      </HoverCard>

      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="outline" size="sm">Tooltip</Button>
          </TooltipTrigger>
          <TooltipContent>Tooltip contrast sample</TooltipContent>
        </Tooltip>
      </TooltipProvider>

      <Button variant="outline" size="sm" onClick={() => toast.success("Theme toast preview")}>
        Toast
      </Button>
    </div>
  );
}

export function ComponentShowcase() {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm">Primary</Button>
        <Button variant="secondary" size="sm">Secondary</Button>
        <Button variant="outline" size="sm">Outline</Button>
        <Button variant="ghost" size="sm">Ghost</Button>
        <Button variant="destructive" size="sm">Destructive</Button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge>Default</Badge>
        <Badge variant="secondary">Secondary</Badge>
        <Badge variant="outline">Outline</Badge>
        <Badge variant="destructive">Error</Badge>
      </div>
      <div className="flex items-center gap-3">
        <Input placeholder="Filter tokens…" className="h-7 text-xs" readOnly value="" />
        <Checkbox checked aria-label="Sample checked" />
        <Switch checked aria-label="Sample switch" />
      </div>
    </div>
  );
}

export function StyleSheetGrid({
  resolvedColors,
  surfaceRgb,
  sidebarRgb,
  typeMeta,
}: {
  resolvedColors: ReadonlyMap<string, string>;
  surfaceRgb: string;
  sidebarRgb: string;
  typeMeta: { sans: string; mono: string; spacing: string; tracking: string };
}) {
  return (
    <div className="space-y-6">
      {TOKEN_SECTIONS.map((group) => (
        <div key={group.id} className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{group.title}</h4>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {group.tokens.map((tok) => {
              const rgb = resolvedColors.get(tok) ?? "";
              const bg = tok === "sidebar-foreground" ? sidebarRgb : surfaceRgb;
              const ratio = group.checkContrast ? wcagContrast(rgb, bg) : null;
              const grade = contrastGrade(ratio);
              return (
                <div
                  key={tok}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border-hairline bg-card px-2.5 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="size-5 shrink-0 rounded border border-border"
                      style={{ background: `var(--${tok})` }}
                    />
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs text-foreground">--{tok}</div>
                      <div className="truncate font-mono text-[10px] text-muted-foreground">{rgb || "unset"}</div>
                    </div>
                  </div>
                  {group.checkContrast ? (
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]",
                        grade.status === "pass"
                          ? "bg-success/15 text-success"
                          : grade.status === "fail"
                            ? "bg-destructive/15 text-destructive"
                            : "bg-muted text-muted-foreground",
                      )}
                    >
                      {grade.label}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ))}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="rounded-lg border border-border-hairline bg-card p-3 text-xs space-y-1.5">
          <div className="font-semibold text-muted-foreground uppercase text-[11px]">Typography & Rhythm</div>
          <div><span className="text-muted-foreground">Sans:</span> <span className="font-sans">{typeMeta.sans || "inherit"}</span></div>
          <div><span className="text-muted-foreground">Mono:</span> <span className="font-mono">{typeMeta.mono || "monospace"}</span></div>
          <div><span className="text-muted-foreground">Spacing:</span> <span className="font-mono">{typeMeta.spacing || "default"}</span> · <span className="text-muted-foreground">Tracking:</span> <span className="font-mono">{typeMeta.tracking || "0em"}</span></div>
        </div>
        <div className="rounded-lg border border-border-hairline bg-card p-3 text-xs space-y-2">
          <div className="font-semibold text-muted-foreground uppercase text-[11px]">Radii</div>
          <div className="flex flex-wrap gap-2">
            {RADIUS_ITEMS.map((r) => (
              <div key={r.label} className="flex items-center gap-1.5">
                <span className="size-6 border border-border bg-surface-recessed" style={{ borderRadius: r.expr }} />
                <span className="text-muted-foreground">{r.label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
