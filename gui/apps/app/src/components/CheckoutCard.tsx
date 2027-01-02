import { Icon } from "@cloudroom/shared-ui/icon";
import { useCorner } from "@cloudroom/shared-ui/lib/corner";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { usePopupState } from "@/lib/popups";

/** The plans, each in its color from the pricing page. */
const PLANS = { pro: { name: "Pro", color: "#BFFF00" }, super: { name: "Super", color: "#38bdf8" }, ultra: { name: "Ultra", color: "#fff" } } as const;
export type CheckoutPlan = keyof typeof PLANS;
const SHOWN_MS = 7 * 86_400_000;

/** "Finish getting Super" at the top right, for a Free account that left a plan's checkout (docs/scopes/corner-cards.md).
 *  The website opens this showing on the account with its first email about it (web/lib/checkout-emails.ts). It goes away
 *  once clicked, closed, or upgraded, and after 7 days. */
export function CheckoutCard() {
  const free = useCloudroomAccount().data?.plan === "free";
  const open = usePopupState().data?.corner?.findLast((entry) => entry.card === "checkout" && entry.answer === null && Date.now() - entry.at < SHOWN_MS);
  const plan = free && open && Object.hasOwn(PLANS, open.key) ? open.key as CheckoutPlan : null;
  const corner = useCorner("checkout", plan);
  if (!corner || !plan) return null;
  return (
    <CheckoutCardView plan={plan} className={corner.className} style={corner.style} onClose={() => corner.answer("closed")}
      onOpen={() => { corner.answer("opened"); openUrlInExternalBrowser(`https://www.cloudroom.dev/billing?from=card_${plan}`); }} />
  );
}

export function CheckoutCardView({ plan, className, style, onOpen, onClose }: { plan: CheckoutPlan; className?: string; style?: React.CSSProperties; onOpen: () => void; onClose: () => void }) {
  const { name, color } = PLANS[plan];
  return (
    <section aria-label={`Finish getting ${name}`} style={{ ...style, background: color }}
      className={cn("h-[148px] w-[300px] overflow-hidden rounded-[10px] text-black shadow-[0_18px_50px_rgba(0,0,0,.45),0_2px_8px_rgba(0,0,0,.35)]", className)}>
      <button type="button" onClick={onOpen}
        className="absolute inset-0 flex cursor-pointer flex-col rounded-[10px] px-4 pt-[20px] text-left outline-none focus-visible:ring-2 focus-visible:ring-black focus-visible:ring-inset">
        <span className="block text-[12.5px] leading-none font-medium text-black/60">You were almost done</span>
        <span className="mt-2 block text-[25px] leading-[1.05] font-extrabold tracking-[-0.045em]">Finish getting {name}</span>
        <span className="absolute bottom-4 left-4 flex h-8 items-center gap-[7px] rounded-[7px] bg-black px-3.5 text-[13px] font-semibold text-white">
          Open checkout<Icon name="ArrowRight" className="size-3.5" aria-hidden="true" />
        </span>
      </button>
      <button type="button" aria-label="Dismiss" onClick={onClose}
        className="absolute top-2.5 right-2.5 flex size-6 cursor-pointer items-center justify-center rounded hover:bg-black/10">
        <Icon name="X" className="size-3.5" aria-hidden="true" />
      </button>
    </section>
  );
}
