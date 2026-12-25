import { useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { UPGRADES } from "@/components/CloudUsageLimitNotice";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { sdk } from "@/lib/net/sdk";
import { openUpgrade } from "@/lib/upgrade-prompt";

/** The pay page each row opened (0: no amount picked), so leaving the thread and coming back still offers Continue. */
const opened = new Map<string, number>();

/** A Local thread out of Cloud Credits (ADR 20261222-001800): buy on the website, come back, Continue. `children`:
 *  other agents to continue with. */
export function OutOfCreditsRow({ row: { id, threadId }, className, children }: { row: ThreadTimelineViewRow; className?: string | undefined; children?: ReactNode }) {
  const plan = useCloudroomAccount().data?.plan;
  const upgrade = plan ? UPGRADES[plan] : undefined;
  const [page, setPage] = useState(opened.get(id));
  const retry = useMutation({ mutationFn: () => sdk.threads.retry({ threadId, reason: "Credits added" }) });
  const open = (credits: number) => {
    opened.set(id, credits);
    setPage(credits);
    openUpgrade("credits_empty", credits);
  };
  const paying = page !== undefined;
  const quiet = { type: "button", size: "sm", variant: "ghost", className: "text-muted-foreground" } as const;
  return (
    <div role="status" className={cn("flex flex-col gap-3 py-1", className)}>
      <div className="flex flex-col gap-1">
        <p className="flex items-center gap-2.5 text-base font-semibold text-foreground">
          <Icon name="Cloud" className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />
          {paying ? "Finish paying in your browser" : "You're out of Cloud Credits"}
        </p>
        <p className="pl-7 text-sm text-muted-foreground">
          {paying ? "Then come back here to continue this task." : `Add credits to continue this task.${plan === "free" ? " $20 is 20× your free credits." : ""}`}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 pl-7">
        {paying ? (
          <>
            <Button type="button" size="sm" disabled={retry.isPending} onClick={() => retry.mutate()}><Icon name="Play" aria-hidden />Continue</Button>
            <Button {...quiet} onClick={() => open(page)}>Open the page again</Button>
            {children}
          </>
        ) : (
          <>
            <Button type="button" size="sm" onClick={() => open(20_000)}>Add $20</Button>
            <Button {...quiet} onClick={() => open(0)}>Other amount</Button>
            {upgrade && <Button {...quiet} onClick={() => open(0)}>Upgrade to {upgrade.name}<span className="font-normal opacity-70">{upgrade.price}</span></Button>}
            {children}
            <Button {...quiet} disabled={retry.isPending} onClick={() => retry.mutate()}><Icon name="RotateCcw" className="size-3.5" aria-hidden />Retry</Button>
          </>
        )}
      </div>
    </div>
  );
}
