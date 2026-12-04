// Send later composer plugin: schedules the current draft via composer.submit({ sendAt }).
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { Input } from "@cloudroom/shared-ui/input";
import { Label } from "@cloudroom/shared-ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@cloudroom/shared-ui/select";
import {
  definePluginApp,
  useComposer,
  type PluginComposerApi,
  type PluginComposerScope,
} from "@cloudroom/plugin-sdk/app";
import {
  DEFAULT_SCHEDULE_PRESET_ID,
  MAX_SCHEDULE_AHEAD_MS,
  defaultCustomSchedule,
  formatDateInputValue,
  formatScheduleTime,
  formatScheduleTimeZone,
  isSchedulePresetId,
  listSchedulePresets,
  parseCustomScheduleTime,
  type CustomScheduleFields,
  type SchedulePresetId,
  type ScheduleTimeParse,
} from "./schedule-time.js";

const CUSTOM_OPTION = "custom";
const CLOCK_TICK_MS = 30_000;
const FALLBACK_ERROR = "Could not schedule this message. Try again.";

type ScheduleOption = SchedulePresetId | typeof CUSTOM_OPTION;
type SessionEdits = {
  session: number;
  option?: ScheduleOption;
  custom?: CustomScheduleFields;
  error?: string | null;
  now?: number;
};

const listeners = new Set<() => void>();
let store = { scopeKey: null as string | null, session: 0, openedAt: 0 };

const getStore = () => store;
const subscribeStore = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
function updateStore(next: typeof store): void {
  store = next;
  for (const listener of listeners) listener();
}

export function composerScopeKey(scope: PluginComposerScope): string {
  switch (scope.kind) {
    case "thread":
      return JSON.stringify([scope.kind, scope.threadId]);
    case "queued-message":
      return JSON.stringify([
        scope.kind,
        scope.threadId,
        scope.queuedMessageId,
      ]);
    case "side-chat":
      return JSON.stringify([
        scope.kind,
        scope.projectId,
        scope.parentThreadId,
        scope.tabId,
      ]);
    case "new-thread":
      return JSON.stringify([scope.kind, scope.projectId]);
  }
}

export function openSendLater(view: PluginComposerApi): boolean {
  if (view.isEmpty || view.isSubmitting) return false;
  const scopeKey = composerScopeKey(view.scope);
  if (store.scopeKey === scopeKey) return true;
  updateStore({ scopeKey, session: store.session + 1, openedAt: Date.now() });
  return true;
}

function closeSendLater(scopeKey: string, session?: number): void {
  if (store.scopeKey !== scopeKey) return;
  if (session !== undefined && store.session !== session) return;
  updateStore({ ...store, scopeKey: null });
}

export function resetSendLaterState(): void {
  if (store.scopeKey !== null) updateStore({ ...store, scopeKey: null });
}

function resolveOption(
  option: ScheduleOption,
  custom: CustomScheduleFields,
  now: number,
): ScheduleTimeParse {
  if (option === CUSTOM_OPTION) return parseCustomScheduleTime(custom, now);
  const preset = listSchedulePresets(now).find((item) => item.id === option);
  return preset
    ? { ok: true, at: preset.at }
    : { ok: false, message: "That option has passed. Choose another time." };
}

function submitErrorMessage(error: unknown): string {
  const text =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return text.trim() || FALLBACK_ERROR;
}

function SendLaterPicker() {
  const composer = useComposer();
  const fieldId = useId();
  const scopeKey = composerScopeKey(composer.scope);
  const {
    scopeKey: openScopeKey,
    session,
    openedAt,
  } = useSyncExternalStore(subscribeStore, getStore, getStore);
  const isOpen = openScopeKey === scopeKey;

  const [mountedOpenAt] = useState(() =>
    store.scopeKey === scopeKey ? Date.now() : 0,
  );
  const [edits, setEdits] = useState<SessionEdits | null>(null);
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!isOpen) return;
    const timer = setInterval(
      () =>
        setEdits((prev) => ({
          ...(prev?.session === session ? prev : { session }),
          now: Date.now(),
        })),
      CLOCK_TICK_MS,
    );
    return () => clearInterval(timer);
  }, [isOpen, session]);

  useEffect(() => {
    if (isOpen && composer.isEmpty) closeSendLater(scopeKey, session);
  }, [composer.isEmpty, isOpen, scopeKey, session]);

  const active = edits?.session === session ? edits : null;
  const baseNow = Math.max(openedAt, mountedOpenAt);
  const now = active?.now ?? baseNow;
  const option = active?.option ?? DEFAULT_SCHEDULE_PRESET_ID;
  const custom = active?.custom ?? defaultCustomSchedule(baseNow);
  const submitError = active?.error ?? null;

  const presets = listSchedulePresets(now);
  const preview = resolveOption(option, custom, now);
  const visibleError = preview.ok ? submitError : preview.message;
  const selectValue =
    option === CUSTOM_OPTION || presets.some((p) => p.id === option)
      ? option
      : "";

  const patch = (target: number, next: Omit<SessionEdits, "session">) =>
    setEdits((prev) => ({
      ...(prev?.session === target ? prev : { session: target }),
      ...next,
    }));

  const setCustomField = (field: keyof CustomScheduleFields, value: string) =>
    setEdits((prev) => {
      const base = prev?.session === session ? prev : { session };
      return {
        ...base,
        custom: {
          ...(base.custom ?? defaultCustomSchedule(baseNow)),
          [field]: value,
        },
        error: null,
      };
    });

  async function handleSubmit(): Promise<void> {
    if (submittingRef.current || composer.isSubmitting) return;

    const submitSession = session;
    const submitNow = Date.now();
    const resolved = resolveOption(option, custom, submitNow);
    if (!resolved.ok) {
      patch(submitSession, { now: submitNow, error: null });
      return;
    }

    submittingRef.current = true;
    setBusy(true);
    patch(submitSession, { error: null });

    try {
      await composer.submit({ sendAt: resolved.at });
      closeSendLater(scopeKey, submitSession);
      toast.success(`Sending ${formatScheduleTime(resolved.at, Date.now())}`);
    } catch (error: unknown) {
      if (store.scopeKey === scopeKey && store.session === submitSession) {
        patch(submitSession, {
          now: Date.now(),
          error: submitErrorMessage(error),
        });
      }
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !submittingRef.current) closeSendLater(scopeKey, session);
      }}
      open={isOpen}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Send later</DialogTitle>
          <DialogDescription>
            {composer.scope.kind === "new-thread"
              ? "Choose when this thread should start. It will use the model and environment selected in the composer."
              : "Choose when this message should send."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4 text-sm"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${fieldId}-when`}>When</Label>
            <Select
              disabled={busy}
              onValueChange={(value) => {
                if (value === CUSTOM_OPTION || isSchedulePresetId(value)) {
                  patch(session, { option: value, error: null });
                }
              }}
              value={selectValue}
            >
              <SelectTrigger aria-label="When to send" id={`${fieldId}-when`}>
                <SelectValue placeholder="Choose a time" />
              </SelectTrigger>
              <SelectContent>
                {presets.map((preset) => (
                  <SelectItem key={preset.id} value={preset.id}>
                    {preset.label}
                  </SelectItem>
                ))}
                <SelectItem value={CUSTOM_OPTION}>
                  Custom date and time
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          {option === CUSTOM_OPTION && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${fieldId}-date`}>Date</Label>
                <Input
                  disabled={busy}
                  id={`${fieldId}-date`}
                  max={formatDateInputValue(now + MAX_SCHEDULE_AHEAD_MS)}
                  min={formatDateInputValue(now)}
                  onChange={(e) => setCustomField("date", e.target.value)}
                  type="date"
                  value={custom.date}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${fieldId}-time`}>Time</Label>
                <Input
                  disabled={busy}
                  id={`${fieldId}-time`}
                  onChange={(e) => setCustomField("time", e.target.value)}
                  type="time"
                  value={custom.time}
                />
              </div>
            </div>
          )}

          {preview.ok && (
            <div
              aria-live="polite"
              className="rounded-md bg-muted/50 px-3 py-2"
            >
              <p className="font-medium">
                Sends {formatScheduleTime(preview.at, now)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {formatScheduleTimeZone(preview.at)}
              </p>
            </div>
          )}

          {visibleError !== null && (
            <p className="text-destructive" role="alert">
              {visibleError}
            </p>
          )}

          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button
              disabled={busy}
              onClick={() => closeSendLater(scopeKey, session)}
              type="button"
              variant="outline"
            >
              Cancel
            </Button>
            <Button
              disabled={busy || composer.isSubmitting || !preview.ok}
              type="submit"
            >
              {busy ? "Scheduling…" : "Schedule send"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "send-later",
    scopes: ["thread", "new-thread"],
    plusMenu: [
      {
        id: "send-later",
        label: "Send later…",
        icon: "Calendar",
        description: "Schedule the current draft to send at a time you pick.",
        disabled: (composer) => composer.isEmpty || composer.isSubmitting,
        run: ({ composer }) => {
          if (composer.isSubmitting) return;
          if (!openSendLater(composer)) {
            toast.error("Nothing to schedule", {
              description: "Type a message first, then choose Send later.",
            });
          }
        },
      },
    ],
    banners: [{ id: "send-later", chrome: "bare", component: SendLaterPicker }],
  });
});
