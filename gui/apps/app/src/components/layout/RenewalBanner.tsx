import { useEffect, useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import { billingUrl, inNativeApp, reportUpgradePromptClick, useUpgradePromptViewed } from "@/lib/upgrade-prompt";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { publishBannerHeight } from "./DesktopUpdateBanner";

const plans = { pro: "Pro", super: "Super", ultra: "Ultra", business: "Business", subscription: "Subscription" };

export function RenewalBanner() {
  // CloudroomAccountPanels already refreshes this on return from billing.
  const { data } = useCloudroomAccount(false);
  if (!data?.account || !data.plan) return null;
  const until = data.graceUntil ?? null;
  return <AccountBanner key={data.account.id} plan={data.plan} failed={data.plan === "free" || until ? data.failedRenewal ?? null : null} until={until} />;
}

/** `until`: the plan stays on for a few days while its payment is retried. */
function AccountBanner({ plan, failed, until }: { plan: string; failed: keyof typeof plans | null; until: string | null }) {
  const [previous, setPrevious] = useState(failed);
  const restored = !failed && previous === plan ? previous : null;
  // Only a return to the same plan merits a confirmation. Expiry leaves the account on Free.
  if (!restored && failed !== previous) setPrevious(failed);
  useUpgradePromptViewed(failed ? "renewal_banner" : null);
  useEffect(() => {
    if (!restored) return;
    const timer = setTimeout(() => setPrevious(null), 4_000);
    return () => clearTimeout(timer);
  }, [restored]);

  const shown = failed ?? restored;
  if (!shown) return null;
  return (
    <div
      ref={publishBannerHeight}
      role={failed ? "alert" : "status"}
      className={`@container flex shrink-0 items-center justify-center gap-3 border-b px-4 py-3 ${failed ? "border-destructive/50 bg-destructive/20" : "border-success/50 bg-success/15"}`}
    >
      <Icon name={failed ? "AlertTriangle" : "CircleCheck"} className={`size-5 shrink-0 ${failed ? "text-destructive-text" : "text-success"}`} aria-hidden />
      {failed ? (
        <div className="flex min-w-0 flex-col gap-2 @lg:flex-row @lg:items-center @lg:gap-5">
          <p className="text-[15px] leading-snug">
            <strong className="mr-1 text-[16px] font-semibold">{plans[failed]} payment failed.</strong>{" "}
            {until
              ? `You keep ${plans[failed]} until ${new Date(until).toLocaleDateString("en-US", { month: "short", day: "numeric" })}, with fewer credits.`
              : "You’re on Free until your payment goes through."}
          </p>
          {!inNativeApp() && <UpdateCard />}
        </div>
      ) : <strong className="text-[16px] font-semibold">{plans[shown]} is active again.</strong>}
    </div>
  );
}

function UpdateCard() {
  const [state, setState] = useState<"ready" | "opening" | "blocked">("ready");
  const url = billingUrl("renewal_banner");
  const open = async () => {
    if (state === "blocked") {
      if (await copyToClipboardWithToast(url, { successMessage: "Billing link copied. Paste it in your browser." })) setState("ready");
      return;
    }
    reportUpgradePromptClick("renewal_banner");
    setState("opening");
    setState(await openUrlInExternalBrowser(url) ? "ready" : "blocked");
  };
  return (
    <Button type="button" size="sm" variant="contrast" className="h-[34px] min-w-[136px] shrink-0 self-start text-[14px] font-semibold @lg:self-center" onClick={open} disabled={state === "opening"}>
      {state === "blocked" ? "Copy billing link" : state === "opening" ? "Opening billing…" : <>Update card <Icon name="ArrowUpRight" aria-hidden /></>}
    </Button>
  );
}
