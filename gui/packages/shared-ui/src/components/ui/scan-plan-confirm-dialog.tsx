import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./dialog";
import { Icon } from "./icon";
import { cn } from "../../lib/utils";

export interface CheapScanPlan {
  providerId: "claude-code" | "codex";
  label: string;
}

export type ScanPlanConfirmKind = "workflow" | "cyber";

interface ScanPlanConfirmDialogProps {
  open: boolean;
  kind: ScanPlanConfirmKind;
  plan: CheapScanPlan | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

/**
 * Confirmation modal shown before starting a scan on a $20 AI plan (Claude Pro / Codex Plus).
 * Matches the dark editorial Scans card aesthetic and requires an explicit checkbox check.
 */
export function ScanPlanConfirmDialog({
  open,
  kind,
  plan,
  onOpenChange,
  onConfirm,
}: ScanPlanConfirmDialogProps) {
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    if (!open) setChecked(false);
  }, [open, kind, plan?.providerId]);

  if (!plan) return null;

  const scanName = kind === "cyber" ? "Cyber scan" : "Workflow scan";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(
          "max-w-[460px] gap-5 rounded-[12px] border-0 bg-[#0c0c0c] p-7 text-[#F5F0E1] shadow-[0_24px_80px_rgba(0,0,0,0.85)] ring-1 ring-[#F5F0E1]/15",
          "[&>button]:text-[#F5F0E1]/55 [&>button:hover]:text-[#F5F0E1]",
        )}
        overlayClassName="bg-black/70 backdrop-blur-[3px]"
      >
        <DialogHeader className="space-y-2 pr-6">
          <div className="flex items-center gap-2 font-mono text-[11px] tracking-[0.16em] text-[#F6C945] uppercase">
            <span className="size-1.5 rounded-full bg-[#F6C945]" />
            Usage warning · {plan.label}
          </div>
          <DialogTitle className="text-[25px] leading-[1.1] font-extrabold tracking-[-0.035em] text-[#F5F0E1]">
            This can burn through your $20 plan.
          </DialogTitle>
          <DialogDescription className="text-[14px] leading-relaxed text-[#F5F0E1]/60">
            {scanName} runs parallel cloud agents on your own {plan.label}{" "}
            subscription.
          </DialogDescription>
        </DialogHeader>

        <label className="flex cursor-pointer items-start gap-3 rounded-[8px] border border-[#F5F0E1]/14 bg-[#F5F0E1]/[0.03] px-3.5 py-3 select-none hover:border-[#F5F0E1]/25 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[#F5F0E1]/50">
          <input
            type="checkbox"
            checked={checked}
            onChange={(event) => setChecked(event.target.checked)}
            className="sr-only"
          />
          <span
            aria-hidden
            className={cn(
              "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
              checked
                ? "border-[#BFFF00] bg-[#BFFF00] text-[#0a0a0a]"
                : "border-[#F5F0E1]/35 bg-transparent",
            )}
          >
            {checked ? <Icon name="Check" className="size-3 stroke-[3]" /> : null}
          </span>
          <span className="text-[13px] leading-snug text-[#F5F0E1]/85">
            I understand this scan may hit my {plan.label} usage limit.
          </span>
        </label>

        <div className="flex flex-col-reverse items-center gap-2.5 pt-1 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="h-10 cursor-pointer rounded-[7px] px-4 text-[13.5px] font-medium text-[#F5F0E1]/65 transition-colors hover:bg-[#F5F0E1]/8 hover:text-[#F5F0E1]"
          >
            Not now
          </button>
          <button
            type="button"
            disabled={!checked}
            onClick={() => {
              if (!checked) return;
              onOpenChange(false);
              onConfirm();
            }}
            className={cn(
              "inline-flex h-10 items-center gap-2 rounded-[7px] px-5 text-[13.5px] font-semibold transition-colors",
              checked
                ? "cursor-pointer bg-[#BFFF00] text-[#0a0a0a] hover:bg-[#BFFF00]/90"
                : "cursor-not-allowed bg-[#F5F0E1]/10 text-[#F5F0E1]/40 ring-1 ring-[#F5F0E1]/10",
            )}
          >
            Start scan anyway
            <Icon name="ArrowRight" className="size-4" aria-hidden />
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
