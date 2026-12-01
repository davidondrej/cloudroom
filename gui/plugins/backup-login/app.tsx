import { useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  useRealtime,
  useRpc,
  type StandardSchemaV1InferOutput,
} from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import { Switch } from "@cloudroom/shared-ui/switch";
import {
  PROVIDER_LABELS,
  PROVIDERS,
  STATE_CHANGED,
  type BackupLoginConfig,
  type Provider,
  type backupLoginRpcContract,
} from "./src/contract.js";

type State = StandardSchemaV1InferOutput<
  (typeof backupLoginRpcContract)["getState"]["output"]
>;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function formatRelativeTime(at: number): string {
  const diffSec = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

export function BackupLoginSettings() {
  const rpc = useRpc<typeof backupLoginRpcContract>();
  const [state, setState] = useState<State | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmed = useRef<State | null>(null);
  const saves = useRef<Promise<void>>(Promise.resolve());
  const newest = useRef(0);

  const reload = () => {
    rpc.call("getState", null).then(
      (loaded) => {
        confirmed.current = loaded;
        setState(loaded);
      },
      (loadError: unknown) => setError(errorMessage(loadError)),
    );
  };

  useEffect(() => {
    let live = true;
    rpc.call("getState", null).then(
      (loaded) => {
        if (!live) return;
        confirmed.current = loaded;
        setState(loaded);
      },
      (loadError: unknown) => live && setError(errorMessage(loadError)),
    );
    return () => {
      live = false;
    };
  }, [rpc]);

  useRealtime(STATE_CHANGED, reload);

  if (state === null) {
    return (
      <p
        className={`text-sm ${error === null ? "text-muted-foreground" : "text-destructive"}`}
        role={error === null ? "status" : "alert"}
      >
        {error ?? "Loading settings…"}
      </p>
    );
  }

  function saveConfig(nextConfig: BackupLoginConfig): void {
    const mine = ++newest.current;
    const optimistic: State = {
      config: nextConfig.riskAccepted
        ? nextConfig
        : {
            riskAccepted: false,
            providers: {
              "claude-code": false,
              codex: false,
              "acp-cursor": false,
              "acp-antigravity": false,
            },
          },
      history: state?.history ?? [],
    };
    setState(optimistic);
    setError(null);
    setSaving(true);
    saves.current = saves.current
      .then(() => rpc.call("setConfig", optimistic.config))
      .then(
        (saved) => {
          confirmed.current = saved;
          if (mine !== newest.current) return;
          setState(saved);
          setSaving(false);
        },
        (saveError: unknown) => {
          if (mine !== newest.current) return;
          setState(confirmed.current);
          setError(errorMessage(saveError));
          setSaving(false);
        },
      );
  }

  function clearHistory(): void {
    setError(null);
    rpc.call("clearHistory", null).then(
      (saved) => {
        confirmed.current = saved;
        setState(saved);
      },
      (clearError: unknown) => setError(errorMessage(clearError)),
    );
  }

  const toggleProvider = (provider: Provider, checked: boolean) => {
    if (!state.config.riskAccepted) return;
    saveConfig({
      ...state.config,
      providers: {
        ...state.config.providers,
        [provider]: checked,
      },
    });
  };

  return (
    <div className="w-full space-y-5">
      <div>
        <h3 className="text-sm font-medium text-foreground">Backup Login</h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          When a thread hits a plan limit while this app is open, waits briefly
          (15–45s) and continues on another signed-in account with room left.
          Switches at most once every 10 minutes per provider and stops when all
          accounts are full.
        </p>
      </div>

      <div className="rounded-md border border-border/80 bg-muted/30 p-3.5">
        <p className="text-xs leading-relaxed text-muted-foreground">
          Automated switching between subscriptions may violate a provider&apos;s
          terms of service and could lead to account suspension. You accept full
          responsibility for enabling this.
        </p>
        <label
          htmlFor="backup-login-risk"
          className="mt-3 flex cursor-pointer items-center gap-2.5"
        >
          <Checkbox
            id="backup-login-risk"
            checked={state.config.riskAccepted}
            onCheckedChange={(checked) =>
              saveConfig({
                ...state.config,
                riskAccepted: checked === true,
              })
            }
          />
          <span className="text-sm font-medium text-foreground">
            I understand and accept the risk
          </span>
        </label>
      </div>

      <div>
        <h4 className="text-xs font-medium text-muted-foreground">Providers</h4>
        <div className="mt-2 divide-y divide-border/60 rounded-md border border-border/80">
          {PROVIDERS.map((provider) => {
            const enabled =
              state.config.riskAccepted && state.config.providers[provider];
            const id = `backup-login-provider-${provider}`;
            return (
              <div
                key={provider}
                className="flex min-h-10 items-center justify-between gap-3 px-3 py-2"
              >
                <label
                  htmlFor={id}
                  className={`text-sm ${
                    state.config.riskAccepted
                      ? "cursor-pointer text-foreground"
                      : "cursor-not-allowed text-muted-foreground"
                  }`}
                >
                  {PROVIDER_LABELS[provider]}
                </label>
                <Switch
                  id={id}
                  checked={enabled}
                  disabled={!state.config.riskAccepted}
                  aria-label={PROVIDER_LABELS[provider]}
                  onCheckedChange={(checked) =>
                    toggleProvider(provider, checked === true)
                  }
                />
              </div>
            );
          })}
        </div>
      </div>

      <div>
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-medium text-muted-foreground">
            Recent switches
          </h4>
          {state.history.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs text-muted-foreground"
              onClick={clearHistory}
            >
              Clear
            </Button>
          ) : null}
        </div>
        <div className="mt-2 rounded-md border border-border/80">
          {state.history.length > 0 ? (
            <div className="divide-y divide-border/60">
              {state.history.map((entry, idx) => (
                <div
                  key={`${entry.at}-${entry.provider}-${idx}`}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                >
                  <span className="min-w-0 truncate text-foreground">
                    <span className="font-medium">
                      {PROVIDER_LABELS[entry.provider]}
                    </span>
                    {" · "}
                    {entry.from} → {entry.to}
                  </span>
                  <span className="shrink-0 text-muted-foreground">
                    {formatRelativeTime(entry.at)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="px-3 py-3 text-xs text-muted-foreground">
              No switches yet.
            </p>
          )}
        </div>
      </div>

      <div className="flex min-h-5 justify-end" aria-live="polite">
        <span
          className={`text-xs ${error === null ? "text-muted-foreground" : "text-destructive"}`}
          role={error === null ? "status" : "alert"}
        >
          {error ?? (saving ? "Saving…" : "Saved")}
        </span>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "configuration",
    component: BackupLoginSettings,
  });
});
