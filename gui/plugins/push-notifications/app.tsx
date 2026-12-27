import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  useComposer,
  useRoomNavigate,
  useRealtime,
  useRpc,
  useSettings,
} from "@cloudroom/plugin-sdk/app";
import {
  CLIENT_NOTIFICATION_CHANNEL,
  type pushNotificationsRpcContract,
} from "./contract.js";
import {
  clientChannel,
  createClientDelivery,
  notificationPermission,
  onPushOpen,
  phonePushState,
  reportPhoneFront,
  turnOffPhonePush,
  turnOnPhonePush,
  type PhonePush,
} from "./client.js";

const BUTTON_CLASS =
  "rounded-md border border-border px-3 py-2 disabled:opacity-50";

const PERMISSION_STATUS = {
  unsupported:
    "System notifications are unavailable here. Use a supported browser over HTTPS or localhost.",
  denied:
    "Notifications are blocked. Allow them in your browser or system notification settings, then return here.",
  granted:
    "Notifications allowed. Your system notification settings also apply.",
  default: "Allow notifications on this device to receive thread updates.",
} as const;

function useChannelEnabled(): boolean {
  const { values } = useSettings();
  return values?.[`${clientChannel()}Enabled`] === true;
}

const QUIET_CHECK_MS = 30 * 60_000;
type Step = { threadId: string; say: string };

/** Types the next step into the thread the notification opened. Enter sends it, and a draft already there stays. */
function TypeStep({ threadId, say, done }: Step & { done: () => void }) {
  const composer = useComposer();
  const { scope } = composer;
  const here = scope.kind === "thread" && scope.threadId === threadId;
  useEffect(() => {
    if (!here) return;
    if (composer.isEmpty) composer.replace({ text: say, mentions: [] });
    composer.focus();
    done();
  }, [composer, done, here, say]);
  return null;
}

function NotificationDelivery() {
  const navigate = useRoomNavigate();
  const rpc = useRpc<typeof pushNotificationsRpcContract>();
  const enabled = useChannelEnabled();
  const [step, setStep] = useState<Step | null>(null);
  const clearStep = useCallback(() => setStep(null), []);
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  });
  const delivery = useRef<ReturnType<typeof createClientDelivery> | null>(null);
  // One delivery per mount: navigate changes on every route change, and disposing
  // then would kill the clicks of notifications already on screen (#2386).
  useEffect(() => {
    const next = createClientDelivery(
      (id) => navigateRef.current.toThread(id),
      (threadId, say) => {
        if (say) setStep({ threadId, say });
        void rpc.call("notifications.quiet", { opened: true }).catch(() => undefined);
      },
    );
    delivery.current = next;
    return () => {
      delivery.current = null;
      next.dispose();
    };
  }, [rpc]);
  useRealtime(CLIENT_NOTIFICATION_CHANNEL, (payload) => {
    void delivery.current?.deliver(payload, enabled).catch(() => undefined);
  });
  // A quiet customer's one notification. The window asks, and only when it can show it: the week's one is never lost.
  useEffect(() => {
    if (!enabled || clientChannel() !== "desktop") return;
    const ask = async () => {
      if (notificationPermission() !== "granted" || document.hasFocus()) return;
      const { nudge } = await rpc.call("notifications.quiet", {});
      if (!nudge) return;
      const { say, ...message } = nudge;
      await delivery.current?.deliver(
        { ...message, id: crypto.randomUUID(), channels: ["desktop"], quiet: { say } },
        true,
      );
    };
    const timer = setInterval(() => void ask().catch(() => undefined), QUIET_CHECK_MS);
    return () => clearInterval(timer);
  }, [enabled, rpc]);
  useEffect(() => reportPhoneFront(), []);
  useEffect(() => onPushOpen((id) => navigate.toThread(id)), [navigate]);
  return step && <TypeStep {...step} done={clearStep} />;
}

const PHONE_STATUS: Record<PhonePush, string | null> = {
  unsupported: null,
  "home-screen":
    "To get notifications with the app closed, add Cloudroom to your Home Screen and open it from there.",
  off: "Get a notification when a thread finishes, even with the app closed and your computer off.",
  on: "On. Cloud threads notify this phone even with your computer off. Local threads notify it while your computer is on.",
};

function PhoneNotifications() {
  const rpc = useRpc<typeof pushNotificationsRpcContract>();
  const [state, setState] = useState<PhonePush>("unsupported");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    void phonePushState()
      .then(setState)
      .catch(() => undefined);
  }, []);
  const status = PHONE_STATUS[state];
  if (status === null) return null;
  const toggle = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await (state === "on" ? turnOffPhonePush() : turnOnPhonePush());
      setState(await phonePushState());
      // The Mac, if on, starts sending Local threads now, not at its next check.
      void rpc.call("notifications.phonesChanged", {}).catch(() => undefined);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3 text-sm">
      <h3 className="font-medium">
        Phone notifications when the app is closed
      </h3>
      <p className="text-muted-foreground" role="status">
        {status}
      </p>
      {state === "on" && "cloudroomNative" in window ? (
        <p className="text-muted-foreground">
          If Cloudroom on your Home Screen also notifies this phone, turn it
          off there, or each notification comes twice.
        </p>
      ) : null}
      {state !== "home-screen" ? (
        <button
          type="button"
          className={BUTTON_CLASS}
          disabled={busy}
          onClick={() => void toggle()}
        >
          {state === "on" ? "Turn off" : "Turn on"}
        </button>
      ) : null}
      {message ? (
        <p role="status" className="text-muted-foreground">
          {message}
        </p>
      ) : null}
    </div>
  );
}

function NotificationSettings() {
  const rpc = useRpc<typeof pushNotificationsRpcContract>();
  const enabled = useChannelEnabled();
  const channel = clientChannel();
  const [permission, setPermission] = useState(notificationPermission);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    const refresh = () => setPermission(notificationPermission());
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  async function run(action: () => Promise<string | null>) {
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await action());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  const allow = () =>
    run(async () => {
      setPermission(await Notification.requestPermission());
      return null;
    });
  const sendTest = () =>
    run(async () => {
      await rpc.call("notifications.test", { channel });
      return `Test sent to connected ${channel} clients with notification permission.`;
    });

  return (
    <div className="space-y-3 text-sm">
      <h3 className="font-medium">
        {channel === "desktop" ? "This desktop app" : "This browser"}
      </h3>
      <p className="text-muted-foreground" role="status">
        {PERMISSION_STATUS[permission]}
      </p>
      {permission === "default" ? (
        <button
          type="button"
          className={BUTTON_CLASS}
          disabled={busy || !enabled}
          onClick={() => void allow()}
        >
          Allow notifications
        </button>
      ) : null}
      {permission === "granted" ? (
        <button
          type="button"
          className={BUTTON_CLASS}
          disabled={busy || !enabled}
          onClick={() => void sendTest()}
        >
          Send test notification
        </button>
      ) : null}
      {!enabled ? (
        <p className="text-muted-foreground">
          Enable {channel} notifications above to receive updates.
        </p>
      ) : null}
      {message ? (
        <p role="status" className="text-muted-foreground">
          {message}
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Channel settings apply to this Cloudroom server. Each browser needs
        permission. Click a notification to open its thread.
      </p>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({
    id: "delivery",
    component: NotificationDelivery,
  });
  app.slots.settingsSection({ id: "device", component: NotificationSettings });
  app.slots.settingsSection({ id: "phone", component: PhoneNotifications });
});
