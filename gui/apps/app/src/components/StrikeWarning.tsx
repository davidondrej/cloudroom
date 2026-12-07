import { useRef, type ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { usePortalScopeProps } from "@cloudroom/shared-ui/lib/portal-scope";
import { useBrowserDimmingModal } from "@/hooks/useBrowserDimmingModal";
import { usePopupSlot, useStrikeWarning } from "@/lib/popups";

const TERMS_URL = "https://www.cloudroom.dev/terms";

// The Uncensored harness icon (gui/plugins/provider-uncensored/icons/uncensored.svg).
const UncensoredIcon = () => (
  <svg viewBox="2 1.7 20 20" fill="currentColor" className="size-[18px]" aria-hidden="true">
    <path fillRule="evenodd" d="M12 6.2a7.4 7.4 0 1 0 0 14.8a7.4 7.4 0 1 0 0-14.8ZM7.3 11.2L11 13C10.9 14.6 9.9 15.3 8.9 15.1C7.6 14.9 7 13.3 7.3 11.2ZM16.7 11.2L13 13C13.1 14.6 14.1 15.3 15.1 15.1C16.4 14.9 17 13.3 16.7 11.2ZM7.5 16.2C9 20 15 20 16.5 16.2C13.6 17.5 10.4 17.5 7.5 16.2Z" />
    <path d="M3.6 2.4C3.5 5.6 4.3 8.2 6 10.2L9.8 6.9C7.3 6.4 5 5 3.6 2.4Z" />
    <path d="M20.4 2.4C20.5 5.6 19.7 8.2 18 10.2L14.2 6.9C16.7 6.4 19 5 20.4 2.4Z" />
  </svg>
);

// What a ban takes away.
const LOSSES: [ReactNode, string, string][] = [
  [<Icon key="cloud" name="Cloud" className="size-[18px]" aria-hidden />, "Cloud", "every thread stops"],
  [<UncensoredIcon key="uncensored" />, "Uncensored", "every model"],
  [<Icon key="money" name="CreditCard" className="size-[18px]" aria-hidden />, "Your money", "no refund"],
];

const when = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const stay = (event: Event) => event.preventDefault();

// The first-strike banner (docs/scopes/uncensored.md): a band across the whole window, over a blurred and darkened app.
// It shows after an account's first hard Uncensored strike. The next strike bans the account, so only "I understand"
// closes it: not Escape, not a click outside. The website decides who sees it and what it says.
export function StrikeWarning() {
  const { strike, confirm } = useStrikeWarning();
  const open = strike !== null;
  const banner = useRef<HTMLDivElement>(null);
  const scope = usePortalScopeProps();
  // Takes the one pop-up slot so nothing else opens while it shows. It never waits for the slot itself.
  usePopupSlot("strike", open);
  useBrowserDimmingModal(open);
  if (!strike) return null;
  return (
    <DialogPrimitive.Root open>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay {...scope} className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[7px] duration-200 animate-in fade-in-0" />
        {/* Focus lands on the banner, not the button: Enter from someone mid-typing must not confirm it unread. */}
        <DialogPrimitive.Content {...scope} ref={banner} role="alertdialog" data-testid="strike-warning"
          onEscapeKeyDown={stay} onPointerDownOutside={stay} onInteractOutside={stay}
          onOpenAutoFocus={(event) => { event.preventDefault(); banner.current?.focus(); }}
          className="fixed inset-x-0 top-1/2 z-[70] max-h-full -translate-y-1/2 overflow-y-auto bg-composer shadow-[0_40px_120px_rgba(0,0,0,.75)] outline-none duration-200 animate-in fade-in-0">
          <div className="h-[3px] bg-destructive" />
          <div className="mx-auto grid max-w-[1160px] items-center gap-10 px-6 py-10 md:grid-cols-[1.3fr_1fr] md:gap-20 md:px-12 md:py-[60px]">
            <div>
              <p className="text-[12.5px] font-semibold tracking-[0.16em] text-destructive-text uppercase">Strike 1 of 2</p>
              <DialogPrimitive.Title className="mt-4 text-[34px] leading-[1.03] font-semibold tracking-[-0.03em] text-foreground md:text-[54px]">This broke our Terms of Service.</DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-6 max-w-[540px] text-[17px] leading-[1.55] text-muted-foreground">
                <span className="font-medium text-foreground">{strike.label}.</span> On {when(strike.at)} {strike.detail}.
              </DialogPrimitive.Description>
            </div>
            <div>
              <p className="text-[17px] leading-snug font-medium text-foreground">Do it again and this account is banned.</p>
              <ul className="mt-5 flex flex-col gap-2">
                {LOSSES.map(([icon, label, note]) => (
                  <li key={label} className="flex h-[52px] items-center gap-3.5 rounded-xl bg-surface-recessed px-4 text-[15px]">
                    <span className="text-destructive-text">{icon}</span>
                    <span className="font-medium text-foreground">{label}</span>
                    <span className="ml-auto text-[13px] text-muted-foreground">{note}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-7 flex items-center gap-6">
                <Button type="button" variant="destructive" className="h-11 px-6 text-[15px] font-semibold" onClick={confirm}>I understand</Button>
                <a href={TERMS_URL} target="_blank" rel="noreferrer" className="text-[13px] text-muted-foreground underline underline-offset-4 hover:text-foreground">Read the Terms</a>
              </div>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
