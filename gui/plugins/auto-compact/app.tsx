import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_ProviderIcon as ProviderIcon,
  useRealtime,
  useRpc,
  type StandardSchemaV1InferOutput,
} from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@cloudroom/shared-ui/select";
import type { autoCompactRpcContract } from "./server.js";
import {
  PERCENT_MAX,
  PERCENT_MIN,
  PERCENT_PRESETS,
  TOKENS_MIN,
  formatRuleSummary,
  formatTokens,
  overrideKey,
  parsePercentInput,
  parseTokenInput,
  replaceOverride,
  type AutoCompactConfig,
  type AutoCompactOverride,
} from "./src/config.js";

type View = StandardSchemaV1InferOutput<(typeof autoCompactRpcContract)["getView"]["output"]>;
type ProviderOption = View["providers"][number];
type ModelOption = StandardSchemaV1InferOutput<(typeof autoCompactRpcContract)["listModels"]["output"]>["models"][number];

const ALL_MODELS = "__all__";
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The limit a thread's context meter showed before its "Change" link opened these settings. */
interface ThreadLimit {
  percent: number;
  tokens: number;
}

/** The app's "Change" link passes the thread's limit in the router state (`history.state.usr`). */
function readThreadLimit(): ThreadLimit | null {
  const routerState: unknown = (globalThis.history?.state as { usr?: unknown } | null)?.usr;
  const value = typeof routerState === "object" && routerState !== null ? (routerState as { autoCompactAt?: unknown }).autoCompactAt : null;
  if (typeof value !== "object" || value === null) return null;
  const { percent, tokens } = value as { percent?: unknown; tokens?: unknown };
  return typeof percent === "number" && typeof tokens === "number" ? { percent, tokens } : null;
}

function RadioMark({ active }: { active: boolean }) {
  return (
    <span aria-hidden className={`flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors duration-200 ${active ? "border-foreground/70" : "border-foreground/25"}`}>
      <span className={`size-2 rounded-full bg-foreground transition-transform duration-200 ${active ? "scale-100" : "scale-0"}`} />
    </span>
  );
}

/** Preset percentages plus a custom one. Picking any of them also turns the user's own limit on. */
function PercentChips({ config, onSave }: { config: AutoCompactConfig; onSave: (next: AutoCompactConfig) => void }) {
  const isPreset = config.percent !== null && (PERCENT_PRESETS as readonly number[]).includes(config.percent);
  const custom = config.percent !== null && !isPreset ? `${config.percent}%` : "";
  const [invalid, setInvalid] = useState(false);

  function commit(input: HTMLInputElement): void {
    const raw = input.value.trim();
    if (raw === "" && custom === "") return;
    const parsed = parsePercentInput(raw);
    // A blank percent only makes sense when a token cap still sets the limit.
    if (parsed === undefined || (parsed === null && config.maxTokens === null)) {
      setInvalid(parsed === undefined);
      if (parsed === null) input.value = custom;
      return;
    }
    setInvalid(false);
    if (parsed !== config.percent) onSave({ ...config, enabled: true, percent: parsed });
  }

  return (
    <div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-foreground/[0.05] p-0.5" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      {PERCENT_PRESETS.map((preset) => {
        const active = config.percent === preset;
        return (
          <button key={preset} type="button" aria-pressed={active} onClick={() => onSave({ ...config, enabled: true, percent: preset })} className={`h-7 cursor-pointer rounded-md px-2.5 text-xs tabular-nums transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${active ? "bg-foreground/[0.14] font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}>
            {preset}%
          </button>
        );
      })}
      <input
        key={custom}
        type="text"
        inputMode="numeric"
        aria-label="Custom context percentage"
        aria-invalid={invalid || undefined}
        placeholder="Custom"
        defaultValue={custom}
        onChange={() => invalid && setInvalid(false)}
        onBlur={(e) => commit(e.currentTarget)}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        className={`h-7 w-16 rounded-md px-2 text-center text-xs tabular-nums text-foreground placeholder:text-muted-foreground/70 focus:bg-foreground/[0.08] focus:outline-none aria-invalid:text-destructive ${custom ? "bg-foreground/[0.14] font-medium" : "bg-transparent"}`}
      />
    </div>
  );
}

function LimitInput(props: {
  value: number | null;
  format: (n: number) => string;
  parse: (raw: string) => number | null | undefined;
  placeholder: string;
  ariaLabel: string;
  className: string;
  suffix?: string;
  clearable?: boolean;
  onSave: (next: number | null) => void;
}) {
  const [draft, setDraft] = useState(props.value === null ? "" : props.format(props.value));
  const [invalid, setInvalid] = useState(false);

  function commit(): void {
    const parsed = props.parse(draft);
    if (parsed === undefined) return setInvalid(true);
    setInvalid(false);
    setDraft(parsed === null ? "" : props.format(parsed));
    if (parsed !== props.value) props.onSave(parsed);
  }

  return (
    <div className="flex items-center gap-1.5">
      <Input
        type="text"
        value={draft}
        placeholder={props.placeholder}
        aria-label={props.ariaLabel}
        aria-invalid={invalid || undefined}
        className={`h-8 text-xs tabular-nums ${props.className}`}
        onChange={(e) => {
          setDraft(e.target.value);
          if (invalid) setInvalid(false);
        }}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
      {props.suffix && <span className="text-xs text-muted-foreground">{props.suffix}</span>}
      {props.clearable && props.value !== null && (
        <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-xs text-muted-foreground" aria-label="Clear token cap" onClick={() => props.onSave(null)}>
          Clear
        </Button>
      )}
    </div>
  );
}

function AddOverrideForm({
  providers,
  defaultPercent,
  loadModels,
  onAdd,
  onCancel,
}: {
  providers: readonly ProviderOption[];
  defaultPercent: number | null;
  loadModels: (providerId: string) => Promise<readonly ModelOption[]>;
  onAdd: (entry: AutoCompactOverride) => void;
  onCancel: () => void;
}) {
  const [providerId, setProviderId] = useState(providers.find((p) => p.supportsCompact)?.id ?? "");
  const [model, setModel] = useState(ALL_MODELS);
  const [loadedModels, setLoadedModels] = useState<{ providerId: string; items: readonly ModelOption[] } | null>(null);
  const [mode, setMode] = useState<"custom" | "off">("custom");
  const [percentText, setPercentText] = useState(String(defaultPercent ?? 75));
  const [tokensText, setTokensText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const models = loadedModels?.providerId === providerId ? loadedModels.items : [];
  const loadingModels = Boolean(providerId) && loadedModels?.providerId !== providerId;

  useEffect(() => {
    if (!providerId) return;
    let live = true;
    void loadModels(providerId).then((items) => live && setLoadedModels({ providerId, items }));
    return () => {
      live = false;
    };
  }, [providerId, loadModels]);

  function submit(): void {
    if (!providerId) return;
    const targetModel = model === ALL_MODELS ? null : model;
    if (mode === "off") return onAdd({ providerId, model: targetModel, disabled: true, percent: null, maxTokens: null });
    const percent = parsePercentInput(percentText);
    if (percent === undefined) return setFormError(`Use a percent between ${PERCENT_MIN}% and ${PERCENT_MAX}%, or leave blank.`);
    const maxTokens = parseTokenInput(tokensText);
    if (maxTokens === undefined) return setFormError(`Use a token cap like 200k or 1m (${formatTokens(TOKENS_MIN)}–10M), or leave blank.`);
    if (percent === null && maxTokens === null) return setFormError("Set a percent, a token cap, or switch mode to Off.");
    onAdd({ providerId, model: targetModel, disabled: false, percent, maxTokens });
  }

  return (
    <div className="space-y-3 border-t border-foreground/[0.07] bg-muted/20 px-4 py-3">
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">Harness</label>
          <Select value={providerId} onValueChange={(next) => { setProviderId(next); setModel(ALL_MODELS); setFormError(null); }}>
            <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Choose harness" /></SelectTrigger>
            <SelectContent>
              {providers.map((p) => (
                <SelectItem key={p.id} value={p.id} disabled={!p.supportsCompact}>
                  {p.displayName}{p.supportsCompact ? "" : " (No compaction)"}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">Model</label>
          <Select value={model} onValueChange={setModel} disabled={!providerId || loadingModels}>
            <SelectTrigger className="h-8 text-xs"><SelectValue placeholder={loadingModels ? "Loading models…" : "All models"} /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_MODELS}>All models</SelectItem>
              {models.map((item) => <SelectItem key={item.id} value={item.id}>{item.displayName}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          {(["custom", "off"] as const).map((next) => (
            <Button key={next} type="button" size="sm" variant={mode === next ? "secondary" : "outline"} className="h-8 px-2.5 text-xs" onClick={() => { setMode(next); setFormError(null); }}>
              {next === "custom" ? "Custom limit" : "Turn off"}
            </Button>
          ))}
        </div>

        {mode === "custom" && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1">
              <Input type="text" inputMode="numeric" value={percentText} placeholder="Off" aria-label="Override percent" className="h-8 w-16 px-2 text-center text-xs tabular-nums" onChange={(e) => { setPercentText(e.target.value); setFormError(null); }} />
              <span className="text-xs text-muted-foreground">%</span>
            </div>
            <span className="text-xs text-muted-foreground">or</span>
            <Input type="text" value={tokensText} placeholder="Token cap (e.g. 200k)" aria-label="Override token cap" className="h-8 w-40 px-2.5 text-xs tabular-nums" onChange={(e) => { setTokensText(e.target.value); setFormError(null); }} />
          </div>
        )}
      </div>

      {formError && <p className="text-xs text-destructive" role="alert">{formError}</p>}

      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" className="h-8 text-xs" onClick={onCancel}>Cancel</Button>
        <Button type="button" size="sm" className="h-8 text-xs" disabled={!providerId} onClick={submit}>Save override</Button>
      </div>
    </div>
  );
}

function AutoCompactSettings() {
  const rpc = useRpc<typeof autoCompactRpcContract>();
  const [view, setView] = useState<View | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [addingOverride, setAddingOverride] = useState(false);
  const [moreToggled, setMoreToggled] = useState<boolean | null>(null);
  const [harnessLimit, setHarnessLimit] = useState<ThreadLimit | null>(null);

  const reqId = useRef(0);
  const confirmed = useRef<AutoCompactConfig | null>(null);
  const modelCache = useRef(new Map<string, readonly ModelOption[]>());

  useEffect(() => {
    let live = true;
    rpc.call("getView", {}).then(
      (loaded) => {
        if (!live) return;
        confirmed.current = loaded.config;
        setView(loaded);
        // With the user's own limit on, the thread's number is that limit, not the harness's.
        setHarnessLimit(loaded.config.enabled ? null : readThreadLimit());
      },
      (err: unknown) => live && setError(errorMessage(err)),
    );
    return () => {
      live = false;
    };
  }, [rpc]);

  useRealtime("config.changed", (payload) => {
    if (typeof payload === "object" && payload !== null && "config" in payload) {
      const next = (payload as { config: AutoCompactConfig }).config;
      confirmed.current = next;
      setView((cur) => (cur ? { ...cur, config: next } : cur));
    }
  });

  const loadModels = useCallback(
    async (providerId: string): Promise<readonly ModelOption[]> => {
      const cached = modelCache.current.get(providerId);
      if (cached) return cached;
      try {
        const { models } = await rpc.call("listModels", { providerId });
        modelCache.current.set(providerId, models);
        return models;
      } catch {
        return [];
      }
    },
    [rpc],
  );

  if (!view) {
    return (
      <p className={`text-sm ${error ? "text-destructive" : "text-muted-foreground"}`} role={error ? "alert" : "status"}>
        {error ?? "Loading auto-compact settings…"}
      </p>
    );
  }

  const { config, providers } = view;
  const providerById = new Map(providers.map((p) => [p.id, p]));
  const unsupportedNames = providers.filter((p) => !p.supportsCompact).map((p) => p.displayName);

  function save(next: AutoCompactConfig): void {
    const id = ++reqId.current;
    setView((cur) => (cur ? { ...cur, config: next } : cur));
    setError(null);
    setSaving(true);
    rpc.call("saveConfig", next).then(
      ({ config: saved }) => {
        confirmed.current = saved;
        if (id !== reqId.current) return;
        setView((cur) => (cur ? { ...cur, config: saved } : cur));
        setSaving(false);
      },
      (err: unknown) => {
        if (id !== reqId.current) return;
        if (confirmed.current) setView((cur) => (cur ? { ...cur, config: confirmed.current! } : cur));
        setError(errorMessage(err));
        setSaving(false);
      },
    );
  }

  const own = config.enabled;
  const moreOpen = moreToggled ?? (config.maxTokens !== null || config.overrides.length > 0);
  const choose = (enabled: boolean) => () => {
    if (enabled !== config.enabled) save({ ...config, enabled });
  };
  const chooseByKey = (enabled: boolean) => (e: { key: string; preventDefault: () => void }) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    choose(enabled)();
  };
  const rowClass = (active: boolean) =>
    `flex min-h-[62px] cursor-pointer items-center gap-3.5 px-4 py-3 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${active ? "bg-foreground/[0.05]" : "hover:bg-foreground/[0.025]"}`;

  return (
    <div className="w-full space-y-4">
      <div className="overflow-hidden rounded-xl border border-foreground/[0.09]">
        <div role="radiogroup" aria-label="Who compacts your threads" className="divide-y divide-foreground/[0.07]">
          <div role="radio" aria-checked={!own} tabIndex={0} onClick={choose(false)} onKeyDown={chooseByKey(false)} className={rowClass(!own)}>
            <RadioMark active={!own} />
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-medium text-foreground">Harness default</h3>
              <p className="mt-0.5 text-xs text-muted-foreground">Each harness, like Claude Code, compacts on its own.</p>
            </div>
            {harnessLimit && (
              <span className={`shrink-0 text-sm tabular-nums transition-colors duration-200 ${own ? "text-muted-foreground" : "text-foreground"}`}>
                {harnessLimit.percent}% <span className="text-muted-foreground">· {formatTokens(harnessLimit.tokens)}</span>
              </span>
            )}
          </div>
          <div role="radio" aria-checked={own} tabIndex={0} onClick={choose(true)} onKeyDown={chooseByKey(true)} className={rowClass(own)}>
            <RadioMark active={own} />
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-medium text-foreground">My own limit</h3>
              <p className="mt-0.5 text-xs text-muted-foreground">Cloudroom compacts idle threads at your limit.</p>
            </div>
            {own ? (
              <PercentChips config={config} onSave={save} />
            ) : (
              <span className="shrink-0 text-sm tabular-nums text-muted-foreground">{formatRuleSummary(config)}</span>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-foreground/[0.07] px-4 py-2.5 text-xs text-muted-foreground">
          <button type="button" aria-expanded={moreOpen} className="flex cursor-pointer items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setMoreToggled(!moreOpen)}>
            <Icon name="ChevronRight" className={`size-3.5 transition-transform duration-200 ${moreOpen ? "rotate-90" : ""}`} aria-hidden />
            More options
          </button>
          <span className={error ? "text-destructive" : ""} role={error ? "alert" : "status"} aria-live="polite">
            {error ?? (saving ? "Saving…" : "Saved")}
          </span>
        </div>

        {moreOpen && (
          <div className={`flex flex-col gap-2 border-t border-foreground/[0.07] px-4 py-3.5 transition-opacity sm:flex-row sm:items-center sm:justify-between ${own ? "" : "opacity-55"}`}>
            <div>
              <span className="text-xs font-medium text-foreground">
                Token cap <span className="font-normal text-muted-foreground">(optional)</span>
              </span>
              <p className="text-xs text-muted-foreground">Compacts at this many tokens, if that comes before your percentage. Useful for 1M models.</p>
            </div>
            <LimitInput key={`tok-${config.maxTokens ?? "none"}`} value={config.maxTokens} format={formatTokens} parse={parseTokenInput} placeholder="None (e.g. 200k)" ariaLabel="Default token cap" className="w-36 px-2.5" clearable onSave={(maxTokens) => save({ ...config, maxTokens })} />
          </div>
        )}
      </div>

      {moreOpen && (
        <div className={`overflow-hidden rounded-xl border border-foreground/[0.09] transition-opacity ${own ? "" : "opacity-55"}`}>
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <h3 className="text-sm font-medium text-foreground">Harness & model overrides</h3>
              <p className="mt-0.5 text-xs text-muted-foreground">Set tighter limits or turn off auto-compact for a specific harness or model.</p>
            </div>
            {!addingOverride && (
              <Button type="button" size="sm" variant="outline" className="h-8 shrink-0 gap-1.5 text-xs" disabled={!providers.some((p) => p.supportsCompact)} onClick={() => setAddingOverride(true)}>
                <Icon name="Plus" className="size-3.5" aria-hidden />
                Add override
              </Button>
            )}
          </div>

          {config.overrides.length > 0 ? (
            <div className="divide-y divide-foreground/[0.07] border-t border-foreground/[0.07]">
              {config.overrides.map((entry) => {
                const label = providerById.get(entry.providerId)?.displayName ?? entry.providerId;
                return (
                  <div key={overrideKey(entry.providerId, entry.model)} className="flex items-center justify-between gap-3 px-4 py-2.5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ProviderIcon providerKind="agent" provider={{ id: entry.providerId }} fallback="Bot" className="size-3.5 shrink-0" aria-hidden />
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-foreground">{label}</div>
                        <div className="truncate text-xs text-muted-foreground">{entry.model ?? "All models"}</div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-foreground tabular-nums">{formatRuleSummary(entry)}</span>
                      <Button type="button" size="sm" variant="ghost" className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive" aria-label={`Remove override for ${label}${entry.model ? ` ${entry.model}` : ""}`} onClick={() => save({ ...config, overrides: replaceOverride(config.overrides, entry.providerId, entry.model, null) })}>
                        <Icon name="Trash2" className="size-3.5" aria-hidden />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : !addingOverride ? (
            <p className="border-t border-foreground/[0.07] px-4 py-3 text-xs text-muted-foreground">No overrides yet. Every supported harness uses your limit.</p>
          ) : null}

          {addingOverride && (
            <AddOverrideForm
              providers={providers}
              defaultPercent={config.percent}
              loadModels={loadModels}
              onAdd={(entry) => {
                save({ ...config, overrides: replaceOverride(config.overrides, entry.providerId, entry.model, entry) });
                setAddingOverride(false);
              }}
              onCancel={() => setAddingOverride(false)}
            />
          )}
        </div>
      )}

      {moreOpen && (
        <p className="text-xs text-muted-foreground">
          Cloud threads auto-compact while the Cloudroom desktop app is open. Your own limit replaces Claude Code's 400k auto-compact limit. Subagents and Director threads are skipped (Director has its own setting).
          {unsupportedNames.length > 0 ? ` No manual compaction: ${unsupportedNames.join(", ")}.` : ""}
        </p>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "configuration", component: AutoCompactSettings });
});
