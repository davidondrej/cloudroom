import { useEffect } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAtomValue } from "jotai";
import { newestModel, type ReasoningLevel } from "@cloudroom/domain";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import {
  CLOUDROOM_AGENT_ID,
  CLOUDROOM_DEFAULT_MODEL,
  GEMINI_AGENT_ID,
  usePlanLimitAgents,
  type PlanLimitAgent,
} from "@/components/thread/timeline/plan-limit-agents";
import { appToast } from "@/components/ui/app-toast";
import { useOutOfCredits } from "@/hooks/queries/cloudroom-queries";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { sdk } from "@/lib/net/sdk";
import { useCard } from "@/lib/popups";
import { createSyncedPreferenceAtom } from "@/lib/settings/synced";

/** Settings shares it: with two atoms for one setting, only the newest hears about changes. */
export const reviewOffersEnabledAtom = createSyncedPreferenceAtom("reviewOffers.enabled");

/** Who reviews: the newest model of each lab's best family, so this never goes stale, and Cloudroom's own cheap one. */
const REVIEWERS: Record<string, string> = { "claude-code": "opus", codex: "astra", [GEMINI_AGENT_ID]: "neon", [CLOUDROOM_AGENT_ID]: CLOUDROOM_DEFAULT_MODEL };
/** All the row has room for. */
const MAX_SHOWN = 3;
/** On screen this long, an offer counts as seen. */
const SEEN_SECONDS = 5;
/** How often to ask again while the agent works and has no offer yet. It only reaches this computer's server. */
const ASK_AGAIN_MS = 60_000;
const MOVE_MS = 5_000;

interface Reviewer {
  providerId: string;
  model: string;
  reasoningLevel: ReasoningLevel;
  name: string;
  icon: PlanLimitAgent["icon"];
}

/** Up to 3 other agents this user can review with right now: signed in, not at a limit, and not out of credits. */
function useReviewers(threadId: string, enabled: boolean): Reviewer[] {
  const { agents, cloudroomAgent, agentsLoaded, model: current } = usePlanLimitAgents(threadId, { enabled, only: Object.keys(REVIEWERS) });
  const all = useOutOfCredits() ? agents : [...agents, cloudroomAgent];
  if (!enabled || !agentsLoaded) return [];
  return Object.entries(REVIEWERS).flatMap(([providerId, best]): Reviewer[] => {
    const agent = all.find((entry) => entry?.providerId === providerId);
    const models = agent?.models ?? [];
    const newest = newestModel(models.map(({ model }) => model), best) ?? best;
    // A 1M-context twin can cost extra usage credits, so it only stands in for a missing plain one.
    const plain = newest.replace("[1m]", "");
    const pick = models.find(({ model }) => model === plain) ?? models.find(({ model }) => model === newest);
    // Never the model this thread already runs, like Astra in Cursor.
    if (!agent || !pick || pick.resetsAt !== null || current.includes(plain)) return [];
    // "GPT-6.3-Astra" reads better as "GPT-6.3 Astra".
    const name = providerId === CLOUDROOM_AGENT_ID ? "Cloudroom" : pick.modelLabel.replace(/(\d)-(?=\p{Lu})/gu, "$1 ");
    return [{ providerId, model: pick.model, reasoningLevel: pick.reasoningLevel, name, icon: agent.icon }];
  }).slice(0, MAX_SHOWN);
}

/** "Review with GPT-6.3 Astra", left of the diff count, once an agent did real work (docs/scopes/review-offers.md). The
 *  server decides when. While the agent still works, a click waits in the queue. */
export function ReviewOffer({ threadId, running }: { threadId: string; running: boolean }) {
  const isOn = useAtomValue(reviewOffersEnabledAtom);
  const client = useQueryClient();
  const queryKey = ["review-offer", threadId];
  const { data: isOffered = false } = useQuery({
    queryKey: [...queryKey, running],
    queryFn: async ({ signal }) => {
      const onScreen = client.getQueriesData({ queryKey }).some(([, offered]) => offered === true);
      return (await sdk.cloudroom.reviewOffer({ threadId, onScreen }, signal)).offer;
    },
    enabled: isOn,
    placeholderData: keepPreviousData,
    refetchInterval: ({ state }) => (running && !state.data ? ASK_AGAIN_MS : false),
    refetchOnWindowFocus: false,
    retry: false,
    // The row moves once the diff count loads. A fresh answer survives that; coming back to the thread later asks again.
    staleTime: MOVE_MS,
    gcTime: MOVE_MS,
  });
  // A click hides them at once, also when the row moves while it sends or an older answer is on its way.
  const setOffered = (offered: boolean) => client.cancelQueries({ queryKey }).then(() => client.setQueriesData({ queryKey }, offered));
  const start = useMutation({
    mutationFn: ({ providerId, model, reasoningLevel, name }: Reviewer) =>
      sdk.cloudroom.startReview({ threadId, reviewer: { providerId, model, reasoningLevel, name } }),
    onMutate: () => setOffered(false),
    onError: (error) => {
      void setOffered(true);
      appToast.error("The review didn't start", {
        description: getMutationErrorMessage({ error, fallbackMessage: "Try again in a minute." }),
      });
    },
  });
  const close = useMutation({
    mutationFn: () => sdk.cloudroom.reviewOfferEvent({ threadId, action: "dismissed" }),
    onMutate: () => setOffered(false),
    onSuccess: ({ off }) => {
      if (off) appToast.message("Review buttons are off", { description: "You can turn them back on in Settings → General." });
    },
  });
  const wants = isOn && isOffered;
  const reviewers = useReviewers(threadId, wants);
  const isShown = useCard("review", wants && reviewers.length > 0);

  useEffect(() => {
    if (!isShown) return;
    let seconds = 0;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible" || ++seconds < SEEN_SECONDS) return;
      clearInterval(timer);
      sdk.cloudroom.reviewOfferEvent({ threadId, action: "shown" }).catch(() => {});
    }, 1_000);
    return () => clearInterval(timer);
  }, [isShown, threadId]);

  if (!isShown) return null;
  return (
    // Beside the diff count, the taller buttons center on it. Narrow panes and phones get round logos, and the words shrink
    // first, so nothing slides under the diff count. No fade-in: it would replay each time the row moves.
    <div role="group" aria-label="Get a review" className="flex min-w-0 items-center gap-2 [[data-leading]>&]:-mt-1 [[data-leading]>&]:mb-2">
      <span className="min-w-0 truncate pl-1 text-xs text-muted-foreground">
        {running ? <span className="@max-[42rem]/promptbox-shell:hidden">When done, review with</span> : null}
        <span className={running ? "hidden @max-[42rem]/promptbox-shell:inline" : undefined}>Review with</span>
      </span>
      {reviewers.map((reviewer) => (
        <Tooltip key={reviewer.providerId}>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={`Review with ${reviewer.name}`}
              className="flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-surface-raised-solid px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-state-hover @max-[42rem]/promptbox-shell:w-8 @max-[42rem]/promptbox-shell:px-0"
              onClick={() => start.mutate(reviewer)}
            >
              <reviewer.icon className="size-3.5 shrink-0" />
              <span className="@max-[42rem]/promptbox-shell:hidden">{reviewer.name}</span>
            </button>
          </TooltipTrigger>
          <TooltipContent>{`Review with ${reviewer.name}${running ? " when the agent is done" : ""}`}</TooltipContent>
        </Tooltip>
      ))}
      <button
        type="button"
        aria-label="Dismiss"
        className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
        onClick={() => close.mutate()}
      >
        <Icon name="X" className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
