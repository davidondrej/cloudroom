import { useCallback, useEffect, useRef, useState } from "react";
import { useInRouterContext, useNavigate } from "react-router";
import type { CloudroomUncensoredStatus } from "@cloudroom/sdk";
import { getSettingsRoutePath } from "@/lib/route-paths";
import { Button } from "@cloudroom/shared-ui/button";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { sdk } from "@/lib/sdk";
import { billingUrl, inNativeApp, reportUpgradePromptClick, useUpgradePromptViewed } from "@/lib/upgrade-prompt";

export type UncensoredGateState =
  | { kind: "signed_out" }
  | { kind: "ineligible"; status: CloudroomUncensoredStatus }
  | { kind: "confirm"; status: CloudroomUncensoredStatus }
  | { kind: "error"; message: string };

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
    // The check needs the Mac; if it fails (say, Mac off), let the server enforce the gate.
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
}: {
  gate: UncensoredGateState | null;
  inRouter?: boolean;
  onClose: () => void;
  onGateChange: (next: UncensoredGateState) => void;
  onConfirmed: () => void;
}) {
  const routerPresent = useInRouterContext();
  const canNavigate = inRouter ?? routerPresent;
  const [over18, setOver18] = useState(false);
  const [lawful, setLawful] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastKind, setLastKind] = useState(gate?.kind);
  const pendingBillingRef = useRef(false);
  const gateStep = gate && gate.kind !== "error" ? gate.kind : undefined;
  useUpgradePromptViewed(gateStep ? "uncensored_gate" : null, gateStep);

  const handleDismiss = () => {
    if (gateStep) reportUpgradePromptClick("uncensored_gate", "dismissed");
    onClose();
  };

  if (gate?.kind !== lastKind) {
    setLastKind(gate?.kind);
    setOver18(false);
    setLawful(false);
    setBusy(false);
    setError(null);
  }

  useEffect(() => {
    if (gate?.kind !== "ineligible") {
      pendingBillingRef.current = false;
      return;
    }
    const onFocus = () => {
      if (!pendingBillingRef.current) return;
      pendingBillingRef.current = false;
      void checkUncensoredGate(true).then((next) => {
        if (next === "ready") onConfirmed();
        else onGateChange(next);
      });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [gate?.kind, onConfirmed, onGateChange]);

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

  return (
    <Dialog open={gate !== null} onOpenChange={(open) => { if (!open) handleDismiss(); }}>
      <DialogContent className="sm:max-w-[420px]">
        {gate?.kind === "confirm" ? (
          <>
            <DialogHeader className="gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-destructive/15 text-destructive-text">
                  <Icon name="AlertTriangle" className="size-4" aria-hidden />
                </div>
                <DialogTitle>Uncensored models</DialogTitle>
              </div>
              <DialogDescription className="sr-only">
                No guardrails or content filters. You are responsible for every prompt and output.
              </DialogDescription>
              <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs leading-relaxed text-destructive-text">
                ⚠️ No guardrails or content filters. You are responsible for every prompt and output.
              </div>
            </DialogHeader>
            <div className="flex flex-col gap-2 py-0.5 text-sm">
              <label className="flex cursor-pointer items-center gap-2.5 rounded-md bg-surface-recessed px-3 py-2.5">
                <Checkbox
                  checked={over18}
                  onCheckedChange={(v) => setOver18(v === true)}
                />
                <span>I am 18 or older.</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2.5 rounded-md bg-surface-recessed px-3 py-2.5">
                <Checkbox
                  checked={lawful}
                  onCheckedChange={(v) => setLawful(v === true)}
                />
                <span>
                  Lawful use only: defensive security, like pen testing and hardening my own code (
                  <a
                    href="https://www.cloudroom.dev/terms"
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2"
                  >
                    Terms
                  </a>
                  ).
                </span>
              </label>
              {error ? <p className="text-xs text-destructive-text">{error}</p> : null}
            </div>
            <DialogFooter className="sm:items-center sm:justify-between">
              {!inNativeApp() && <a
                href="https://www.cloudroom.dev/docs/cloud-credits#uncensored-models"
                target="_blank"
                rel="noreferrer"
                className="text-xs text-muted-foreground underline underline-offset-2"
              >
                Model pricing
              </a>}
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" onClick={handleDismiss} disabled={busy}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => void handleAccept()}
                  disabled={!over18 || !lawful || busy}
                >
                  {busy ? "Enabling..." : "I understand, enable"}
                </Button>
              </div>
            </DialogFooter>
          </>
        ) : gate?.kind === "ineligible" ? (
          <>
            <DialogHeader className="gap-1.5">
              <div className="flex items-center gap-2.5">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface-recessed text-foreground">
                  <Icon name="Lock" className="size-4" aria-hidden />
                </div>
                <DialogTitle>Unlock Uncensored</DialogTitle>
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
                {/* One click per amount, $20 default, no $10 button (David, 2026-12-16, option 1A). None in the
                    native app (App Review 3.1.3(f), Google Play payments, #4746). */}
                {!inNativeApp() && <div className="flex items-center gap-1.5">
                  {[20, 50, 100].map((usd) => (
                    <Button
                      key={usd}
                      type="button"
                      variant="outline"
                      size="sm"
                      asChild
                      className={usd === 20 ? "border-primary text-primary-text" : undefined}
                    >
                      <a
                        href={billingUrl("uncensored_gate", usd * 1000)}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`Add $${usd} of credits`}
                        onClick={() => {
                          pendingBillingRef.current = true;
                          reportUpgradePromptClick("uncensored_gate", "credits");
                        }}
                      >
                        ${usd}
                      </a>
                    </Button>
                  ))}
                </div>}
              </div>
            </div>
            {/* No purchase links in the native app (App Review 3.1.3(f)). */}
            {!inNativeApp() && <DialogFooter>
              <Button type="button" asChild>
                <a
                  href={billingUrl("uncensored_gate")}
                  target="_blank"
                  rel="noreferrer"
                  onClick={() => {
                    pendingBillingRef.current = true;
                    reportUpgradePromptClick("uncensored_gate", "plan");
                  }}
                >
                  Upgrade plan
                  <Icon name="ArrowUpRight" className="size-3.5" aria-hidden />
                </a>
              </Button>
            </DialogFooter>}
          </>
        ) : gate?.kind === "signed_out" ? (
          <>
            <DialogHeader>
              <DialogTitle>Sign in to use Uncensored</DialogTitle>
              <DialogDescription>
                Uncensored uses Cloud Credits. Rates vary by model.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={handleDismiss}>
                Cancel
              </Button>
              {canNavigate ? <OpenAccountSettingsButton onClose={onClose} /> : null}
            </DialogFooter>
          </>
        ) : gate?.kind === "error" ? (
          <>
            <DialogHeader>
              <DialogTitle>Uncensored is unavailable</DialogTitle>
              <DialogDescription>{gate.message}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose}>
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
