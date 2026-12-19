import { useEffect } from "react";
import { atom, useAtom } from "jotai";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { PROMPT_STACK_ON_INPUT_CLASS, PromptStackCard } from "@/components/promptbox/banner/PromptStackCard";
import { useThreadTabs } from "@/hooks/queries/thread-tabs-query";
import { useSharedSite } from "@/hooks/useThreadSite";
import { getLocalStorage } from "@/lib/browser-storage";
import { sendCorner, useCard, useCardBudget } from "@/lib/popups";
import { useSitesOffer } from "@/lib/sites-offer";

const DONE_KEY = "cloudroom.sites.offered";
// null: not asked yet. "asking": the account is deciding. "open": it shows. "done": answered, or gone until the app restarts.
const cardAtom = atom<null | "asking" | "open" | "done">(null);

/** Offers the Sites & files plugin once per account, in a chat that published a site, when its agent is done. */
export function SitesCard({ threadId, idle, attached }: { threadId: string; idle: boolean; attached: boolean }) {
  const [card, setCard] = useAtom(cardAtom);
  const { has, check, turnOn } = useSitesOffer();
  const waits = idle && card !== "done" && getLocalStorage()?.getItem(DONE_KEY) !== "1";
  // A deploy opens the site's tab next to its chat (apps/server/src/services/cloudroom/hosting-tab.ts). The Share menu opens none.
  const deployed = useThreadTabs(threadId, { enabled: waits }).data?.tabs.some((tab) => tab.id.startsWith("hosted:")) === true;
  const published = useSharedSite(threadId) || deployed;
  // The last daily check can be older than this site.
  useEffect(() => { if (waits && published && !has) check(); }, [waits, published, has, check]);
  const budget = useCardBudget();
  const first = useCard("sites", !waits || !published || !has ? false : card === "open" || budget.left);
  useEffect(() => {
    if (!first || card !== null) return;
    setCard("asking");
    void sendCorner("sites", "1", "shown").then((ok) => setCard(ok ? "open" : "done"));
  }, [first, card, setCard]);
  if (!first || card !== "open") return null;
  const answer = (event: "opened" | "closed") => {
    void sendCorner("sites", "1", event).then((ok) => { if (ok) getLocalStorage()?.setItem(DONE_KEY, "1"); });
    setCard("done");
    if (event === "opened") void turnOn("row");
  };
  return (
    <PromptStackCard ariaLabel="Sites & files" className={cn("mx-3 overflow-hidden rounded-xl border-muted-foreground/15 sm:mx-4", attached && PROMPT_STACK_ON_INPUT_CLASS)}>
      <div data-testid="sites-card" className="flex items-center gap-3 py-2 pr-2 pl-3.5">
        <Icon name="Globe" className="size-5 shrink-0 text-primary-text" aria-hidden="true" />
        <span className="min-w-0 flex-1 text-[12.5px] leading-[1.35]">
          <span className="block truncate font-medium text-foreground">Your site is live</span>
          <span className="block truncate text-muted-foreground">Keep your sites and files one click away, in the sidebar.</span>
        </span>
        <button type="button" className="flex h-7 shrink-0 cursor-pointer items-center rounded-md bg-primary px-2.5 text-[12.5px] font-semibold text-primary-foreground transition-opacity hover:opacity-90" onClick={() => answer("opened")}>
          Add to sidebar
        </button>
        <button type="button" aria-label="Dismiss" className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground" onClick={() => answer("closed")}>
          <Icon name="X" className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </PromptStackCard>
  );
}
