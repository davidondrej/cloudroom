import { useEffect, useState } from "react";
import {
  definePluginApp,
  useRpc,
  type StandardSchemaV1InferOutput,
} from "@cloudroom/plugin-sdk/app";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import { Switch } from "@cloudroom/shared-ui/switch";
import type { backupLoginRpcContract, Provider } from "./server.js";

type Config = StandardSchemaV1InferOutput<
  (typeof backupLoginRpcContract)["getConfig"]["output"]
>;

const ITEMS: readonly [Provider, string][] = [
  ["claude-code", "Claude Code"],
  ["codex", "Codex"],
  ["acp-cursor", "Grok Build & Cursor"],
  ["acp-antigravity", "Antigravity"],
];

export function BackupLoginSettings() {
  const rpc = useRpc<typeof backupLoginRpcContract>();
  const [config, setConfig] = useState<Config | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    rpc.call("getConfig", null).then(
      (loaded) => live && setConfig(loaded),
      (err: unknown) => live && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      live = false;
    };
  }, [rpc]);

  if (!config) {
    return (
      <p className={`text-sm ${error ? "text-destructive" : "text-muted-foreground"}`}>
        {error ?? "Loading settings…"}
      </p>
    );
  }

  const save = (next: Config) => {
    const prev = config;
    const normalized: Config = next.riskAccepted ? next : { riskAccepted: false, providers: [] };
    setConfig(normalized);
    setError(null);
    rpc.call("setConfig", normalized).then(setConfig, (err: unknown) => {
      setConfig(prev);
      setError(err instanceof Error ? err.message : String(err));
    });
  };

  return (
    <div className="w-full space-y-5">
      <div>
        <h3 className="text-sm font-medium text-foreground">Backup Login</h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          When a thread hits a plan limit while this app is open, waits 15–45s and continues on
          another signed-in account with room left. Switches at most once every 10 minutes per
          provider and stops when all accounts are full.
        </p>
      </div>

      <div className="rounded-md border border-border/80 bg-muted/30 p-3.5">
        <p className="text-xs leading-relaxed text-muted-foreground">
          Automated switching between subscriptions may violate a provider&apos;s terms of service
          and could lead to account suspension. You accept full responsibility for enabling this.
        </p>
        <label htmlFor="backup-login-risk" className="mt-3 flex cursor-pointer items-center gap-2.5">
          <Checkbox
            id="backup-login-risk"
            checked={config.riskAccepted}
            onCheckedChange={(checked) => save({ ...config, riskAccepted: checked === true })}
          />
          <span className="text-sm font-medium text-foreground">
            I understand and accept the risk
          </span>
        </label>
      </div>

      <div className="divide-y divide-border/60 rounded-md border border-border/80">
        {ITEMS.map(([provider, label]) => {
          const checked = config.riskAccepted && config.providers.includes(provider);
          const id = `backup-login-${provider}`;
          return (
            <div key={provider} className="flex min-h-10 items-center justify-between gap-3 px-3 py-2">
              <label
                htmlFor={id}
                className={`text-sm ${config.riskAccepted ? "cursor-pointer text-foreground" : "cursor-not-allowed text-muted-foreground"}`}
              >
                {label}
              </label>
              <Switch
                id={id}
                checked={checked}
                disabled={!config.riskAccepted}
                aria-label={label}
                onCheckedChange={(on) =>
                  save({
                    ...config,
                    providers: on
                      ? [...new Set([...config.providers, provider])]
                      : config.providers.filter((p) => p !== provider),
                  })
                }
              />
            </div>
          );
        })}
      </div>

      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "configuration", component: BackupLoginSettings });
});
