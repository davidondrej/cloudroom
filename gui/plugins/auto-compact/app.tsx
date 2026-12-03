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
import { Switch } from "@cloudroom/shared-ui/switch";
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
    <div className="space-y-3 border-t border-border/60 bg-muted/20 px-4 py-3">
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

  return (
    <div className="w-full space-y-4">
      <div className="overflow-hidden rounded-md border border-border/60">
        <div className="flex items-start justify-between gap-6 px-4 py-3.5">
          <div className="min-w-0">
            <h3 className="text-sm font-medium text-foreground">Auto-compact between turns</h3>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Automatically compacts idle Local and Cloud threads when context reaches your limit, so replies stay sharp without babysitting the meter.
            </p>
          </div>
          <Switch checked={config.enabled} size="default" aria-label="Auto-compact between turns" onCheckedChange={(enabled) => save({ ...config, enabled })} />
        </div>

        <div className={`space-y-4 border-t border-border/60 px-4 py-3.5 transition-opacity ${config.enabled ? "" : "opacity-55"}`}>
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <h4 className="text-sm font-medium text-foreground">Default limit</h4>
              <span className="text-xs text-muted-foreground tabular-nums">{formatRuleSummary(config)}</span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Compacts after a turn ends if either the percentage or token cap is reached.
            </p>
          </div>

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-xs font-medium text-foreground">Context percentage</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {PERCENT_PRESETS.map((preset) => (
                <Button key={preset} type="button" size="sm" variant={config.percent === preset ? "secondary" : "outline"} className="h-8 px-2.5 text-xs tabular-nums" onClick={() => save({ ...config, percent: preset })}>
                  {preset}%
                </Button>
              ))}
              <LimitInput key={`pct-${config.percent ?? "none"}`} value={config.percent} format={String} parse={parsePercentInput} placeholder="Off" ariaLabel="Default context percentage" className="w-16 px-2 text-center" suffix="%" onSave={(percent) => save({ ...config, percent })} />
            </div>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <span className="text-xs font-medium text-foreground">
                Token cap <span className="font-normal text-muted-foreground">(optional)</span>
              </span>
              <p className="text-xs text-muted-foreground">Useful for 1M models where quality drops before 75%.</p>
            </div>
            <LimitInput key={`tok-${config.maxTokens ?? "none"}`} value={config.maxTokens} format={formatTokens} parse={parseTokenInput} placeholder="None (e.g. 200k)" ariaLabel="Default token cap" className="w-36 px-2.5" clearable onSave={(maxTokens) => save({ ...config, maxTokens })} />
          </div>
        </div>
      </div>

      <div className={`overflow-hidden rounded-md border border-border/60 transition-opacity ${config.enabled ? "" : "opacity-55"}`}>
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
          <div className="divide-y divide-border/60 border-t border-border/60">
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
          <p className="border-t border-border/60 px-4 py-3 text-xs text-muted-foreground">No overrides yet. Every supported harness uses the default limit.</p>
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

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          Cloud threads auto-compact while the Cloudroom desktop app is open. When on, overrides Claude Code's 400k auto-compact limit. Subagents and Director threads are skipped (Director has its own setting).
          {unsupportedNames.length > 0 ? ` No manual compaction: ${unsupportedNames.join(", ")}.` : ""}
        </span>
        <span className={error ? "text-destructive" : "text-muted-foreground"} role={error ? "alert" : "status"} aria-live="polite">
          {error ?? (saving ? "Saving…" : "Saved")}
        </span>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "configuration", component: AutoCompactSettings });
});
