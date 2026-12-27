import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { Button } from "./button";
import { Icon, type IconName } from "./icon";

export interface ShareRowProps {
  icon: IconName;
  title: string;
  tag?: string;
  line: string;
  /** What went wrong. It takes the place of `line`. */
  error?: string | null;
  children: ReactNode;
}

/** One row of a thread's Share menu: what it is, its link or state, or what went wrong, and its buttons. */
export function ShareRow({ icon, title, tag, line, error, children }: ShareRowProps) {
  const text = error || line;
  return (
    <div role="group" aria-label={title} className="flex items-center gap-3 p-2">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.08]"><Icon name={icon} className="size-[18px] text-foreground/80" /></span>
      <div className="grid min-w-0 flex-1 gap-0.5">
        <p className="flex items-baseline gap-1.5 text-[13px] font-medium">{title}{tag ? <span className="text-[11px] font-normal text-muted-foreground">{tag}</span> : null}</p>
        {/* A long address is cut off. A sentence never is: it may name the price. */}
        <p role={error ? "alert" : undefined} title={text} className={cn("text-xs", error ? "text-destructive" : "text-muted-foreground", !text.includes(" ") && "truncate")}>{text}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1">{children}</div>
    </div>
  );
}

/** Gray, or white for the one we'd like them to try. It keeps its width, and the focus while it's busy. */
export function ShareRowButton({ white, busy, onClick, children }: { white?: boolean; busy?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Button
      type="button"
      variant="secondary"
      aria-disabled={busy}
      onClick={() => { if (!busy) onClick(); }}
      className={cn(
        "h-8 w-[92px] gap-1.5 px-0 text-xs focus-visible:ring-foreground/35 aria-disabled:cursor-default aria-disabled:opacity-60 max-md:pointer-coarse:h-10 [&_[data-icon-root]]:size-3.5",
        white
          ? "bg-foreground text-background hover:bg-foreground/90 dark:bg-[#f3f3f3] dark:text-[#111] dark:hover:bg-[#f3f3f3]/90"
          : "bg-foreground/[0.1] text-foreground hover:bg-foreground/[0.15]",
      )}
    >
      {children}
    </Button>
  );
}

/** Whether other people see the thread, with a button to hide it from them or show it. Plugins add it to the menu. */
export function ShareVisibilityRow({ title, visible, tag = visible ? "Visible" : "Hidden", line, error, busy, onToggle }: { title: string; visible: boolean; tag?: string; line: string; error: string | null; busy: boolean; onToggle: () => void }) {
  return (
    <>
      <div className="mx-2 h-px bg-foreground/[0.08]" />
      <ShareRow icon="UserRound" title={title} tag={tag} line={line} error={error}>
        <ShareRowButton busy={busy} onClick={onToggle}><Icon name={visible ? "EyeOff" : "Eye"} />{visible ? "Hide" : "Show"}</ShareRowButton>
      </ShareRow>
    </>
  );
}
