import { useState } from "react";
import { useNavigate } from "react-router";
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
import { sdk } from "@/lib/sdk";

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
  const [over18, setOver18] = useState(false);
  const [lawful, setLawful] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastKind, setLastKind] = useState(gate?.kind);

  if (gate?.kind !== lastKind) {
    setLastKind(gate?.kind);
    setOver18(false);
    setLawful(false);
    setBusy(false);
    setError(null);
  }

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
      onConfirmed();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={gate !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        {gate?.kind === "confirm" ? (
          <>
            <DialogHeader>
              <DialogTitle>Enable Uncensored</DialogTitle>
              <DialogDescription>
                Unrestricted coding and research models on private zero-data-retention hosts.
                Billed at 1,850 Cloud Credits per $1 of model usage.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-3 py-1 text-sm">
              <label className="flex cursor-pointer items-start gap-2.5 leading-snug">
                <Checkbox
                  checked={over18}
                  onCheckedChange={(v) => setOver18(v === true)}
                  className="mt-0.5"
                />
                <span>I confirm I am at least 18 years old.</span>
              </label>
              <label className="flex cursor-pointer items-start gap-2.5 leading-snug">
                <Checkbox
                  checked={lawful}
                  onCheckedChange={(v) => setLawful(v === true)}
                  className="mt-0.5"
                />
                <span>
                  I will use Uncensored only for lawful coding, research, and authorized security
                  testing (zero tolerance for CSAM), under Cloudroom&apos;s{" "}
                  <a
                    href="https://www.cloudroom.dev/terms"
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2"
                  >
                    Terms of Service
                  </a>
                  .
                </span>
              </label>
              {error ? <p className="text-xs text-destructive-text">{error}</p> : null}
            </div>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button
                type="button"
                onClick={() => void handleAccept()}
                disabled={!over18 || !lawful || busy}
              >
                {busy ? "Enabling..." : "Continue"}
              </Button>
            </DialogFooter>
          </>
        ) : gate?.kind === "ineligible" ? (
          <>
            <DialogHeader>
              <DialogTitle>Paid plan or $10+ Cloud Credits required</DialogTitle>
              <DialogDescription>
                Uncensored is available on any paid Cloudroom plan, or on Free after purchasing at
                least $10 in Cloud Credits (1,850 credits per $1 of model usage).
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => void handleRefresh()}
                disabled={busy}
              >
                {busy ? "Checking..." : "I upgraded"}
              </Button>
              <Button type="button" asChild>
                <a
                  href="https://www.cloudroom.dev/billing"
                  target="_blank"
                  rel="noreferrer"
                >
                  Open Billing
                </a>
              </Button>
            </DialogFooter>
          </>
        ) : gate?.kind === "signed_out" ? (
          <>
            <DialogHeader>
              <DialogTitle>Sign in to use Uncensored</DialogTitle>
              <DialogDescription>
                Uncensored uses your Cloudroom account and Cloud Credits (1,850 credits per $1).
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              {inRouter ? <OpenAccountSettingsButton onClose={onClose} /> : null}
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
