import { useEffect, useState, type ReactNode } from "react";
import { useAtom } from "jotai";
import { z } from "zod";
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
import { useOutOfCredits } from "@/hooks/queries/cloudroom-queries";
import { sdk } from "@/lib/net/sdk";
import { createSyncedPreferenceAtom } from "@/lib/settings/synced";

const SHOW_OVER_PERCENT = 60;
const TYPING_MS = 2_000;
/** Saved on the computer that runs Cloudroom, so its windows and the phone share the wait. */
const SHOW_EVERY_MS = 48 * 60 * 60_000;
const shownAtAtom = createSyncedPreferenceAtom("deepSeekOffer.shownAt");
/** Antigravity, Cursor and Grok Build count other labs' models in a limit of their own, labeled "3P". The X Subscription
 *  has none: those models are paid from credit. */
const OWN_MODELS: Record<string, RegExp> = {
  "acp-antigravity": /gemini|default/iu,
  "acp-cursor": /default|auto|composer|grok/iu,
  "acp-grok": /default|auto|composer|grok/iu,
};

const savedUsageSchema = z.object({
  machines: z.array(z.object({
    id: z.string(),
    status: z.string(),
    primary: z.boolean().optional(),
    providers: z.array(z.object({
      providerId: z.string(),
      inUse: z.boolean().optional(),
      usage: z.object({ windows: z.array(z.object({ label: z.string(), usedPercent: z.number() })).optional() }).nullable(),
    })),
  })),
});

/** The fullest plan limit that counts for this model, in percent. 0 when the harness reports none. Reads the usage
 *  panel's saved numbers: the panel decides when to ask a provider again, because Claude throttles those checks. */
async function planUsed(providerId: string, model: string, hostId: string | undefined) {
  const { machines } = await sdk.plugins.callRpc({
    pluginId: "provider-usage",
    method: "getUsage",
    input: { force: false, machineIds: null, providerId, maxAgeMs: 15 * 60_000 },
    outputSchema: savedUsageSchema,
  });
  const login = machines
    .find(({ id, status, primary }) => status === "connected" && (hostId === undefined ? primary : id === hostId))
    ?.providers.find((entry) => entry.providerId === providerId && entry.inUse !== false);
  const isThirdParty = OWN_MODELS[providerId]?.test(model) === false;
  const used = (login?.usage?.windows ?? []).filter(({ label }) => {
    // "Weekly · Fable" only counts for Fable.
    const only = label.split(" · ")[1]?.toLowerCase();
    return (
      !/spend/iu.test(label) &&
      (only === "3p") === isThirdParty &&
      (isThirdParty || !only || model.toLowerCase().includes(only))
    );
  });
  return Math.round(Math.max(0, ...used.map((window) => window.usedPercent)));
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
  const outOfCredits = useOutOfCredits();
  const [shownAt, setShownAt] = useAtom(shownAtAtom);
  const [offer, setOffer] = useState<{
    key: string;
    used: number;
    access: UncensoredGateState | "ready";
  } | null>(null);
  const key = `${hostId} ${providerId} ${model}`;
  const isShown = canOffer && typing && offer?.key === key;
  if (offer !== null && !isShown) setOffer(null);
  const [gate, setGate] = useState<UncensoredGateState | null>(null);

  useEffect(() => {
    if (!canOffer || !typing || Date.now() - shownAt < SHOW_EVERY_MS) return;
    let isCurrent = true;
    const load = async () => {
      const used = await planUsed(providerId, model, hostId);
      if (!isCurrent || used <= SHOW_OVER_PERCENT) return;
      // Asked before the offer shows, so Tab switches at once and a quick Enter can't send to the old model.
      const access = await checkUncensoredGate();
      const kind = access === "ready" ? access : access.kind;
      // Without credits a message would only fail. Without access, the unlock screen comes first.
      if (!isCurrent || kind === "error" || (outOfCredits && kind !== "ineligible")) return;
      // So the model button names DeepSeek at once, without a loading flash.
      loadModels(UNCENSORED_AGENT_ID).catch(() => {});
      setOffer({ key, used, access });
      setShownAt(Date.now());
    };
    const timer = window.setTimeout(() => {
      load().catch(() => {});
    }, TYPING_MS);
    return () => {
      isCurrent = false;
      window.clearTimeout(timer);
    };
  }, [
    canOffer,
    hostId,
    key,
    loadModels,
    model,
    outOfCredits,
    providerId,
    setShownAt,
    shownAt,
    typing,
  ]);

  const pickDeepSeek = () =>
    void selectModel?.({
      providerId: UNCENSORED_AGENT_ID,
      model: UNCENSORED_DEFAULT_MODEL,
    });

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
  const { used, access } = offer;
  const take = () => (access === "ready" ? pickDeepSeek() : setGate(access));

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
      onClick={take}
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
        className="-mr-0.5 ml-1 inline-flex h-4 items-center rounded border border-foreground/20 px-1 font-sans text-[10px] leading-none text-muted-foreground transition-opacity duration-100 pointer-coarse:hidden [[data-app-composer]:has([data-promptbox-typeahead-menu])_&]:opacity-25"
      >
        Tab
      </kbd>
    </button>
  );

  return {
    isShown,
    onTabKey: take,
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
