import { useState } from "react";
import {
  CODEX_CONTEXT_WINDOW_DEFAULT,
  CODEX_CONTEXT_WINDOW_MAX,
  CODEX_CONTEXT_WINDOW_MIN,
  CODEX_CONTEXT_WINDOW_USABLE_RATIO,
} from "@cloudroom/domain";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { SettingsSection } from "@/components/ui/settings-section";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";

const USABLE_MIN = Math.round(
  CODEX_CONTEXT_WINDOW_MIN * CODEX_CONTEXT_WINDOW_USABLE_RATIO,
);
const USABLE_MAX = Math.round(
  CODEX_CONTEXT_WINDOW_MAX * CODEX_CONTEXT_WINDOW_USABLE_RATIO,
);

const PRESETS = [
  { raw: 500_000, label: "475k" },
  { raw: CODEX_CONTEXT_WINDOW_MAX, label: "828k" },
] as const;

function rawToUsable(raw: number): number {
  return Math.round(raw * CODEX_CONTEXT_WINDOW_USABLE_RATIO);
}

function formatK(tokens: number): string {
  return `${Math.round(tokens / 1_000)}k`;
}

/** Parses usable token input like "600k", "600000", or "0.7m" into a raw Codex window. */
function parseCustomUsableToRaw(input: string): number | null {
  const cleaned = input.trim().toLowerCase().replace(/[,_\s]+/g, "");
  const match = /^(\d+(?:\.\d+)?)([km])?$/u.exec(cleaned);
  if (!match) return null;
  const mult = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
  const usable = Math.round(Number(match[1]) * mult);
  if (!Number.isFinite(usable) || usable < USABLE_MIN || usable > USABLE_MAX) {
    return null;
  }
  return Math.min(
    CODEX_CONTEXT_WINDOW_MAX,
    Math.max(
      CODEX_CONTEXT_WINDOW_MIN,
      Math.round(usable / CODEX_CONTEXT_WINDOW_USABLE_RATIO),
    ),
  );
}

function RadioMark({ active }: { active: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors duration-200",
        active ? "border-foreground/70" : "border-foreground/25",
      )}
    >
      <span
        className={cn(
          "size-2 rounded-full bg-foreground transition-transform duration-200",
          active ? "scale-100" : "scale-0",
        )}
      />
    </span>
  );
}

export function CodexContextWindowSection() {
  const settings = useSystemConfig().data?.generalSettings;
  const updateSettings = useUpdateGeneralSettings();
  const [lastExtended, setLastExtended] = useState<number>(
    CODEX_CONTEXT_WINDOW_MAX,
  );
  const [invalid, setInvalid] = useState(false);

  const value = settings?.codexContextWindow ?? null;
  const extended = value !== null;
  const isPreset =
    value !== null && PRESETS.some((preset) => preset.raw === value);
  const customLabel =
    value !== null && !isPreset ? formatK(rawToUsable(value)) : "";
  const disabled = !settings || updateSettings.isPending;

  function save(next: number | null): void {
    if (!settings || next === value) return;
    if (next !== null) setLastExtended(next);
    setInvalid(false);
    updateSettings.mutate({ ...settings, codexContextWindow: next });
  }

  function commitCustom(input: HTMLInputElement): void {
    const rawText = input.value.trim();
    if (rawText === "") {
      setInvalid(false);
      input.value = customLabel;
      return;
    }
    const parsedRaw = parseCustomUsableToRaw(rawText);
    if (parsedRaw === null) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    save(parsedRaw);
  }

  const rowClass = (active: boolean) =>
    cn(
      "flex min-h-[62px] cursor-pointer items-center gap-3.5 px-4 py-3 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      active ? "bg-foreground/[0.05]" : "hover:bg-foreground/[0.025]",
      disabled && "pointer-events-none opacity-60",
    );

  const onRowKey =
    (next: number | null) =>
    (event: { key: string; preventDefault: () => void }) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      save(next);
    };

  const aboveLongContextLine =
    value !== null && value > CODEX_CONTEXT_WINDOW_DEFAULT;

  return (
    <SettingsSection
      title="Codex context window"
      description="Override Codex CLI's default 258k usable window for both Local and Cloud threads."
      plain
    >
      <div className="overflow-hidden rounded-xl border border-foreground/[0.09]">
        <div
          role="radiogroup"
          aria-label="Codex context window"
          className="divide-y divide-foreground/[0.07]"
        >
          <div
            role="radio"
            aria-checked={!extended}
            tabIndex={0}
            onClick={() => save(null)}
            onKeyDown={onRowKey(null)}
            className={rowClass(!extended)}
          >
            <RadioMark active={!extended} />
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-medium text-foreground">
                Codex default
              </h3>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Uses Codex&apos;s built-in 258k usable cap (272k raw). Keeps API
                keys on short-context rates.
              </p>
            </div>
            <span
              className={cn(
                "shrink-0 text-sm tabular-nums transition-colors duration-200",
                extended ? "text-muted-foreground" : "text-foreground",
              )}
            >
              258k
            </span>
          </div>

          <div
            role="radio"
            aria-checked={extended}
            tabIndex={0}
            onClick={() => save(value ?? lastExtended)}
            onKeyDown={onRowKey(value ?? lastExtended)}
            className={rowClass(extended)}
          >
            <RadioMark active={extended} />
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-medium text-foreground">
                Extended window
              </h3>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Raises Codex&apos;s context window on Local threads (next turn)
                and new Cloud threads.
              </p>
            </div>
            <div
              className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-foreground/[0.05] p-0.5"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              {PRESETS.map((preset) => {
                const active = value === preset.raw;
                return (
                  <button
                    key={preset.raw}
                    type="button"
                    disabled={disabled}
                    aria-pressed={active}
                    onClick={() => save(preset.raw)}
                    className={cn(
                      "h-7 cursor-pointer rounded-md px-2.5 text-xs tabular-nums transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "bg-foreground/[0.14] font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {preset.label}
                  </button>
                );
              })}
              <input
                key={customLabel}
                type="text"
                disabled={disabled}
                aria-label="Custom Codex context window"
                aria-invalid={invalid || undefined}
                placeholder="Custom"
                defaultValue={customLabel}
                onChange={() => invalid && setInvalid(false)}
                onBlur={(event) => commitCustom(event.currentTarget)}
                onKeyDown={(event) =>
                  event.key === "Enter" && event.currentTarget.blur()
                }
                className={cn(
                  "h-7 w-16 rounded-md px-2 text-center text-xs tabular-nums text-foreground placeholder:text-muted-foreground/70 focus:bg-foreground/[0.08] focus:outline-none aria-invalid:text-destructive",
                  customLabel ? "bg-foreground/[0.14] font-medium" : "bg-transparent",
                )}
              />
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-foreground/[0.07] px-4 py-2.5 text-xs text-muted-foreground">
          <span>
            {invalid ? (
              <span className="text-destructive" role="alert">
                Enter a usable window between {formatK(USABLE_MIN)} and{" "}
                {formatK(USABLE_MAX)} (e.g. 600k).
              </span>
            ) : aboveLongContextLine ? (
              <>
                <span className="text-warning-text">
                  API keys bill 2x above 272k.
                </span>{" "}
                Applies to Local threads (next turn) and new Cloud threads.
              </>
            ) : (
              "Codex reserves 5% headroom. Max supported by Codex CLI is 828k usable (872k raw)."
            )}
          </span>
          <span
            className={cn(
              "shrink-0",
              updateSettings.error && "text-destructive",
            )}
            role={updateSettings.error ? "alert" : "status"}
            aria-live="polite"
          >
            {updateSettings.error
              ? updateSettings.error.message
              : updateSettings.isPending
                ? "Saving…"
                : "Saved"}
          </span>
        </div>
      </div>
    </SettingsSection>
  );
}
