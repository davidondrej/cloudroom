import { useState } from "react";
import type { PluginMessageDirectiveProps } from "@cloudroom/plugin-sdk/app";
import { Icon } from "@cloudroom/shared-ui/icon";
import { DEFAULT_GOAL, directorState } from "./learn.js";
import { Glyph, message, useDirector } from "./parts.js";

const DEFAULT_TINT = "#a78bfa";

/**
 * Inline early-graduation confirmation card (Option 3, David 2026-12-02, ADR 20261202-131532):
 * offered at 10 and 20 learnings or whenever the user asks in chat. Requires a human click so
 * prompt injections in other threads can never flip the Director into autonomous mode.
 */
export function DirectorModeCard({ attributes }: PluginMessageDirectiveProps) {
  const { rpc, view, setView } = useDirector();
  const cardKey = attributes.at?.trim() || "chat";
  const [saving, setSaving] = useState(false);
  const [localDismissed, setLocalDismissed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (view === null) {
    return (
      <div
        data-room-plugin="director"
        className="my-3 rounded-2xl border border-border/50 bg-composer/75 px-4 py-3 text-xs text-muted-foreground"
      >
        Loading Director status…
      </div>
    );
  }

  const tint = view.config.color || DEFAULT_TINT;
  const ink = `color-mix(in oklab, ${tint} 72%, var(--foreground))`;
  const wash = (pct: number) => `color-mix(in oklab, ${tint} ${pct}%, transparent)`;

  const learned = view.learned;
  const goal = learned?.goal ?? DEFAULT_GOAL;
  const done = learned?.reviewed ?? 0;
  const lessonCount = learned?.lessons.filter((l) => !l.disabled).length ?? 0;
  const alreadyAutonomous = directorState(view.config, learned) === "autonomous";
  const ready = done >= goal;
  const progressText = !ready ? `${done} / ${goal}` : `${lessonCount} learning${lessonCount === 1 ? "" : "s"}`;
  const dismissed = localDismissed || view.modeDismissed.includes(cardKey);

  const onGraduate = () => {
    if (saving || alreadyAutonomous) return;
    setSaving(true);
    setError(null);
    rpc
      .call("graduate", null)
      .then(setView, (cause: unknown) => setError(message(cause)))
      .finally(() => setSaving(false));
  };

  const onDismiss = () => {
    if (saving || dismissed) return;
    setLocalDismissed(true);
    setError(null);
    rpc.call("dismissModeCard", { key: cardKey }).then(setView, () => {});
  };

  if (dismissed && !alreadyAutonomous) {
    return (
      <div
        data-room-plugin="director"
        className="my-3 flex items-center gap-2 rounded-2xl border border-border/50 bg-composer/75 px-4 py-3 text-xs text-muted-foreground"
      >
        <span style={{ color: ink }}>
          <Glyph icon={view.config.icon} size={14} />
        </span>
        <span>
          Staying in ask-first mode (
          <strong className="font-medium tabular-nums text-foreground">
            {progressText}
          </strong>
          ). {ready ? "Switch to Autonomous anytime in settings." : "Ask anytime if you want me to act on my own early."}
        </span>
      </div>
    );
  }

  const rows = [
    {
      title: "Act on its own",
      detail: "Checks one stopped thread per ping and sends messages without asking first.",
    },
    {
      title: lessonCount > 0 ? `Keep all ${lessonCount} ${lessonCount === 1 ? "lesson" : "lessons"}` : "Keep learning from you",
      detail: "Your saved rules stay active and any new correction you give here is still remembered.",
    },
  ];

  return (
    <div
      data-room-plugin="director"
      className="my-3 space-y-2.5 rounded-2xl border border-border/50 bg-composer/75 p-4"
    >
      <div className="space-y-1.5">
        {rows.map((row) => (
          <div
            key={row.title}
            className="flex w-full items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left"
            style={{
              background: `linear-gradient(90deg, ${wash(15)} 0%, ${wash(6)} 60%, transparent 100%)`,
              borderColor: wash(30),
            }}
          >
            <span
              className="flex size-4.5 shrink-0 items-center justify-center rounded-full"
              style={{ background: tint, color: "#141414" }}
            >
              <Icon name="Check" className="size-3 stroke-[2.75]" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium leading-tight text-foreground">
                {row.title}
              </span>
              <span className="mt-0.5 block text-[12px] leading-snug text-muted-foreground">
                {row.detail}
              </span>
            </span>
          </div>
        ))}
      </div>

      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/40 pt-3">
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          <span style={{ color: ink }}>
            <Glyph icon={view.config.icon} size={14} />
          </span>
          {alreadyAutonomous ? (
            <span>
              Acting on its own
              {view.config.learning
                ? ` · ${lessonCount} ${lessonCount === 1 ? "lesson" : "lessons"} active`
                : ""}
            </span>
          ) : (
            <span>
              {ready ? "Ready with " : "Graduating early at "}
              <strong className="font-medium tabular-nums text-foreground">
                {progressText}
              </strong>{" "}
              · Switch back anytime in settings
            </span>
          )}
        </span>

        {alreadyAutonomous ? (
          <span
            className="inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-medium"
            style={{ background: wash(16), color: ink }}
          >
            <Icon name="Check" className="size-3.5 stroke-[2.5]" />
            Acting on its own
          </span>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={onDismiss}
              className="inline-flex h-8 cursor-pointer items-center rounded-full bg-state-hover px-3.5 text-[12.5px] font-medium text-muted-foreground transition-colors hover:bg-state-active hover:text-foreground disabled:cursor-default disabled:opacity-45"
            >
              Keep asking
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={onGraduate}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-4 text-[12.5px] font-semibold transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-45"
              style={{ background: tint, color: "#141414" }}
            >
              {saving ? "Switching…" : "Act on its own"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
