import { useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { UPGRADES } from "@/components/CloudUsageLimitNotice";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { sdk } from "@/lib/net/sdk";
import { openUpgrade, type UpgradePrompt } from "@/lib/upgrade-prompt";

/** The pay page each row opened (0: no amount picked), so leaving the thread and coming back still offers Continue. */
const opened = new Map<string, number>();

/** A thread stopped by empty Cloud Credits or Free's shared daily cap (ADR 20261222-001800): buy on the website
 *  (`/billing`, which surfaces any active offer automatically), come back, Continue. `children`: other agents to
 *  continue with or connect. */
export function OutOfCreditsRow({
  row: { id, threadId },
  prompt = "credits_empty",
  title = "You're out of Cloud Credits",
  description,
  onRetry,
  retrying,
  retryError,
  className,
  children,
}: {
  row: ThreadTimelineViewRow;
  prompt?: UpgradePrompt;
  title?: string;
  description?: string;
  onRetry?: (() => void) | undefined;
  retrying?: boolean | undefined;
  retryError?: Error | null | undefined;
  className?: string | undefined;
  children?: ReactNode;
}) {
  const plan = useCloudroomAccount().data?.plan;
  const upgrade = plan ? UPGRADES[plan] : undefined;
  const [page, setPage] = useState(opened.get(id));
  const retry = useMutation({
    mutationFn: () => sdk.threads.retry({ threadId, reason: "Credits added" }),
  });
  const handleRetry = onRetry ?? (() => retry.mutate());
  const isRetrying = retrying ?? retry.isPending;
  const error = retryError ?? retry.error;
  const open = (credits: number) => {
    opened.set(id, credits);
    setPage(credits);
    openUpgrade(prompt, credits);
  };
  const paying = page !== undefined;
  const quiet = { type: "button", size: "sm", variant: "ghost", className: "text-muted-foreground" } as const;
  const subtitle =
    description ??
    `Add credits to continue this task.${plan === "free" ? " $20 is 20× your free credits." : ""}`;
  return (
    <div role="status" className={cn("flex flex-col gap-3 py-1", className)}>
      <div className="flex flex-col gap-1">
        <p className="flex items-center gap-2.5 text-base font-semibold text-foreground">
          <Icon name="Cloud" className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />
          {paying ? "Finish paying in your browser" : title}
        </p>
        <p className="pl-7 text-sm text-muted-foreground">
          {paying ? "Then come back here to continue this task." : subtitle}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 pl-7">
        {paying ? (
          <>
            <Button type="button" size="sm" disabled={isRetrying} onClick={handleRetry}><Icon name="Play" aria-hidden />Continue</Button>
            <Button {...quiet} onClick={() => open(page)}>Open the page again</Button>
            {children}
          </>
        ) : (
          <>
            <Button type="button" size="sm" onClick={() => open(20_000)}>Add $20</Button>
            <Button {...quiet} onClick={() => open(0)}>Other amount</Button>
            {upgrade && <Button {...quiet} onClick={() => open(0)}>Upgrade to {upgrade.name}<span className="font-normal opacity-70">{upgrade.price}</span></Button>}
            {children}
            <Button {...quiet} disabled={isRetrying} onClick={handleRetry}><Icon name="RotateCcw" className="size-3.5" aria-hidden />Retry</Button>
          </>
        )}
      </div>
      {!paying && plan && !plan.startsWith("business") && <p className="pl-7 text-sm text-muted-foreground">Keep auto top-up on when you pay, so your agents don't stop again.</p>}
      {error ? (
        <p role="alert" className="-mt-1 pl-7 text-xs text-destructive">
          {error.message.replace(/^HTTP \d+: /, "")}
        </p>
      ) : null}
    </div>
  );
}
