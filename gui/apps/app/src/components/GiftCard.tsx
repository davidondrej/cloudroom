import { Icon } from "@cloudroom/shared-ui/icon";
import { useCorner } from "@cloudroom/shared-ui/lib/corner";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { usePopupState } from "@/lib/popups";

const KEY = "weekend";

/** "+5,000 Cloud Credits" at the top right, once, until closed (docs/scopes/corner-cards.md). The website opens this
 *  showing on the account when it adds the credits (web/lib/weekend-offer.ts), so the app has nothing to decide. */
export function GiftCard() {
  const open = usePopupState().data?.corner?.some((entry) => entry.card === "gift" && entry.key === KEY && entry.answer === null) === true;
  const corner = useCorner("gift", open ? KEY : null);
  if (!corner) return null;
  return (
    <section aria-label="Cloud Credits added" style={corner.style}
      className={cn(corner.className, "w-[290px] rounded-xl border border-border bg-surface-raised-solid py-3 pr-9 pl-3.5 shadow-[0_18px_50px_rgba(0,0,0,.18)] dark:shadow-[0_18px_50px_rgba(0,0,0,.55)]")}>
      <button type="button" aria-label="Dismiss" onClick={() => corner.answer("closed")}
        className="absolute top-2 right-2 flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground">
        <Icon name="X" className="size-3.5" aria-hidden="true" />
      </button>
      <p className="text-[13.5px] leading-5 font-semibold">
        <span className="rounded bg-primary px-1.5 py-[1.5px] text-primary-foreground">+5,000 Cloud Credits</span>
      </p>
      <p className="mt-2 text-[13px] leading-[18px] text-muted-foreground">Thanks for using Cloudroom this weekend. They're ready to use.</p>
    </section>
  );
}
