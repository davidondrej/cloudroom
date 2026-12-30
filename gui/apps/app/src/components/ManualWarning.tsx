import { useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import { Icon } from "@cloudroom/shared-ui/icon";
import type { ManualWarning as Warning } from "@/lib/popups";
import { TERMS_URL, WarningBand, type BandRow } from "./WarningBand";

const CHECKS = ["This isn't allowed on Cloudroom", "I use your servers, so I follow your rules", "If I do it again, I get banned"];

/** A warning a teammate wrote by hand (docs/scopes/banning-policy.md): the user's own messages, and why each isn't allowed. */
export function ManualWarning({ items, confirm }: { items: Warning["items"]; confirm: () => void }) {
  const [checked, setChecked] = useState<string[]>([]);
  const rows = CHECKS.map((text): BandRow => [
    <Checkbox key={text} checked={checked.includes(text)} onCheckedChange={(on) => setChecked((all) => on === true ? [...all, text] : all.filter((other) => other !== text))}
      className="size-5 rounded-[6px] border-foreground/35 data-[state=checked]:border-destructive data-[state=checked]:bg-destructive data-[state=checked]:text-destructive-foreground" />,
    text,
  ]);
  return (
    <WarningBand testId="manual-warning" title="A human reviewed your account."
      bar={
        <div className="bg-destructive text-destructive-foreground">
          <div className="mx-auto flex min-h-11 max-w-[1160px] items-center gap-2.5 px-6 py-2.5 text-[14.5px] leading-snug font-semibold md:px-12">
            <Icon name="UserRound" className="size-[18px] shrink-0" aria-hidden />
            <span>Reviewed by a human on the Cloudroom team</span>
            <span className="ml-auto shrink-0">Final warning</span>
          </div>
        </div>
      }
      detail={<>Someone on the Cloudroom team checked your Uncensored use by hand. <span className="font-medium text-foreground">You sent this, and it has to stop:</span></>}
      evidence={
        <ul className="mt-5 flex max-w-[540px] flex-col gap-4">
          {items.map(({ message, reason }, index) => (
            <li key={index}>
              <p className="w-fit max-w-full rounded-xl bg-surface-recessed px-4 py-2.5 text-[15.5px] leading-relaxed wrap-anywhere text-foreground shadow-message">{message}</p>
              <p className="mt-2 flex items-start gap-2 pl-1 text-[14.5px] leading-snug font-medium wrap-anywhere text-destructive-text"><Icon name="X" className="mt-0.5 size-4 shrink-0" aria-hidden />{reason}</p>
            </li>
          ))}
        </ul>
      }
      lead="Stop now, or this account gets banned." rows={rows}>
      <Button type="button" variant="destructive" disabled={checked.length < CHECKS.length} className="h-11 px-6 text-[15px] font-semibold" onClick={confirm}>I understand</Button>
      <a href={TERMS_URL} target="_blank" rel="noreferrer" className="text-[13px] text-muted-foreground underline underline-offset-4 hover:text-foreground">Read the Terms</a>
    </WarningBand>
  );
}
