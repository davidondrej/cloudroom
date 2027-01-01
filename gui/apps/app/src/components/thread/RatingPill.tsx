import { useEffect, useState } from "react";
import { atom, useAtom } from "jotai";
import { useMutation } from "@tanstack/react-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { appToast } from "@/components/ui/app-toast";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { sendCorner, useCard, useCardBudget, useDaysUsed } from "@/lib/popups";
import { getLocalStorage } from "@/lib/settings/storage";
import { fetchWithAppSurface, getAppSurface } from "@/lib/shell/surface";

/** New users are never asked: Cloudroom must have been used on this many different days, on this computer. */
const MIN_DAYS = 7;
const SEEN_KEY = "cloudroom.rating.seen";
const THANKS_MS = 1_800;
/** Half of the people who give 5 stars go to each site (ADR 20261226-200352). Both links open the review form. */
const REVIEW_SITES = { trustpilot: "https://www.trustpilot.com/evaluate/cloudroom.dev", g2: "https://www.g2.com/products/cloudroom/take_survey" } as const;
const BUTTON = "flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-primary px-2.5 font-semibold text-primary-foreground transition-opacity hover:opacity-90";
const EASE = "duration-[380ms] ease-[cubic-bezier(.4,0,.2,1)] motion-reduce:transition-none";
// null: not asked yet. "asking": the account is deciding. "done": gone until the app restarts. Kept here, so switching threads loses nothing.
const pillAtom = atom<null | "asking" | "done" | { rating: number; text: string; sent?: true }>(null);

const save = (event: "shown" | "opened" | "closed", variant?: string) => sendCorner("rating", "1", event, variant);

/**
 * "How's Cloudroom?" above the chat input, once per person (docs/scopes/marketing.md#rating-pill-david-2026-12-26).
 * 5 stars ask for a public review. 1 to 4 turn the pill into a text field. Once the user types, the stars and the X
 * make room and Send slides to the end. An empty field brings them back.
 */
export function RatingPill() {
  const [pill, setPill] = useAtom(pillAtom);
  const [hover, setHover] = useState(0);
  // Every open thread has this pill. Only the one that was clicked moves the focus, so opening a thread never takes it.
  const [clicked, setClicked] = useState(false);
  const open = pill !== null && typeof pill === "object";
  const quiet = getAppSurface() !== "desktop" || pill === "done" || (!open && getLocalStorage()?.getItem(SEEN_KEY) === "1");
  const budget = useCardBudget();
  const days = useDaysUsed(!quiet && !open);
  const first = useCard("rating", quiet ? false : open ? true : days.isError ? false
    : budget.left === null || days.data === undefined ? null : budget.left && days.data >= MIN_DAYS);
  useEffect(() => {
    if (!first || pill !== null) return;
    setPill("asking");
    void save("shown").then((ok) => {
      if (ok) getLocalStorage()?.setItem(SEEN_KEY, "1");
      // With two panes open, both ask. A late second answer must not erase what the user already did.
      setPill((now) => now !== "asking" ? now : ok ? { rating: 0, text: "" } : "done");
    });
  }, [first, pill, setPill]);
  const send = useMutation({
    mutationFn: async (body: { message: string; rating: number }) => {
      const response = await fetchWithAppSurface("/api/v1/cloudroom/bug-reports", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error("The feedback could not be sent.");
    },
    onSuccess: (_, { rating }) => {
      setPill({ rating, text: "", sent: true });
      setTimeout(() => setPill("done"), THANKS_MS);
    },
    onError: () => appToast.error("Couldn't send your feedback. Try again."),
    meta: { showErrorToast: false },
  });
  // Once a star is picked, the pill stays: a card that took its place for a moment would move the focus from the chat into
  // the text field, and a chat message could be sent to us as feedback.
  if (!open || (!first && pill.rating === 0)) return null;
  const { rating, text, sent } = pill;
  const low = rating > 0 && rating < 5, typing = low && text !== "";
  const rate = (star: number) => {
    setClicked(true);
    setPill({ rating: star, text });
    // Only the first star: each save takes one of the account's 12 card records. Written feedback carries the final stars.
    if (rating === 0) void save("opened", `${star}`);
  };
  const review = () => {
    const site = Math.random() < 0.5 ? "trustpilot" : "g2";
    openUrlInExternalBrowser(REVIEW_SITES[site]);
    void save("opened", site);
    setPill("done");
  };
  const close = () => {
    if (rating === 0) void save("closed");
    setPill("done");
  };
  const pillClass = "flex h-[34px] max-w-full items-center justify-self-center overflow-hidden rounded-full border border-border bg-background pl-3.5 text-xs whitespace-nowrap text-foreground";
  if (sent) return <p role="status" className={cn(pillClass, "pr-3.5")}>Sent. Thank you!</p>;
  return (
    <section aria-label="Rate Cloudroom" data-testid="rating-pill"
      className={cn(pillClass, "pr-1 [interpolate-size:allow-keywords] transition-[width]", EASE, low ? "w-[396px]" : rating === 5 ? "w-[380px]" : "w-[270px]")}>
      {rating === 0 && <span className="min-w-0 flex-1 truncate">How's Cloudroom?</span>}
      {rating === 5 && (
        <>
          <span className="mr-2 min-w-0 flex-1 truncate">Thanks!</span>
          <button type="button" onClick={review} className={BUTTON}>Leave a public review<Icon name="ArrowUpRight" className="size-3.5" aria-hidden="true" /></button>
        </>
      )}
      {low && (
        <form className="flex min-w-0 flex-1 items-center gap-2"
          onSubmit={(event) => { event.preventDefault(); if (text.trim() && !send.isPending) send.mutate({ message: text.trim(), rating }); }}>
          <input autoFocus={clicked} value={text} maxLength={2000} onChange={(event) => setPill({ rating, text: event.target.value })} aria-label="What should we fix?" placeholder="What should we fix?"
            className="h-6 min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground" />
          <button type="submit" className={BUTTON}>Send</button>
        </form>
      )}
      <div inert={typing} className={cn("flex shrink-0 items-center overflow-hidden transition-[width,opacity]", EASE, typing ? "w-0 opacity-0" : "w-fit opacity-100")}>
        <span role="group" aria-label="Rating" className="ml-2 flex shrink-0 items-center" onMouseLeave={() => setHover(0)}>
          {[1, 2, 3, 4, 5].map((star) => {
            const lit = star <= (rating || hover);
            return (
              <button key={star} type="button" aria-label={star === 1 ? "1 star" : `${star} stars`} aria-pressed={star === rating} onMouseEnter={() => setHover(star)}
                // The pill grows under the pointer, so the second half of a double-click would land on another star.
                onClick={(event) => { if (event.detail < 2) rate(star); }}
                className={cn("flex cursor-pointer items-center justify-center px-0.5 py-1 transition-colors", lit ? "text-primary" : "text-muted-foreground")}>
                <Icon name="Star" className={cn("size-[15px]", lit && "fill-current")} aria-hidden="true" />
              </button>
            );
          })}
        </span>
        <span aria-hidden="true" className="mx-2 h-3.5 w-px shrink-0 bg-border" />
        <button type="button" aria-label="Dismiss" onClick={close}
          className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground">
          <Icon name="X" className="size-3" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
