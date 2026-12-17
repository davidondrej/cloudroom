import { useEffect, useRef, useState } from "react";
import { definePluginApp } from "@cloudroom/plugin-sdk/app";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  isStreamerModeOn,
  offerStreamerMode,
  setStreamerMode,
  streamerModeHidden,
  type StreamerModeSetting,
  useDetectedRecordingApp,
  useRecordingDetectSupported,
  useStreamerMode,
  useStreamerModeHidden,
  useStreamerModeSetting,
} from "@cloudroom/shared-ui/lib/streamer-mode";
import { RadioGroup, RadioGroupItem } from "@cloudroom/shared-ui/radio-group";
import { Textarea } from "@cloudroom/shared-ui/textarea";

// Streamer mode's button in the sidebar, its command, and its settings: Off / While recording / Always, plus the
// user's own list of things to hide. Both stay on this computer (docs/scopes/streamer-mode.md).
const ICON = "streamer-mode:mask";
const FACE = "M12 8.8C9.6 7.2 6.3 6.6 3.2 7.2C2.5 7.35 2.1 7.95 2.15 8.6C2.5 13.3 4.4 17.2 7.9 17.2C10.1 17.2 10.8 14.8 12 14.8C13.2 14.8 13.9 17.2 16.1 17.2C19.6 17.2 21.5 13.3 21.85 8.6C21.9 7.95 21.5 7.35 20.8 7.2C17.7 6.6 14.4 7.2 12 8.8Z";
const EYES = "M5.4 11.2C6.4 10 8.8 10.1 9.8 11.9C8.8 13.3 6.3 13.2 5.4 11.2ZM18.6 11.2C17.6 10 15.2 10.1 14.2 11.9C15.2 13.3 17.7 13.2 18.6 11.2Z";
const OUT = "cubic-bezier(.22,.8,.3,1)";

/** The button's mask: an outline, filled and lit while the mode is on. It pops when it is put on. */
function MaskIcon({ className }: { className?: string }) {
  const [on] = useStreamerMode();
  const mask = useRef<SVGGElement>(null);
  const was = useRef(on);
  useEffect(() => {
    if (on && !was.current && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      mask.current?.animate(
        [
          { transform: "scale(.72) rotate(-9deg)", easing: OUT },
          { transform: "scale(1.12) rotate(2deg)", easing: OUT, offset: 0.55 },
          { transform: "none" },
        ],
        420,
      );
    }
    was.current = on;
  }, [on]);
  const shown = (visible: boolean) => ({ opacity: visible ? 1 : 0, transition: "opacity .16s" });
  return (
    <svg viewBox="0 0 24 24" className={className} style={{ color: on ? "var(--primary)" : undefined, transition: "color .2s" }}>
      {/* The sidebar dims its icons. This one is a light. */}
      {on ? <style>{`[data-icon="${ICON}"]{opacity:1!important}`}</style> : null}
      <g ref={mask} style={{ transformOrigin: "12px 12px" }}>
        <path d={FACE} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" />
        <path d={EYES} fill="currentColor" style={shown(!on)} />
        <path d={FACE + EYES} fill="currentColor" fillRule="evenodd" style={shown(on)} />
      </g>
    </svg>
  );
}

function ModeRow(props: {
  value: StreamerModeSetting;
  label: string;
  hint: string;
  selected: boolean;
  disabled?: boolean;
  status?: string | null;
}) {
  const id = `streamer-mode-${props.value}`;
  return (
    <label
      htmlFor={id}
      className={`flex items-center gap-3.5 px-4 py-3.5 transition-colors ${
        props.disabled
          ? "cursor-not-allowed opacity-50"
          : props.selected
            ? "cursor-pointer bg-accent/40"
            : "cursor-pointer hover:bg-accent/25"
      }`}
    >
      <RadioGroupItem
        id={id}
        value={props.value}
        aria-label={props.label}
        disabled={props.disabled}
        className="border-muted-foreground/50 data-[state=checked]:border-primary"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">{props.label}</span>
        <span className="mt-0.5 block text-xs leading-snug text-subtle-foreground/75">{props.hint}</span>
      </span>
      {props.status ? (
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="size-1.5 rounded-full bg-primary" aria-hidden />
          {props.status}
        </span>
      ) : null}
    </label>
  );
}

function Settings() {
  const [on] = useStreamerMode();
  const [mode, setMode] = useStreamerModeSetting();
  const detectedApp = useDetectedRecordingApp();
  const canDetect = useRecordingDetectSupported();
  const [hidden, setHidden] = useStreamerModeHidden();
  const [draft, setDraft] = useState(() => hidden.join("\n"));
  /** The list as this box last saved it. Every key is saved, so nothing typed is lost when the box goes away. */
  const mine = useRef(hidden);
  // Another window can change the list. This box's own saves come back tidied, which would undo a new empty line.
  useEffect(() => {
    if (hidden !== mine.current) setDraft(hidden.join("\n"));
  }, [hidden]);

  return (
    <div className="space-y-6">
      <div className="space-y-2.5">
        <RadioGroup
          value={mode}
          onValueChange={(value) => {
            if (value === "off" || value === "auto" || value === "always") setMode(value);
          }}
          aria-label="Streamer mode"
          className="gap-0 divide-y divide-border/60 overflow-hidden rounded-lg border border-border/60 bg-background/40"
        >
          <ModeRow value="off" label="Off" hint="Nothing is hidden." selected={mode === "off"} />
          <ModeRow
            value="auto"
            label="While recording"
            hint={
              canDetect
                ? "On while OBS, Loom, or another recording app is open."
                : "Desktop app only. Turns on while OBS, Loom, or another recording app is open."
            }
            selected={mode === "auto"}
            disabled={!canDetect && mode !== "auto"}
            status={mode === "auto" && detectedApp ? `${detectedApp} is open` : null}
          />
          <ModeRow
            value="always"
            label="Always"
            hint="On until you turn it off. Use it for screen shares, too."
            selected={mode === "always"}
          />
        </RadioGroup>

        <p className="flex items-center gap-1.5 text-xs text-subtle-foreground/75">
          <Icon name="Lock" className="size-3.5 shrink-0" aria-hidden />
          Cloudroom checks for recording apps on this computer only. Nothing is logged or sent.
        </p>
      </div>

      <div className="space-y-2.5">
        <div>
          <p className="min-w-0 text-sm font-medium text-foreground">Also hide</p>
          <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
            Your own names, words, or numbers, one per line. Capital letters don&apos;t matter. The list stays on this
            computer.
          </p>
        </div>
        {on ? (
          <p className="text-xs text-muted-foreground">
            {hidden.length === 0
              ? "Your list is empty."
              : `${hidden.length} ${hidden.length === 1 ? "entry is" : "entries are"} hidden.`}{" "}
            Turn hiding off to see or change the list.
          </p>
        ) : (
          <Textarea
            value={draft}
            rows={Math.min(10, Math.max(3, draft.split("\n").length))}
            spellCheck={false}
            aria-label="Also hide"
            placeholder={"A customer's name\nA company\nA phone number"}
            className="text-sm"
            onChange={(event) => {
              setDraft(event.target.value);
              setHidden(event.target.value.split("\n"));
              mine.current = streamerModeHidden();
            }}
            onBlur={() => setDraft(hidden.join("\n"))}
          />
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  const toggle = () => setStreamerMode(!isStreamerModeOn());
  app.experimental_icons.register({ name: ICON, component: MaskIcon });
  app.experimental_sidebarFooter.register({ kind: "action", id: "toggle", label: "Streamer mode", icon: ICON, onActivate: toggle });
  app.commands.register({ id: "toggle", title: "Streamer mode: turn on or off", run: toggle });
  app.slots.settingsSection({ id: "streamer-mode", component: Settings });
  app.contentScripts.register({ id: "offer", mount: offerStreamerMode });
});
