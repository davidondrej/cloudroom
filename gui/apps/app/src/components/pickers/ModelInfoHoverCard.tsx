import { useState } from "react";
import type { ModelInfo } from "@cloudroom/domain";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@cloudroom/shared-ui/hover-card";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { inNativeApp } from "@/lib/native-app";

const formatCredits = (credits: number) =>
  `${Math.round(credits).toLocaleString("en-US")} cr`;

const formatUsd = (credits: number) =>
  `$${(Math.round(credits / 10) / 100).toFixed(2)}`;

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M tokens`;
  }
  return `${Math.round(tokens / 1_000)}k tokens`;
}

function SpecRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right text-foreground tabular-nums">{value}</span>
    </div>
  );
}

function PriceRow({
  label,
  credits,
  cost,
}: {
  label: string;
  credits: string;
  cost?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 tabular-nums">
      <span className="text-muted-foreground">{label}</span>
      <span className="flex shrink-0 items-baseline gap-2.5">
        <span className="text-foreground">{credits}</span>
        {cost ? (
          <span className="w-[3.75rem] text-right text-subtle-foreground">
            {cost}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** Hover-reveal `i` trigger and spec sheet card for model rows (Design 2, David 2026-12-10). */
export function ModelInfoHoverTrigger({
  title,
  info,
  compact = false,
}: {
  title: string;
  info: ModelInfo;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const native = inNativeApp();
  const pricing = info.creditsPer1M;

  return (
    <HoverCard
      open={open}
      onOpenChange={setOpen}
      openDelay={60}
      closeDelay={80}
    >
      <HoverCardTrigger asChild>
        <span
          role="img"
          aria-label={`Model info for ${title}`}
          onClick={(event) => {
            event.stopPropagation();
            if (compact) setOpen((current) => !current);
          }}
          onMouseDown={(event) => event.stopPropagation()}
          className={cn(
            "inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-subtle-foreground/80 transition-opacity hover:text-foreground",
            open
              ? "opacity-100 text-foreground"
              : compact
                ? "opacity-75"
                : "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100",
          )}
        >
          <Icon name="Info" className="size-3.5" aria-hidden />
        </span>
      </HoverCardTrigger>
      <HoverCardContent
        side="right"
        align="start"
        sideOffset={48}
        collisionPadding={12}
        className="pointer-events-none w-[272px] rounded-xl border border-foreground/[0.08] bg-composer p-3.5 text-xs text-foreground shadow-message"
      >
        <div className="font-medium text-foreground">{title}</div>
        <div className="my-2.5 h-px bg-foreground/[0.08]" />
        <div className="space-y-1.5">
          {info.creator ? <SpecRow label="Creator" value={info.creator} /> : null}
          {info.parameters ? (
            <SpecRow label="Parameters" value={info.parameters} />
          ) : null}
          {info.contextWindow ? (
            <SpecRow
              label="Context"
              value={formatContextWindow(info.contextWindow)}
            />
          ) : null}
          {info.vision !== undefined ? (
            <SpecRow
              label="Vision"
              value={info.vision ? "Yes" : "No, text only"}
            />
          ) : null}
          {info.zeroDataRetention !== undefined ? (
            <SpecRow
              label="Data retention"
              value={info.zeroDataRetention ? "Zero (ZDR)" : "Stores chats (no ZDR)"}
            />
          ) : null}
        </div>
        {pricing ? (
          <>
            <div className="my-2.5 h-px bg-foreground/[0.08]" />
            <div className="flex items-baseline justify-between gap-2 text-[11px] text-subtle-foreground">
              <span>Cloud Credits per 1M tokens</span>
              {!native && <span className="shrink-0 tabular-nums">1,000 cr = $1</span>}
            </div>
            <div className="mt-2 space-y-1.5">
              <PriceRow
                label="Input"
                credits={formatCredits(pricing.input)}
                cost={native ? undefined : formatUsd(pricing.input)}
              />
              <PriceRow
                label="Output"
                credits={formatCredits(pricing.output)}
                cost={native ? undefined : formatUsd(pricing.output)}
              />
              {pricing.cachedInput !== undefined ? (
                <PriceRow
                  label="Cached input"
                  credits={formatCredits(pricing.cachedInput)}
                  cost={native ? undefined : formatUsd(pricing.cachedInput)}
                />
              ) : null}
            </div>
          </>
        ) : null}
      </HoverCardContent>
    </HoverCard>
  );
}
