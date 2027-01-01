import { useRef, type ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { usePortalScopeProps } from "@cloudroom/shared-ui/lib/portal-scope";

export type BandRow = [icon: ReactNode, label: string, note?: string];
export const TERMS_URL = "https://www.cloudroom.dev/terms";
const stay = (event: Event) => event.preventDefault();

/** A full-width warning over a blurred app. Only its own buttons close it. */
export function WarningBand({ soft = false, testId, label, bar, title, detail, evidence, lead, rows, children }: {
  soft?: boolean; testId: string; label?: string; title: string; detail: ReactNode; lead: string; rows: BandRow[]; children: ReactNode;
  /** A solid strip in place of the thin line. */ bar?: ReactNode; /** Shown under the detail. */ evidence?: ReactNode;
}) {
  const band = useRef<HTMLDivElement>(null);
  const scope = usePortalScopeProps();
  return (
    <DialogPrimitive.Root open>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay {...scope} className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[7px] duration-200 animate-in fade-in-0" />
        {/* Focus lands on the band, not the button: Enter from someone mid-typing must not confirm it unread. */}
        <DialogPrimitive.Content {...scope} ref={band} role="alertdialog" data-testid={testId}
          onEscapeKeyDown={stay} onPointerDownOutside={stay} onInteractOutside={stay}
          onOpenAutoFocus={(event) => { event.preventDefault(); band.current?.focus(); }}
          className="fixed inset-x-0 top-1/2 z-[70] max-h-full -translate-y-1/2 overflow-y-auto bg-composer shadow-[0_40px_120px_rgba(0,0,0,.75)] outline-none duration-200 animate-in fade-in-0">
          {bar ?? <div className={soft ? "h-[3px] bg-amber-400" : "h-[3px] bg-destructive"} />}
          <div className="mx-auto grid max-w-[1160px] items-center gap-10 px-6 py-10 md:grid-cols-[1.3fr_1fr] md:gap-20 md:px-12 md:py-[60px]">
            <div>
              {label && <p className={`mb-4 text-[12.5px] font-semibold tracking-[0.16em] uppercase ${soft ? "text-amber-400" : "text-destructive-text"}`}>{label}</p>}
              <DialogPrimitive.Title className="text-[34px] leading-[1.03] font-semibold tracking-[-0.03em] text-foreground md:text-[54px]">{title}</DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-6 max-w-[540px] text-[17px] leading-[1.55] text-muted-foreground">{detail}</DialogPrimitive.Description>
              {evidence}
            </div>
            <div>
              <p className="text-[17px] leading-snug font-medium text-foreground">{lead}</p>
              <ul className="mt-5 flex flex-col gap-2">
                {rows.map(([icon, name, note], index) => (
                  <li key={name}>
                    {/* A label, so a row whose icon is a checkbox can be clicked anywhere. */}
                    <label className="flex h-[52px] items-center gap-3.5 rounded-xl bg-surface-recessed px-4 text-[15px] has-[[role=checkbox]]:cursor-pointer">
                      <span className={`flex ${soft ? (index === 0 ? "text-amber-400" : "text-muted-foreground") : "text-destructive-text"}`}>{icon}</span>
                      <span className="font-medium text-foreground">{name}</span>
                      {note && <span className="ml-auto text-[13px] text-muted-foreground">{note}</span>}
                    </label>
                  </li>
                ))}
              </ul>
              <div className="mt-7 flex items-center gap-6">{children}</div>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
