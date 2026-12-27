import { Icon } from "@cloudroom/shared-ui/icon";
import { useClipboardCopy } from "@/lib/composer/clipboard";

/** Tells users an agent can change these settings for them, with a copyable example prompt. */
export function AgentTip({ title, prompt }: { title: string; prompt: string }) {
  const { copied, copy } = useClipboardCopy({ text: prompt });

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 bg-primary px-4 py-3 text-primary-foreground">
      <div className="flex min-w-0 items-center gap-3">
        <Icon name="Zap" className="size-4 shrink-0" />
        <span className="text-[10px] font-bold tracking-[0.2em] uppercase">
          Pro tip
        </span>
        <span className="text-sm font-semibold">{title}</span>
      </div>
      <div className="flex min-w-0 items-stretch bg-black text-xs text-white">
        <span className="truncate px-3 py-1.5 font-mono">“{prompt}”</span>
        <button
          className="flex shrink-0 items-center gap-1.5 border-l border-white/15 px-3 py-1.5 font-semibold hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
          onClick={() => void copy()}
          type="button"
        >
          <Icon name={copied ? "Check" : "Copy"} className="size-3.5" />
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}
