import { useEffect, useRef, useState } from "react";
import { definePluginApp } from "@cloudroom/plugin-sdk/app";
import { isStreamerModeOn, setStreamerMode, streamerModeHidden, useStreamerMode, useStreamerModeHidden } from "@cloudroom/shared-ui/lib/streamer-mode";
import { Switch } from "@cloudroom/shared-ui/switch";
import { Textarea } from "@cloudroom/shared-ui/textarea";

// Streamer mode's settings, shown in Settings → General → Privacy & diagnostics: the switch, and the user's own list
// of things to hide. Both are kept in the app's own storage, so the list never leaves this computer
// (docs/scopes/streamer-mode.md).
const LABEL = "min-w-0 text-sm font-normal text-foreground";
const HINT = "mt-0.5 text-xs leading-snug text-subtle-foreground/75";

function Settings() {
  const [on, setOn] = useStreamerMode();
  const [hidden, setHidden] = useStreamerModeHidden();
  const [draft, setDraft] = useState(() => hidden.join("\n"));
  /** The list as this box last saved it. Every key is saved, so nothing typed is lost when the box goes away. */
  const mine = useRef(hidden);
  // Another window can change the list. This box's own saves come back tidied, which would undo a new empty line.
  useEffect(() => {
    if (hidden !== mine.current) setDraft(hidden.join("\n"));
  }, [hidden]);
  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-5">
        <div className="min-w-0 flex-1">
          <p className={LABEL}>Streamer mode</p>
          <p className={HINT}>
            Hide private things on screen while you record or share your screen: API keys, emails, IP addresses, and
            the names of models that aren't public yet. Click a hidden value to copy it.
          </p>
        </div>
        <Switch checked={on} onCheckedChange={setOn} aria-label="Streamer mode" />
      </div>
      <div className="flex flex-col gap-2.5">
        <div>
          <p className={LABEL}>Also hide</p>
          <p className={HINT}>
            Your own names, words, or numbers, one per line. Capital letters don't matter. The list stays on this
            computer.
          </p>
        </div>
        {on ? (
          <p className="text-xs text-muted-foreground">
            {hidden.length === 0 ? "Your list is empty." : `${hidden.length} ${hidden.length === 1 ? "entry is" : "entries are"} hidden.`}{" "}
            Turn Streamer mode off to see or change the list.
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
  app.slots.settingsSection({ id: "streamer-mode", component: Settings });
  app.commands.register({ id: "toggle", title: "Streamer mode: turn on or off", run: () => setStreamerMode(!isStreamerModeOn()) });
});
