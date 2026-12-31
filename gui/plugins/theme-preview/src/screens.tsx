import { Badge } from "@cloudroom/shared-ui/badge";
import { Button } from "@cloudroom/shared-ui/button";
import { Switch } from "@cloudroom/shared-ui/switch";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { previewChromeFlags } from "./contrast.js";

export type ScreenKind = "thread" | "new" | "split" | "settings";

export const SCREEN_TABS: readonly { id: ScreenKind; label: string }[] = [
  { id: "thread", label: "Thread" },
  { id: "new", label: "New thread" },
  { id: "split", label: "Split" },
  { id: "settings", label: "Settings" },
];

function MockSidebar({ active }: { active: string }) {
  const rows = [
    { id: "t1", title: "Ship theme live reload", status: "active" },
    { id: "t2", title: "Audit token contrast", status: "unread" },
    { id: "t3", title: "Simplify plugin builds", status: "idle" },
  ];
  return (
    <aside className="flex w-[220px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar p-2.5 text-sidebar-foreground">
      <div className="mb-2 flex items-center justify-between px-1.5 text-xs font-medium text-muted-foreground">
        <span>cloudroom</span>
        <span className="rounded bg-surface-selected px-1.5 py-0.5 text-[10px] text-foreground">3</span>
      </div>
      <div className="flex flex-col gap-0.5">
        {rows.map((r) => (
          <div
            key={r.id}
            className={cn(
              "flex items-center justify-between rounded-md px-2 py-1.5 text-xs",
              r.id === active ? "bg-surface-selected font-medium text-foreground" : "hover:bg-state-hover text-sidebar-foreground/85",
            )}
          >
            <span className="truncate">{r.title}</span>
            {r.status === "active" ? <span className="size-1.5 shrink-0 rounded-full bg-success" /> : null}
            {r.status === "unread" ? <span className="size-1.5 shrink-0 rounded-full bg-attention" /> : null}
          </div>
        ))}
      </div>
      <div className="mt-auto border-t border-sidebar-border pt-2 text-[11px] text-subtle-foreground">
        Settings · Plugins
      </div>
    </aside>
  );
}

function MockThreadBody({ title, compact }: { title: string; compact: boolean }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col bg-canvas">
      <header className="flex h-10 shrink-0 items-center justify-between border-b border-border-seam px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{title}</span>
          {!compact ? <Badge variant="secondary">main</Badge> : null}
        </div>
        <Badge variant="outline" className="text-success border-success/40">Checks passed</Badge>
      </header>
      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-3.5 text-xs">
        <div className="ml-auto max-w-[82%] rounded-lg bg-surface-recessed px-3 py-2 text-foreground">
          Update the card borders and verify WCAG contrast on every ink token.
        </div>
        <div className="space-y-2 text-foreground">
          <p className="leading-relaxed">
            Updated <span className="font-mono text-file-accent">theme.css</span> and checked ink tokens against{" "}
            <span className="font-mono text-timeline-accent">--canvas</span>.
          </p>
          <div className="overflow-hidden rounded-md border border-border-hairline bg-card font-mono text-[11px]">
            <div className="bg-diff-removed/15 px-2.5 py-1 text-diff-removed">- --border: oklch(0.92 0 0);</div>
            <div className="bg-diff-added/15 px-2.5 py-1 text-diff-added">+ --border: oklch(0.86 0 0);</div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Badge className="bg-success/15 text-success border-0">AA 7.4</Badge>
            <Badge className="bg-warning/15 text-warning border-0">Large 3.2</Badge>
            <Badge className="bg-pr-merged/15 text-pr-merged border-0">Merged</Badge>
          </div>
        </div>
      </div>
      <div className="border-t border-border-seam p-2.5">
        <div className="flex items-center justify-between rounded-lg border border-input bg-card px-3 py-2 ring-1 ring-ring/20">
          <span className="text-xs text-muted-foreground">Ask a follow-up…</span>
          <Button size="sm">Send</Button>
        </div>
      </div>
    </div>
  );
}

export function MockScreenFrame({
  screen,
  themeName,
  mode,
  width,
}: {
  screen: ScreenKind;
  themeName: string;
  mode: "light" | "dark";
  width: number;
}) {
  const layout = previewChromeFlags(width);

  return (
    <div
      style={{ height: layout.height }}
      className="flex w-full overflow-hidden rounded-xl border border-border bg-canvas text-foreground shadow-sm"
    >
      {layout.showSidebar ? <MockSidebar active={screen === "new" ? "" : "t1"} /> : null}

      {screen === "thread" ? (
        <>
          <MockThreadBody title="Ship theme live reload" compact={layout.compact} />
          {layout.showInfoRail ? (
            <aside className="flex w-[220px] shrink-0 flex-col gap-2 border-l border-border-seam bg-card p-3 text-xs">
              <div className="font-medium text-foreground">Thread info</div>
              <div className="flex justify-between text-muted-foreground">
                <span>Theme</span>
                <span className="text-foreground">{themeName}</span>
              </div>
              <div className="flex justify-between text-muted-foreground">
                <span>Mode</span>
                <span className="text-foreground">{mode}</span>
              </div>
              <div className="flex justify-between text-muted-foreground">
                <span>Files</span>
                <span className="font-mono text-file-accent">theme.css</span>
              </div>
            </aside>
          ) : null}
        </>
      ) : null}

      {screen === "new" ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
          <div className="space-y-1">
            <h3 className="text-lg font-semibold text-foreground">Start a new thread</h3>
            <p className="text-xs text-muted-foreground">Pick a project or ask an agent to build something.</p>
          </div>
          <div className="w-full max-w-md rounded-xl border border-input bg-card p-3 text-left shadow-xs">
            <div className="pb-6 text-xs text-muted-foreground">Describe your task…</div>
            <div className="flex items-center justify-between border-t border-border-hairline pt-2">
              <span className="text-[11px] text-subtle-foreground">Claude Code · Local</span>
              <Button size="sm">Start</Button>
            </div>
          </div>
        </div>
      ) : null}

      {screen === "split" ? (
        <div className={cn("flex min-w-0 flex-1", layout.splitSideBySide ? "flex-row" : "flex-col")}>
          <div className="flex min-h-0 min-w-0 flex-1 border-r border-border-seam">
            <MockThreadBody title="Left pane · Active" compact />
          </div>
          <div className="relative flex min-h-0 min-w-0 flex-1 opacity-85">
            <MockThreadBody title="Right pane · Secondary" compact />
          </div>
        </div>
      ) : null}

      {screen === "settings" ? (
        <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-5">
          <div>
            <h3 className="text-sm font-semibold">Appearance</h3>
            <p className="text-xs text-muted-foreground">Customize colors, mode, and typography.</p>
          </div>
          <div className="space-y-3 rounded-lg border border-border bg-card p-4 text-xs">
            <div className="flex items-center justify-between">
              <div>
                <div className="font-medium text-foreground">Active theme</div>
                <div className="text-muted-foreground">{themeName} ({mode})</div>
              </div>
              <Button variant="outline" size="sm">Change</Button>
            </div>
            <div className="flex items-center justify-between border-t border-border-hairline pt-3">
              <div>
                <div className="font-medium text-foreground">High contrast borders</div>
                <div className="text-muted-foreground">Emphasize pane seams and dividers.</div>
              </div>
              <Switch checked aria-label="High contrast borders" />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
