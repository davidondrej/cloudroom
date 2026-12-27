import { useCallback, useEffect, useRef, useState, type SVGProps } from "react";
import { useInRouterContext, useNavigate } from "react-router";
import type { CloudroomUncensoredStatus } from "@cloudroom/sdk";
import { getSettingsRoutePath } from "@cloudroom/client-core";
import { versionsOf } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { refreshLockedModels } from "@/hooks/queries/cloudroom-queries";
import { sdk } from "@/lib/net/sdk";
import { billingUrl, inNativeApp, reportUpgradePromptClick, useUpgradePromptViewed, type UpgradePrompt } from "@/lib/upgrade-prompt";
import { CARD_NOISE_BG, LockedModelCards, lockedModelName } from "./LockedModelCards";

type GlyphProps = SVGProps<SVGSVGElement>;

/** gui/plugins/provider-uncensored/icons/uncensored.svg */
function UncensoredHornedIcon(props: GlyphProps) {
  return (
    <svg viewBox="2 1.7 20 20" fill="currentColor" aria-hidden {...props}>
      <path
        fillRule="evenodd"
        d="M12 6.2a7.4 7.4 0 1 0 0 14.8a7.4 7.4 0 1 0 0-14.8ZM7.3 11.2L11 13C10.9 14.6 9.9 15.3 8.9 15.1C7.6 14.9 7 13.3 7.3 11.2ZM16.7 11.2L13 13C13.1 14.6 14.1 15.3 15.1 15.1C16.4 14.9 17 13.3 16.7 11.2ZM7.5 16.2C9 20 15 20 16.5 16.2C13.6 17.5 10.4 17.5 7.5 16.2Z"
      />
      <path d="M3.6 2.4C3.5 5.6 4.3 8.2 6 10.2L9.8 6.9C7.3 6.4 5 5 3.6 2.4Z" />
      <path d="M20.4 2.4C20.5 5.6 19.7 8.2 18 10.2L14.2 6.9C16.7 6.4 19 5 20.4 2.4Z" />
    </svg>
  );
}

/** gui/plugins/provider-acp/icons/kimi.svg */
function KimiLogo(props: GlyphProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden {...props}>
      <path d="M19.514 7.342C19.711 7.862 19.814 8.413 19.816 8.969C19.816 12.494 15.998 14.697 12.946 12.934C11.529 12.116 10.657 10.605 10.657 8.969C10.657 5.646 14.085 3.431 17.115 4.793C15.26 3.373 12.99 2.607 10.655 2.612C4.772 2.614 0.005 7.381 0 13.265C0.002 19.148 4.772 23.918 10.655 23.92C16.538 23.916 21.306 19.147 21.31 13.265C21.312 11.155 20.687 9.095 19.514 7.342ZM14.841 4.666C14.841 8.191 18.657 10.395 21.709 8.632C23.127 7.814 24 6.302 24 4.666C24 1.14 20.184-1.061 17.13 0.699C15.714 1.519 14.841 3.03 14.841 4.666" />
    </svg>
  );
}

/** DeepSeek and Qwen marks from @lobehub/icons-static-svg (MIT). */
export function DeepSeekLogo(props: GlyphProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden {...props}>
      <path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" />
    </svg>
  );
}

const SONAR_ARCS = Array.from({ length: 12 }, (_, i) => ({
  r: 24 + i * 20,
  opacity: 0.27 * (1 - i / 12),
}));

/** The main button. During a sale the website reports (`sale`), a red bar on top counts down to its end (David,
 *  2026-12-26, design 4 of 4, ADR 20261226-145245). Then the normal price is back by itself. */
function UpgradeToPro({ sale, where, onClick }: { sale: CloudroomUncensoredStatus["sale"]; where: UpgradePrompt; onClick: () => void }) {
  const [now, setNow] = useState(Date.now);
  const minutes = sale ? Math.ceil((Date.parse(sale.endsAt) - now) / 60_000) : 0;
  const days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60);
  const deal = minutes > 0 ? sale : undefined, ticking = Boolean(deal);
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [ticking]);
  return (
    <a
      href={billingUrl(where)}
      target="_blank"
      rel="noreferrer"
      onClick={onClick}
      className="block w-full overflow-hidden rounded-[12px] bg-white text-[16px] tracking-[-0.012em] text-[#0a0a0c] shadow-[0_1px_0_rgba(0,0,0,0.5),0_10px_30px_-18px_rgba(255,255,255,0.22)] transition-[background-color,transform] duration-150 hover:bg-[#e8e8ec] active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
    >
      {deal && (
        <span className="flex h-[30px] items-center justify-between bg-[#d92c27] pl-5 pr-[18px] text-[13px] font-[620] tracking-[-0.003em] text-white">
          {deal.name}
          <span className="tabular-nums">Ends in {days > 0 && `${days}d `}{(days > 0 || hours > 0) && `${hours}h `}{minutes % 60}m</span>
        </span>
      )}
      <span className="flex h-[54px] items-center pl-5 pr-[18px]">
        <span className="font-[640]">Upgrade to Pro</span>
        <span className="relative top-[0.5px] ml-auto mr-3 text-[14.5px] font-medium text-[#0a0a0c]/64">
          {deal
            ? <><b className="font-[640] text-[#0a0a0c]">${deal.usd} first month</b>, then $50</>
            : <><b className="font-[640] text-[#0a0a0c]">$50/mo</b> · 55,000 credits</>}
        </span>
        <Icon name="ArrowUpRight" className="size-4 shrink-0" aria-hidden />
      </span>
    </a>
  );
}

export type UncensoredGateState =
  | { kind: "signed_out" }
  | { kind: "ineligible"; status: CloudroomUncensoredStatus }
  | { kind: "confirm"; status: CloudroomUncensoredStatus }
  | { kind: "error"; message: string }
  /** Not Uncensored: one of Cloudroom's paid models, which Free can't use without extra credits (docs/scopes/cloudroom-agent.md).
   *  The same pop-up sells it, in its own words. */
  | { kind: "locked_model"; model: string; sale?: CloudroomUncensoredStatus["sale"] };

/** Asks again before it sells: the account may have paid a moment ago. The sale on Pro comes from the Uncensored check. */
export async function checkLockedModel(model: string): Promise<UncensoredGateState | "ready"> {
  const [locked, sale] = await Promise.all([
    refreshLockedModels().catch(() => [model]),
    sdk.cloudroom.uncensored({ action: "refresh" }).then((status) => status.sale, () => undefined),
  ]);
  return versionsOf(model, locked.map((id) => ({ id }))).length > 0 ? { kind: "locked_model", model, sale } : "ready";
}

export async function checkUncensoredGate(
  refresh = false,
): Promise<UncensoredGateState | "ready"> {
  try {
    let status = await sdk.cloudroom.uncensored(
      refresh ? { action: "refresh" } : undefined,
    );
    if (!status.eligible && !refresh) {
      status = await sdk.cloudroom.uncensored({ action: "refresh" });
    }
    if (!status.eligible) return { kind: "ineligible", status };
    if (!status.accepted) return { kind: "confirm", status };
    return "ready";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/sign in/i.test(message)) return { kind: "signed_out" };
    return { kind: "error", message };
  }
}

export function useUncensoredSubmitGate(selectedProviderId: string) {
  const [gate, setGate] = useState<UncensoredGateState | null>(null);
  const [lastProviderId, setLastProviderId] = useState(selectedProviderId);
  if (selectedProviderId !== lastProviderId) {
    setLastProviderId(selectedProviderId);
    if (gate !== null) setGate(null);
  }
  const genRef = useRef(0);
  useEffect(() => {
    genRef.current += 1;
    return () => {
      genRef.current += 1;
    };
  }, [selectedProviderId]);
  const checkBeforeSubmit = useCallback(async (): Promise<boolean> => {
    if (selectedProviderId !== "uncensored") return true;
    const gen = genRef.current;
    const result = await checkUncensoredGate();
    if (genRef.current !== gen) return false;
    // If the check fails (e.g. transient outage), let the server enforce the gate.
    if (result === "ready" || result.kind === "error") return true;
    setGate(result);
    return false;
  }, [selectedProviderId]);
  return { gate, setGate, checkBeforeSubmit };
}

export function UncensoredGateDialog({
  gate,
  inRouter,
  onClose,
  onGateChange,
  onConfirmed,
  onAfterClose,
}: {
  gate: UncensoredGateState | null;
  inRouter?: boolean;
  onClose: () => void;
  onGateChange: (next: UncensoredGateState) => void;
  onConfirmed: () => void;
  /** Puts focus back, for a caller with no trigger button. */
  onAfterClose?: () => void;
}) {
  const routerPresent = useInRouterContext();
  const canNavigate = inRouter ?? routerPresent;
  const [over18, setOver18] = useState(false);
  const [lawful, setLawful] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastKind, setLastKind] = useState(gate?.kind);
  const pendingBillingRef = useRef(false);
  // Keeps its content while it fades out.
  const [shownGate, setShownGate] = useState(gate);
  if (gate !== null && gate !== shownGate) setShownGate(gate);
  const lockedModel = shownGate?.kind === "locked_model" ? shownGate.model : null;
  const where = lockedModel ? "locked_model" : "uncensored_gate";
  const isOffer = gate !== null && gate.kind !== "error";
  useUpgradePromptViewed(isOffer ? where : null, isOffer && gate.kind !== "locked_model" ? gate.kind : undefined);

  const handleDismiss = () => {
    if (isOffer) reportUpgradePromptClick(where, "dismissed");
    onClose();
  };

  if (gate?.kind !== lastKind) {
    setLastKind(gate?.kind);
    if (gate !== null) {
      setOver18(false);
      setLawful(false);
      setBusy(false);
      setError(null);
    }
  }

  useEffect(() => {
    if (gate?.kind !== "ineligible" && gate?.kind !== "locked_model") {
      pendingBillingRef.current = false;
      return;
    }
    const check = () => gate.kind === "locked_model" ? checkLockedModel(gate.model) : checkUncensoredGate(true);
    const onFocus = () => {
      if (!pendingBillingRef.current) return;
      pendingBillingRef.current = false;
      void check().then((next) => {
        if (next === "ready") return onConfirmed();
        // Not paid yet, or the payment is still on its way: the next return asks again.
        pendingBillingRef.current = true;
        onGateChange(next);
      });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [gate, onConfirmed, onGateChange]);

  const handleRefresh = async () => {
    setBusy(true);
    setError(null);
    const next = await checkUncensoredGate(true);
    setBusy(false);
    if (next === "ready") {
      onConfirmed();
      return;
    }
    onGateChange(next);
  };

  const handleAccept = async () => {
    if (!over18 || !lawful || busy) return;
    setBusy(true);
    setError(null);
    try {
      await sdk.cloudroom.uncensored({ action: "accept" });
      reportUpgradePromptClick("uncensored_gate", "confirmed");
      onConfirmed();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const nativeApp = inNativeApp();
  const sells = shownGate?.kind === "ineligible" || shownGate?.kind === "locked_model";
  const isFlagshipPaywall = sells && !nativeApp;

  return (
    <Dialog open={gate !== null} onOpenChange={(open) => { if (!open) handleDismiss(); }}>
      <DialogContent
        onAfterCloseAutoFocus={onAfterClose}
        hideCloseButton={isFlagshipPaywall}
        overlayClassName={isFlagshipPaywall ? "bg-black/50" : undefined}
        className={
          isFlagshipPaywall
            ? "block w-[min(820px,calc(100vw-2rem))] max-w-none gap-0 overflow-hidden border-0 bg-[#111112] p-0 text-[#ececee] antialiased shadow-[0_0_0_1px_rgba(255,255,255,0.12),0_60px_140px_-30px_#000,0_30px_60px_-24px_rgba(0,0,0,0.8)] sm:rounded-[18px] md:h-[520px] md:w-[820px]"
            : shownGate?.kind === "confirm"
              ? "sm:max-w-[440px]"
              : "sm:max-w-[420px]"
        }
      >
        {shownGate?.kind === "confirm" ? (
          <>
            <DialogHeader className="gap-1.5">
              <div className="flex items-center gap-2.5">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface-recessed text-foreground">
                  <UncensoredHornedIcon className="size-[18px]" />
                </div>
                <DialogTitle>Enable Uncensored</DialogTitle>
              </div>
              <DialogDescription className="text-[13px] leading-relaxed">
                Models won&apos;t refuse prompts. Prompts go to Uncensored&apos;s inference providers (Venice AI, Abliterator, Silk Compute, Morph, or Cloudroom GPUs), and Cloudroom checks requests for abuse.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-2 py-0.5 text-[13px]">
              <div className="rounded-md border border-border/60 bg-surface-recessed/70 px-3 py-2.5 leading-snug">
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-start gap-2">
                    <Icon name="Check" className="mt-0.5 size-3.5 shrink-0 text-emerald-400" aria-hidden />
                    <span className="text-foreground">Coding &amp; automation with zero false refusals</span>
                  </div>
                  <div className="flex items-start gap-2">
                    <Icon name="Check" className="mt-0.5 size-3.5 shrink-0 text-emerald-400" aria-hidden />
                    <span className="text-foreground">Authorized pentesting, red-teaming &amp; exploit PoCs</span>
                  </div>
                  <div className="flex items-start gap-2">
                    <Icon name="Check" className="mt-0.5 size-3.5 shrink-0 text-emerald-400" aria-hidden />
                    <span className="text-foreground">Reverse engineering, CTFs &amp; unfiltered research</span>
                  </div>
                </div>
                <div className="my-2.5 border-t border-border/60" />
                <div className="flex items-start gap-2">
                  <Icon name="X" className="mt-0.5 size-3.5 shrink-0 text-destructive-text" aria-hidden />
                  <span className="text-muted-foreground">
                    CSAM, NSFW, drug/weapon recipes, spam, crypto&nbsp;mining, unauthorized attacks
                  </span>
                </div>
              </div>
              <label className="flex cursor-pointer items-center gap-2.5 rounded-md bg-surface-recessed px-3 py-2.5 text-sm">
                <Checkbox
                  checked={over18}
                  onCheckedChange={(v) => setOver18(v === true)}
                />
                <span>I am 18 or older</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2.5 rounded-md bg-surface-recessed px-3 py-2.5 text-sm">
                <Checkbox
                  checked={lawful}
                  onCheckedChange={(v) => setLawful(v === true)}
                />
                <span>
                  I&apos;ll follow the{" "}
                  <a
                    href="https://www.cloudroom.dev/terms"
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2"
                  >
                    Terms
                  </a>{" "}
                  (bans have no refund)
                </span>
              </label>
              {error ? <p className="text-xs text-destructive-text">{error}</p> : null}
            </div>
            <DialogFooter className="sm:items-center sm:justify-between">
              {!nativeApp && <a
                href="https://www.cloudroom.dev/docs/cloud-credits#uncensored-models"
                target="_blank"
                rel="noreferrer"
                className="text-xs text-muted-foreground underline underline-offset-2"
              >
                Model pricing
              </a>}
              <div className="flex items-center gap-2">
                <Button type="button" variant="secondary" onClick={handleDismiss} disabled={busy}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={() => void handleAccept()}
                  disabled={!over18 || !lawful || busy}
                >
                  {busy ? "Enabling..." : "Enable Uncensored"}
                </Button>
              </div>
            </DialogFooter>
          </>
        ) : sells && !nativeApp ? (
          /* Dual Flagship Bento paywall (David, 2026-12-18, option 1). Never shown in the native app (App Review 3.1.3(f)). */
          <div className="relative grid h-full grid-cols-1 md:grid-cols-[476px_344px]">
            <section className="flex flex-col justify-between gap-7 px-6 py-7 md:gap-0 md:px-10 md:pt-10 md:pb-[38px]">
              <header>
                <span
                  className="grid size-12 place-items-center rounded-[13px] text-[#f6f6f8]"
                  style={{
                    background: "linear-gradient(180deg,#2b2b2e,#1b1b1d)",
                    boxShadow:
                      "inset 0 1px 0 rgba(255,255,255,0.15),inset 0 0 0 1px rgba(255,255,255,0.07),0 10px 24px -10px #000",
                  }}
                >
                  {lockedModel ? (
                    <Icon name="SquareLock02" className="size-[25px]" aria-hidden />
                  ) : (
                    <UncensoredHornedIcon className="size-[27px]" />
                  )}
                </span>
                <DialogTitle className="mt-[26px] text-[35px] leading-[40px] font-[620] tracking-[-0.034em] text-[#f3f3f4]">
                  Unlock {lockedModel ? lockedModelName(lockedModel) : "Uncensored"}
                </DialogTitle>
                <DialogDescription className="mt-2.5 text-[15.5px] leading-[23px] tracking-[-0.008em] text-[#a5a5ab]">
                  {lockedModel ? "And every other model in Cloudroom." : "Private models that never refuse authorized work."}
                </DialogDescription>
              </header>
              <div>
                <UpgradeToPro
                  sale={shownGate.kind === "locked_model" ? shownGate.sale : shownGate.status.sale}
                  where={where}
                  onClick={() => {
                    pendingBillingRef.current = true;
                    reportUpgradePromptClick(where, "plan");
                  }}
                />
                <div className="mt-[26px] mb-[11px] flex items-center justify-between text-[13px] leading-[18px] tracking-[-0.003em]">
                  <span className="text-[#b4b4ba]">Or one-time Cloud Credits</span>
                  <span className="text-[#898990]">No subscription</span>
                </div>
                {/* One click per amount, $20 default, no $10 button (David, 2026-12-16, option 1A). $200 since ADR 20261226-151755. */}
                <div className="grid grid-cols-4 gap-2.5">
                  {[20, 50, 100, 200].map((usd) => (
                    <a
                      key={usd}
                      href={billingUrl(where, usd * 1000)}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`Add $${usd} of credits`}
                      onClick={() => {
                        pendingBillingRef.current = true;
                        reportUpgradePromptClick(where, "credits");
                      }}
                      className={cn(
                        "inline-flex h-12 items-center justify-center rounded-[11px] border text-[16px] tracking-[-0.012em] tabular-nums transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40",
                        usd === 20
                          ? "border-white bg-white/[0.08] font-[640] text-white shadow-[inset_0_0_0_0.5px_#ffffff] hover:bg-white/[0.14]"
                          : "border-white/15 bg-transparent font-[560] text-[#dcdce0] hover:border-white/30 hover:bg-white/[0.05] hover:text-white",
                      )}
                    >
                      ${usd}
                    </a>
                  ))}
                </div>
              </div>
            </section>
            <section
              className="relative isolate grid content-end gap-y-2 overflow-hidden px-[18px] pb-[18px] pt-[56px] md:grid-rows-[188px_188px_52px] md:pt-0"
              style={{
                background:
                  "radial-gradient(360px 250px at 62% 28%,rgba(77,107,254,0.28),transparent 72%),radial-gradient(360px 230px at 40% 74%,rgba(34,180,230,0.15),transparent 72%),#07080c",
                boxShadow: "inset 1px 0 0 rgba(255,255,255,0.08)",
              }}
            >
              {lockedModel ? <LockedModelCards model={lockedModel} /> : <>
              <p className="absolute left-[22px] top-[14px] flex h-8 items-center text-[13px] font-[550] tracking-[-0.004em] text-[#b1b3bd]">
                Uncensored models
              </p>
              <article
                className="relative min-h-[188px] overflow-hidden rounded-[18px] px-[18px] py-[17px] text-white md:min-h-0"
                style={{
                  background:
                    "radial-gradient(70% 85% at 100% -6%,#c4cfff 0%,#8ea3ff 16%,rgba(96,123,255,0.55) 38%,transparent 70%),radial-gradient(90% 90% at -6% 112%,#04082e 0%,rgba(6,11,66,0.86) 38%,transparent 78%),linear-gradient(155deg,#3f5bff,#2a41e6 40%,#1626a6 74%,#0b1468)",
                  boxShadow:
                    "inset 0 1px 0 rgba(255,255,255,0.5),inset 0 0 0 1px rgba(255,255,255,0.15),0 18px 36px -26px #4D6BFE",
                }}
              >
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-0 opacity-[0.09] mix-blend-overlay"
                  style={{ backgroundImage: CARD_NOISE_BG }}
                />
                <svg
                  className="pointer-events-none absolute inset-0 h-full w-full"
                  viewBox="0 0 308 188"
                  preserveAspectRatio="xMaxYMax slice"
                  fill="none"
                  stroke="#fff"
                  strokeWidth="1"
                  aria-hidden
                >
                  {SONAR_ARCS.map(({ r, opacity }) => (
                    <circle key={r} cx="308" cy="188" r={r} strokeOpacity={opacity} />
                  ))}
                </svg>
                <div className="relative flex items-center justify-between">
                  <span
                    className="grid size-11 place-items-center rounded-[13px] bg-white/[0.17]"
                    style={{
                      boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.22),inset 0 1px 0 rgba(255,255,255,0.25)",
                    }}
                  >
                    <DeepSeekLogo className="size-[27px]" />
                  </span>
                  <span
                    className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full bg-[rgba(4,8,38,0.46)] pl-[9px] pr-3 text-[13px] font-[640] tracking-[-0.005em] text-white"
                    style={{ boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.32)" }}
                  >
                    <UncensoredHornedIcon className="size-4" />
                    Uncensored
                  </span>
                </div>
                <h3 className="absolute bottom-[43px] left-4 m-0 whitespace-nowrap text-[36px] leading-[44px] font-[690] tracking-[-0.048em] text-white sm:text-[41px]">
                  DeepSeek 1214
                </h3>
                <p className="absolute bottom-[18px] left-[18px] m-0 flex items-center text-[13.5px] leading-[18px] font-[560] text-[#dfe5ff]">
                  Daily default
                  <span className="mx-2 size-[3px] rounded-full bg-current opacity-60" aria-hidden />
                  552B
                  <span className="mx-2 size-[3px] rounded-full bg-current opacity-60" aria-hidden />
                  256K context
                </p>
              </article>
              <article
                className="relative min-h-[188px] overflow-hidden rounded-[18px] px-[18px] py-[17px] text-white md:min-h-0"
                style={{
                  background:
                    "radial-gradient(70% 85% at 100% -6%,#d2f5ff 0%,#83ddf8 15%,rgba(40,176,222,0.6) 40%,transparent 72%),radial-gradient(90% 90% at -6% 112%,#011824 0%,rgba(2,32,48,0.88) 38%,transparent 78%),linear-gradient(155deg,#169fcb,#0c7fa9 40%,#07587a 74%,#043850)",
                  boxShadow:
                    "inset 0 1px 0 rgba(255,255,255,0.5),inset 0 0 0 1px rgba(255,255,255,0.15),0 18px 36px -26px #22C3EC",
                }}
              >
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-0 opacity-[0.09] mix-blend-overlay"
                  style={{ backgroundImage: CARD_NOISE_BG }}
                />
                <div
                  aria-hidden
                  className="pointer-events-none absolute -bottom-10 -right-[42px] size-[170px] rounded-full"
                  style={{
                    background:
                      "radial-gradient(circle at 32% 24%,rgba(205,244,255,0.6),rgba(96,205,240,0.32) 30%,rgba(16,110,150,0.22) 58%,rgba(4,48,70,0.12) 78%)",
                    boxShadow: "inset 0 1px 0 rgba(255,255,255,0.4),inset 14px 16px 34px rgba(190,240,255,0.18)",
                    WebkitMaskImage: "linear-gradient(195deg,#000 38%,rgba(0,0,0,0.34) 82%)",
                    maskImage: "linear-gradient(195deg,#000 38%,rgba(0,0,0,0.34) 82%)",
                  }}
                />
                <div className="relative flex items-center justify-between">
                  <span
                    className="grid size-11 place-items-center rounded-[13px] bg-white/[0.17]"
                    style={{
                      boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.22),inset 0 1px 0 rgba(255,255,255,0.25)",
                    }}
                  >
                    <KimiLogo className="size-[27px]" />
                  </span>
                  <span
                    className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full bg-[rgba(1,24,36,0.46)] pl-[9px] pr-3 text-[13px] font-[640] tracking-[-0.005em] text-white"
                    style={{ boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.32)" }}
                  >
                    <UncensoredHornedIcon className="size-4" />
                    Abliterated
                  </span>
                </div>
                <h3 className="absolute bottom-[43px] left-4 m-0 whitespace-nowrap text-[36px] leading-[44px] font-[690] tracking-[-0.048em] text-white sm:text-[41px]">
                  Kimi K3.1 Pro
                </h3>
                <p className="absolute bottom-[18px] left-[18px] m-0 flex items-center text-[13.5px] leading-[18px] font-[560] text-[#dcf6ff]">
                  Deep cyber
                  <span className="mx-2 size-[3px] rounded-full bg-current opacity-60" aria-hidden />
                  2.8T
                  <span className="mx-2 size-[3px] rounded-full bg-current opacity-60" aria-hidden />
                  256K context
                </p>
              </article>
              <article
                className="flex h-[52px] items-center gap-[9px] rounded-[16px] px-4"
                style={{
                  background: "linear-gradient(90deg,#15111f,#0d0c13 70%)",
                  boxShadow: "inset 0 2px 8px rgba(0,0,0,0.7),inset 0 0 0 1px rgba(255,255,255,0.055)",
                }}
              >
                <h4 className="m-0 text-[13.5px] font-[590] tracking-[-0.012em] text-[#b9aedb]">GLM 5.3</h4>
                <span className="text-[12.5px] text-[#8f86ae]">Abliterated</span>
                <small className="ml-auto text-[12.5px] text-[#8b8a97]">+ GLM 5.3 Flash</small>
              </article>
              </>}
            </section>
            <DialogClose
              aria-label="Close"
              className="absolute right-[14px] top-[14px] z-10 grid size-8 cursor-pointer place-items-center rounded-[10px] bg-[rgba(18,19,26,0.8)] text-white shadow-[inset_0_0_0_1px_rgba(255,255,255,0.2),inset_0_1px_0_rgba(255,255,255,0.1),0_4px_14px_rgba(0,0,0,0.45)] transition-colors hover:bg-[rgba(32,34,46,0.92)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
            >
              <Icon name="X" className="size-[19px]" aria-hidden />
            </DialogClose>
          </div>
        ) : sells ? (
          /* Neutral native-app requirement view: no prices or purchase links (App Review 3.1.3(f), #4746). */
          <>
            <DialogHeader className="gap-1.5">
              <div className="flex items-center gap-2.5">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface-recessed text-foreground">
                  <Icon name="Lock" className="size-4" aria-hidden />
                </div>
                <DialogTitle>Unlock {lockedModel ? lockedModelName(lockedModel) : "Uncensored"}</DialogTitle>
              </div>
              <DialogDescription>Requires either of the following:</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-2 py-0.5 text-sm">
              <div className="flex items-center gap-2.5 rounded-md bg-surface-recessed px-3 py-2.5">
                <Icon name="Zap" className="size-4 shrink-0 text-primary-text" aria-hidden />
                <span className="font-medium text-foreground">Any paid Cloudroom plan</span>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-md bg-surface-recessed px-3 py-2.5">
                <div className="flex items-center gap-2.5">
                  <Icon name="CreditCard" className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="text-foreground">Cloud Credits</span>
                </div>
              </div>
            </div>
          </>
        ) : shownGate?.kind === "signed_out" ? (
          <>
            <DialogHeader>
              <DialogTitle>Sign in to use Uncensored</DialogTitle>
              <DialogDescription>
                Uncensored uses Cloud Credits. Rates vary by model.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={handleDismiss}>
                Cancel
              </Button>
              {canNavigate ? <OpenAccountSettingsButton onClose={onClose} /> : null}
            </DialogFooter>
          </>
        ) : shownGate?.kind === "error" ? (
          <>
            <DialogHeader>
              <DialogTitle>Uncensored is unavailable</DialogTitle>
              <DialogDescription>{shownGate.message}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={onClose}>
                Close
              </Button>
              <Button
                type="button"
                onClick={() => void handleRefresh()}
                disabled={busy}
              >
                {busy ? "Checking..." : "Retry"}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function OpenAccountSettingsButton({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  return (
    <Button
      type="button"
      onClick={() => {
        onClose();
        void navigate(getSettingsRoutePath("account"));
      }}
    >
      Open Account Settings
    </Button>
  );
}
