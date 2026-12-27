import { useCallback, useEffect, useState, type ReactNode } from "react";
import { definePluginApp, useRealtime, useRpc } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@cloudroom/shared-ui/select";
import { Switch } from "@cloudroom/shared-ui/switch";
import type { skillCleanupRpcContract } from "./server.js";
import type { CleanupConfig, CleanupMode, CleanupSchedule, CleanupState, Proposal } from "./src/types.js";

const MODE_LABELS: Record<CleanupMode, string> = {
  propose: "Propose & approve (default)",
  hybrid: "Hybrid (auto-archive dead, ask to rewrite)",
  autonomous: "Autonomous (archive + rewrite, with Undo)",
};

const KIND_LABELS: Record<Proposal["kind"], string> = {
  "archive-unused": "Unused",
  "archive-duplicate": "Duplicate",
  "rewrite-bloated": "Rewrite",
};

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function SettingRow({ title, desc, control }: { title: string; desc: string; control: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div>
        <div className="text-sm font-medium">{title}</div>
        <div className="text-xs text-muted-foreground">{desc}</div>
      </div>
      {control}
    </div>
  );
}

function SkillCleanupSettings() {
  const rpc = useRpc<typeof skillCleanupRpcContract>();
  const [state, setState] = useState<CleanupState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setState(await rpc.call("getState", {}));
    } catch (e) {
      setError(errMsg(e));
    }
  }, [rpc]);

  useEffect(() => { void load(); }, [load]);
  useRealtime("state.changed", () => { void load(); });

  async function act(label: string, fn: () => Promise<CleanupState>) {
    setBusy(label);
    setError(null);
    try {
      setState(await fn());
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  const updateConfig = (patch: Partial<CleanupConfig>) =>
    state && void act("saving", () => rpc.call("updateConfig", { ...state.config, ...patch }));

  if (!state) return <p className="text-xs text-muted-foreground">Loading Skill Cleanup…</p>;
  const { config, proposals, history, lastSummary, lastScanAt } = state;
  const locked = busy !== null;

  return (
    <div className="space-y-5">
      {error && <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>}

      <div className="divide-y divide-border/60 rounded-lg border border-border/60 bg-card">
        <SettingRow
          title="Cleanup mode"
          desc="All archives and rewrites stay reversible."
          control={
            <Select value={config.mode} onValueChange={(v) => updateConfig({ mode: v as CleanupMode })} disabled={locked}>
              <SelectTrigger className="h-8 w-64 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(Object.keys(MODE_LABELS) as CleanupMode[]).map((m) => <SelectItem key={m} value={m}>{MODE_LABELS[m]}</SelectItem>)}
              </SelectContent>
            </Select>
          }
        />
        <SettingRow
          title="Unused threshold & schedule"
          desc="Skills newer than this window are never flagged."
          control={
            <div className="flex items-center gap-2">
              <Select value={String(config.unusedDays)} onValueChange={(v) => updateConfig({ unusedDays: Number(v) as 30 | 60 | 90 })} disabled={locked}>
                <SelectTrigger className="h-8 w-24 text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="30">30 days</SelectItem>
                  <SelectItem value="60">60 days</SelectItem>
                  <SelectItem value="90">90 days</SelectItem>
                </SelectContent>
              </Select>
              <Select value={config.schedule} onValueChange={(v) => updateConfig({ schedule: v as CleanupSchedule })} disabled={locked}>
                <SelectTrigger className="h-8 w-28 text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="weekly">Weekly</SelectItem>
                  <SelectItem value="biweekly">Biweekly</SelectItem>
                  <SelectItem value="monthly">Monthly</SelectItem>
                  <SelectItem value="manual">Manual only</SelectItem>
                </SelectContent>
              </Select>
            </div>
          }
        />
        <SettingRow
          title="Tighten bloated skills (AI)"
          desc="Draft shorter versions for up to 2 oversized active skills per scan."
          control={<Switch checked={config.rewriteBloated} onCheckedChange={(v) => updateConfig({ rewriteBloated: v })} disabled={locked} />}
        />
        <SettingRow
          title="Scan third-party agent folders"
          desc="Include ~/.hermes, ~/.claude, ~/.codex, ~/.cursor, and ~/.pi global skills."
          control={<Switch checked={config.includeThirdParty} onCheckedChange={(v) => updateConfig({ includeThirdParty: v })} disabled={locked} />}
        />
        <SettingRow
          title="Open review thread on scheduled findings"
          desc="Starts one short thread only when proposals need review."
          control={<Switch checked={config.notifyThread} onCheckedChange={(v) => updateConfig({ notifyThread: v })} disabled={locked} />}
        />
      </div>

      <div className="rounded-lg border border-border/60 bg-card">
        <div className="flex items-center justify-between gap-4 border-b border-border/60 px-4 py-3">
          <div>
            <div className="text-sm font-medium">Proposals ({proposals.length})</div>
            <div className="text-xs text-muted-foreground">
              {lastSummary && lastScanAt
                ? `Last scan ${new Date(lastScanAt).toLocaleString()} · ${lastSummary.scanned} scanned, ${lastSummary.unused} unused, ${lastSummary.duplicates} dupes`
                : "No scan yet. Global skills only — Git repos are never touched."}
            </div>
          </div>
          <div className="flex items-center gap-2">
            {proposals.length > 1 && (
              <Button size="sm" variant="secondary" className="h-8 text-xs" disabled={locked} onClick={() => void act("all", () => rpc.call("applyAll", {}))}>
                Approve all
              </Button>
            )}
            <Button size="sm" className="h-8 text-xs" disabled={locked} onClick={() => void act("scan", () => rpc.call("runScan", {}))}>
              {busy === "scan" ? "Scanning…" : "Scan now"}
            </Button>
          </div>
        </div>

        {proposals.length === 0 ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">Nothing pending.</p>
        ) : (
          <div className="divide-y divide-border/60">
            {proposals.map((p) => (
              <div key={p.id} className="space-y-2 px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-sm font-medium">
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase text-muted-foreground">{KIND_LABELS[p.kind]}</span>
                      <span className="truncate font-mono text-xs">{p.skillName}</span>
                      <span className="truncate text-xs font-normal text-muted-foreground">{p.sourceRoot}</span>
                    </div>
                    <div className="mt-0.5 text-xs text-muted-foreground">{p.reason}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {p.rewrittenContent && (
                      <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setExpanded(expanded === p.id ? null : p.id)}>
                        {expanded === p.id ? "Hide" : "Preview"}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-muted-foreground" disabled={locked} onClick={() => void act(p.id, () => rpc.call("dismissProposal", { id: p.id }))}>
                      Skip
                    </Button>
                    <Button size="sm" variant="secondary" className="h-7 px-2.5 text-xs" disabled={locked} onClick={() => void act(p.id, () => rpc.call("applyProposal", { id: p.id }))}>
                      {p.kind === "rewrite-bloated" ? "Apply" : "Archive"}
                    </Button>
                  </div>
                </div>
                {expanded === p.id && p.rewrittenContent && (
                  <pre className="max-h-56 overflow-auto rounded-md bg-muted/50 p-2.5 text-[11px] leading-relaxed">{p.rewrittenContent}</pre>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {history.length > 0 && (
        <div className="rounded-lg border border-border/60 bg-card">
          <div className="border-b border-border/60 px-4 py-3 text-sm font-medium">Recent archives &amp; edits (Undo)</div>
          <div className="divide-y divide-border/60">
            {history.slice(0, 15).map((h) => (
              <div key={h.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                <div className="min-w-0">
                  <div className="truncate font-mono text-xs">{h.skillName}</div>
                  <div className="truncate text-xs text-muted-foreground">{h.reason}</div>
                </div>
                {h.restoredAt ? (
                  <span className="text-xs text-muted-foreground">Restored</span>
                ) : (
                  <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={locked} onClick={() => void act(h.id, () => rpc.call("restoreEntry", { id: h.id }))}>
                    Restore
                  </Button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "skill-cleanup", component: SkillCleanupSettings });
});
