import { useState } from "react";
import type { CreditRefund } from "@cloudroom/domain";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { ExpandablePanel } from "@/components/ui/disclosure.js";
import { rowTime } from "./LoopRunMarker.js";

/** Quiet one-line automatic credit refund row with an expandable receipt (David, 2026-12-28). */
export function CreditRefundNotice({
  refund,
  createdAt,
  className,
}: {
  refund: CreditRefund;
  createdAt: number;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const formatted = refund.credits.toLocaleString("en-US");
  const unit = refund.credits === 1 ? "credit" : "credits";
  const parsedAt = Date.parse(refund.at);
  const time = rowTime(Number.isFinite(parsedAt) ? parsedAt : createdAt);

  return (
    <div className={cn("w-full py-1", className)} data-message-column="">
      <ExpandablePanel
        isExpanded={open}
        onToggle={() => setOpen((prev) => !prev)}
        forceHeaderChevronVisible
        headerToneClass="text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground"
        headerClassName="flex w-full items-center gap-2 rounded-md px-0 py-1 text-[13px] leading-snug"
        summaryContentClassName="flex min-w-0 flex-1 items-center gap-2"
        contentClassName="px-0 pb-0 pt-1.5"
        summaryContent={
          <>
            <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/12 text-primary">
              <Icon name="RotateCcw" className="size-3" aria-hidden="true" />
            </span>
            <span className="min-w-0 truncate text-muted-foreground">
              {refund.reason}
            </span>
            <span className="shrink-0 text-muted-foreground/45" aria-hidden="true">
              ·
            </span>
            <span className="shrink-0 font-medium tabular-nums text-foreground">
              {formatted} {unit} refunded
            </span>
            <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground/60">
              {time}
            </span>
          </>
        }
      >
        <div className="flex items-start justify-between gap-4 rounded-xl border border-border/50 bg-surface-recessed px-3.5 py-2.5 text-xs">
          <div className="min-w-0 space-y-0.5">
            {refund.detail ? (
              <div className="text-muted-foreground">{refund.detail}</div>
            ) : null}
            <div className="text-muted-foreground/75">
              Automatically added to Cloud Credits
            </div>
          </div>
          <span className="shrink-0 font-medium tabular-nums text-primary">
            +{formatted} cr
          </span>
        </div>
      </ExpandablePanel>
    </div>
  );
}
