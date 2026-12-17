import { useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_ProviderModelPicker as AgentPicker,
  useRpc,
  type ExperimentalProviderModelPickerValue as Agent,
} from "@cloudroom/plugin-sdk/app";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Switch } from "@cloudroom/shared-ui/switch";
import type { loopFallbackRpcContract } from "./server.js";

const REFUSAL_FALLBACK_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "uncensored", label: "Uncensored" },
  { value: "gemini", label: "Gemini" },
] as const;

type RefusalFallback = (typeof REFUSAL_FALLBACK_OPTIONS)[number]["value"];
type Fallback = {
  fallback: boolean;
  agents: Agent[];
  refusalFallback: RefusalFallback;
};
/** MAX_AGENTS on the website (web/lib/cloud-start.ts). */
const MAX_AGENTS = 8;
const ICON_BUTTON =
  "flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-active hover:text-foreground";
const TITLE = "Keep loops running at a limit";

/** The account's fallback for loops (docs/scopes/loop-fallback.md). */
function LoopFallbackSettings() {
  const rpc = useRpc<typeof loopFallbackRpcContract>();
  const [saved, setSaved] = useState<Fallback | null>(null);
  const [error, setError] = useState<string | null>(null);
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  // The row whose picker the user opened. A picker also changes its value by itself, when its harness doesn't list the
  // model: that is never saved.
  const opened = useRef<number | null>(null);
  const fail = (failed: unknown) => setError(failed instanceof Error ? failed.message : String(failed));

  useEffect(() => {
    let active = true;
    rpc.call("loopFallback", {}).then(
      (loaded) => active && setSaved(loaded as Fallback),
      (failed: unknown) => active && fail(failed),
    );
    return () => {
      active = false;
    };
  }, [rpc]);

  // One save at a time, so the last change is the one that stays.
  function save(change: Partial<Fallback>): void {
    setSaved(saved && { ...saved, ...change });
    setError(null);
    saves.current = saves.current
      .then(() => rpc.call("loopFallback", change))
      .catch((failed: unknown) => {
        setSaved(saved);
        fail(failed);
      });
  }
  function saveRows(agents: Agent[]): void {
    opened.current = null;
    save({ agents });
  }

  const agents = saved?.agents ?? [];
  const refusalFallback = saved?.refusalFallback ?? "off";
  return (
    <div className="divide-y divide-foreground/[0.07] overflow-hidden rounded-xl border border-foreground/[0.09]">
      <div className="flex min-h-[62px] items-center gap-3.5 px-4 py-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium text-foreground">{TITLE}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {saved?.fallback === false
              ? "Loops wait until their agent's limit resets."
              : "The first connected, free agent below takes over until the limit resets."}
          </p>
          {error === null ? null : (
            <p className="mt-1 text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
        </div>
        <Switch
          checked={saved?.fallback ?? true}
          disabled={saved === null}
          size="default"
          aria-label={TITLE}
          onCheckedChange={(fallback) => save({ fallback })}
        />
      </div>
      {saved?.fallback ? (
        <div className="space-y-1 px-4 py-3">
          {agents.map((agent, index) => (
            <div
              key={index}
              className="flex min-h-8 items-center gap-2 rounded-lg pr-1 transition-colors hover:bg-state-hover/70"
            >
              <span className="w-4 shrink-0 text-center font-mono text-[11px] tabular-nums text-subtle-foreground">
                {index + 1}
              </span>
              <div className="min-w-0" onClickCapture={() => { opened.current = index; }}>
                <AgentPicker
                  value={agent}
                  onChange={(next) => {
                    if (opened.current === index)
                      save({ agents: agents.map((each, at) => (at === index ? next : each)) });
                  }}
                  allowProviderChange
                  align="start"
                />
              </div>
              <span className="ml-auto flex shrink-0 items-center gap-0.5">
                {index > 0 ? (
                  <button
                    type="button"
                    aria-label="Move fallback up"
                    className={ICON_BUTTON}
                    onClick={() =>
                      saveRows([...agents.slice(0, index - 1), agent, agents[index - 1]!, ...agents.slice(index + 1)])
                    }
                  >
                    <Icon name="ArrowUp" className="size-3.5" />
                  </button>
                ) : null}
                {agents.length > 1 ? (
                  <button
                    type="button"
                    aria-label="Remove fallback"
                    className={ICON_BUTTON}
                    onClick={() => saveRows(agents.filter((_, at) => at !== index))}
                  >
                    <Icon name="X" className="size-3.5" />
                  </button>
                ) : null}
              </span>
            </div>
          ))}
          {agents.length > 0 && agents.length < MAX_AGENTS ? (
            <button
              type="button"
              className="ml-4 inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
              onClick={() => saveRows([...agents, agents.at(-1)!])}
            >
              <Icon name="Plus" className="size-3.5" />
              <span>Add fallback</span>
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="flex items-start justify-between gap-6 px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-sm font-medium text-foreground">
            Switch provider on soft refusal
          </h3>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            Off by default. When a loop&apos;s agent refuses in text (checked
            with Jev), automatically rerun on Uncensored (DeepSeek 1214) or
            Gemini.
          </p>
        </div>
        <div
          className="inline-flex shrink-0 rounded-md border border-border/70 p-0.5"
          role="radiogroup"
          aria-label="Switch provider on soft refusal"
        >
          {REFUSAL_FALLBACK_OPTIONS.map((option) => {
            const active = refusalFallback === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={saved === null}
                onClick={() => save({ refusalFallback: option.value })}
                className={
                  active
                    ? "rounded px-2.5 py-1 text-xs font-medium bg-accent text-accent-foreground"
                    : "rounded px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground"
                }
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "loops",
    title: "Loops",
    component: LoopFallbackSettings,
  });
});
