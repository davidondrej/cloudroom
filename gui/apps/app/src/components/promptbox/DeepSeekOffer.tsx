import { useEffect, useState, type ReactNode } from "react";
import type { ProviderUsage } from "@cloudroom/host-daemon-contract";
import { useQueryClient } from "@tanstack/react-query";
import { useAtom } from "jotai";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  checkUncensoredGate,
  DeepSeekLogo,
  UncensoredGateDialog,
  type UncensoredGateState,
} from "@/components/pickers/UncensoredGateDialog";
import { PromptStackCard } from "@/components/promptbox/banner/PromptStackCard";
import type { ExecutionControlsProps } from "@/components/promptbox/ExecutionControls";
import {
  UNCENSORED_AGENT_ID,
  UNCENSORED_DEFAULT_MODEL,
} from "@/components/thread/timeline/plan-limit-agents";
import { systemUsageLimitsQueryOptions } from "@/hooks/queries/system-queries";
import { createSyncedPreferenceAtom } from "@/lib/ui-preferences/synced-preference-atom";

const SHOW_OVER_PERCENT = 60;
const TYPING_MS = 2_000;
/** Saved on the computer that runs Cloudroom, so its windows and the phone share the wait. */
const SHOW_EVERY_MS = 48 * 60 * 60_000;
const shownAtAtom = createSyncedPreferenceAtom("deepSeekOffer.shownAt");
/** Antigravity and Cursor count other labs' models in a limit of their own, labeled "3P". */
const OWN_MODELS: Record<string, RegExp> = {
  "acp-antigravity": /gemini|default/iu,
  "acp-cursor": /default|auto|composer|grok/iu,
};

/** The fullest plan limit that counts for this model, in percent. Null when the harness reports none. */
function planUsed(
  limits: ProviderUsage | undefined,
  providerId: string,
  model: string,
): number | null {
  if (limits?.status !== "ok") return null;
  const isThirdParty = OWN_MODELS[providerId]?.test(model) === false;
  const used = limits.windows
    .filter(
      ({ label, model: only }) =>
        !/spend/iu.test(label) &&
        /\b3p\b/iu.test(label) === isThirdParty &&
        (isThirdParty ||
          typeof only !== "string" ||
          model.toLowerCase().includes(only)),
    )
    .map((window) => window.usedPercent);
  return used.length > 0 ? Math.round(Math.max(...used)) : null;
}

/** Whether the user typed here. A restored draft doesn't count until they change it. */
function useTyping(text: string): boolean {
  const isEmpty = text.trim() === "";
  const [before, setBefore] = useState(text);
  if (isEmpty && before !== "") setBefore("");
  return !isEmpty && text !== before;
}

/** "Opus 5.5" is Opus, "GPT-6.3-Astra" is Astra. Cursor's "Auto" is no model's name, so that says Cursor. */
function shortModelName(label: string, harness: string): string {
  return (
    label
      .replace(/\(.*?\)/gu, "")
      .split(/[\s-]+/u)
      .find(
        (word) =>
          /^[a-z]{3,}$/iu.test(word) &&
          !/^(gpt|claude|auto|default)$/iu.test(word),
      ) ?? harness
  );
}

/** Offers DeepSeek on our own GPUs once most of a plan is used, only while a new thread is being written, and at most
 *  once every 48 hours (docs/scopes/uncensored.md). Tab or a click switches this thread, and the next new ones, to it. */
export function useDeepSeekOffer({
  text,
  execution,
  hostId,
  enabled,
  loadModels,
  focusPrompt,
}: {
  text: string;
  execution: ExecutionControlsProps;
  /** Another computer that runs this thread, on its own login. */
  hostId: string | undefined;
  enabled: boolean;
  loadModels: (providerId: string) => Promise<unknown>;
  focusPrompt: () => void;
}): {
  isShown: boolean;
  onTabKey: (() => void) | undefined;
  /** Right after the model button. */
  inRow: ReactNode;
  /** On top of the input, where the row has no room: phones and narrow windows. */
  aboveInput: ReactNode;
} {
  const { selectModel } = execution;
  const providerId = execution.provider.selectedId ?? "";
  const model = execution.model.active?.model ?? execution.model.selected;
  const canOffer =
    enabled &&
    selectModel !== undefined &&
    providerId !== "" &&
    providerId !== UNCENSORED_AGENT_ID;
  const typing = useTyping(text);
  const queryClient = useQueryClient();
  const [shownAt, setShownAt] = useAtom(shownAtAtom);
  const [offer, setOffer] = useState<{
    providerId: string;
    model: string;
    used: number;
  } | null>(null);
  const isShown =
    canOffer &&
    typing &&
    offer?.providerId === providerId &&
    offer.model === model;
  if (offer !== null && !isShown) setOffer(null);
  const [gate, setGate] = useState<UncensoredGateState | null>(null);
  const [isSwitching, setIsSwitching] = useState(false);

  useEffect(() => {
    if (!canOffer || !typing || Date.now() - shownAt < SHOW_EVERY_MS) return;
    // Some logins pay for this check with a tiny call, so it waits for the first letter.
    const usage = queryClient
      .fetchQuery(systemUsageLimitsQueryOptions({ hostId, providerId }))
      .catch(() => null);
    let isCurrent = true;
    const timer = window.setTimeout(() => {
      void usage.then((limits) => {
        const used = planUsed(limits?.[providerId], providerId, model);
        if (!isCurrent || used === null || used <= SHOW_OVER_PERCENT) return;
        // So the model button names DeepSeek at once, without a loading flash.
        loadModels(UNCENSORED_AGENT_ID).catch(() => {});
        setOffer({ providerId, model, used });
        setShownAt(Date.now());
      });
    }, TYPING_MS);
    return () => {
      isCurrent = false;
      window.clearTimeout(timer);
    };
  }, [
    canOffer,
    hostId,
    loadModels,
    model,
    providerId,
    queryClient,
    setShownAt,
    shownAt,
    typing,
  ]);

  const pickDeepSeek = () =>
    void selectModel?.({
      providerId: UNCENSORED_AGENT_ID,
      model: UNCENSORED_DEFAULT_MODEL,
    });
  const take = async () => {
    if (isSwitching) return;
    setIsSwitching(true);
    const result = await checkUncensoredGate();
    setIsSwitching(false);
    if (result === "ready") pickDeepSeek();
    else setGate(result);
  };

  const dialog = (
    <UncensoredGateDialog
      gate={gate}
      onClose={() => setGate(null)}
      onGateChange={setGate}
      onAfterClose={focusPrompt}
      onConfirmed={() => {
        setGate(null);
        pickDeepSeek();
      }}
    />
  );
  if (!isShown)
    return {
      isShown,
      onTabKey: undefined,
      inRow: null,
      // The popup keeps its place, so it can fade out after the offer is gone.
      aboveInput: (
        <>
          {null}
          {dialog}
        </>
      ),
    };
  const { used } = offer;

  const options = [...execution.model.options, ...execution.model.moreOptions];
  const name = shortModelName(
    options.find((option) => option.value === model)?.label ?? model,
    execution.provider.options?.find((option) => option.value === providerId)
      ?.label ?? "Plan",
  );
  const status = (
    <span
      className={cn(
        "shrink-0 tabular-nums",
        // The usage panel's colors.
        used >= 95
          ? "text-destructive-text"
          : used >= 80
            ? "text-warning-text"
            : "text-muted-foreground",
      )}
    >
      {used >= 100 ? `${name} limit reached.` : `${name} ${used}% used.`}
    </span>
  );
  const button = (className: string) => (
    <button
      type="button"
      aria-keyshortcuts="Tab"
      // Keeps the caret, and a phone's keyboard, where they are.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => void take()}
      className={cn(
        "flex shrink-0 items-center gap-1 rounded-md bg-foreground/[0.08] px-2 leading-tight text-foreground transition-colors hover:bg-foreground/[0.15]",
        className,
      )}
    >
      Switch to
      <DeepSeekLogo className="size-3.5 shrink-0 text-[#5b78ff]" />
      DeepSeek
      {/* An open @ or / menu keeps Tab for itself, so the key dims. */}
      <kbd
        aria-hidden
        className={cn(
          "-mr-0.5 ml-1 inline-flex h-4 items-center rounded border px-1 font-sans text-[10px] leading-none transition-[background-color,border-color,color,opacity] duration-100 pointer-coarse:hidden [[data-app-composer]:has([data-promptbox-typeahead-menu])_&]:opacity-25",
          isSwitching
            ? "border-foreground/60 bg-foreground/30 text-foreground"
            : "border-foreground/20 text-muted-foreground",
        )}
      >
        Tab
      </kbd>
    </button>
  );

  return {
    isShown,
    onTabKey: () => void take(),
    inRow: (
      <span className="grid h-8 shrink-0 grid-cols-[1fr] items-center pl-5 text-xs leading-tight whitespace-nowrap transition-[grid-template-columns,opacity] duration-500 ease-out motion-reduce:transition-none starting:grid-cols-[0fr] starting:opacity-0 @max-[40rem]/promptbox-shell:hidden">
        <span className="flex min-w-0 items-center gap-2 overflow-hidden">
          {status}
          {button("h-6")}
        </span>
      </span>
    ),
    aboveInput: (
      <>
        <div className="-mb-7 hidden grid-rows-[1fr] transition-[grid-template-rows,margin,opacity] duration-300 ease-out motion-reduce:transition-none starting:mb-0 starting:grid-rows-[0fr] starting:opacity-0 @max-[40rem]/promptbox-shell:grid">
          <div className="min-h-0 overflow-hidden">
            <PromptStackCard className="flex items-center justify-between gap-2 rounded-t-xl rounded-b-none border-b-0 pt-1.5 pr-1.5 pb-[34px] pl-3.5 text-xs leading-tight whitespace-nowrap max-md:pointer-coarse:rounded-t-[26px] max-md:pointer-coarse:pt-2 max-md:pointer-coarse:pr-2 max-md:pointer-coarse:pl-4.5 max-md:pointer-coarse:text-[13px]">
              {status}
              {button(
                "h-7 max-md:pointer-coarse:h-9 max-md:pointer-coarse:rounded-full max-md:pointer-coarse:px-3.5",
              )}
            </PromptStackCard>
          </div>
        </div>
        {dialog}
      </>
    ),
  };
}
