// Push with the app closed (phone roadmap 5b): the phone's own APNs token, sent by the website straight to Apple.
// The page registers the token (rules.ts pushScript); this file keeps what the app remembers and asks iOS.
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { pushThread, readSaved, sameAccount, serial, showsThread, tokenToRemove } from "./rules";

const KEY = "cloudroom.push";
const DAY = 864e5;
const extra = Constants.expoConfig?.extra as { push?: boolean; siteUrl?: string } | undefined;
/** Whether the website can send to the app (its APNs keys are in), within 5 s: until then iOS's question would promise
 *  alerts that never come. */
const websiteSends = () => Promise.race([
  fetch(`${extra?.siteUrl ?? "https://www.cloudroom.dev"}/api/connect/cloud/push`).then((response) => response.json()).then((setup: { apns?: boolean }) => setup.apns === true),
  new Promise<boolean>((resolve) => setTimeout(resolve, 5000, false)),
]).catch(() => false);
/** `token` and `account`: what the website last saved, and when. `off`: the user turned it off in Settings. */
type Saved = { token?: string; account?: string; at?: number; off?: boolean };
export type PushState = "on" | "off" | "denied" | "unsupported";

export const saved = () => readSaved<Saved>(() => SecureStore.getItemAsync(KEY));
// One update at a time: a late registration's save can't overwrite the user's Off.
const one = serial();
export function save(patch: Saved) {
  return one(async () => {
    // Unreadable: writing now would drop what's saved, the user's Off included.
    const was = await saved();
    if (was) await SecureStore.setItemAsync(KEY, JSON.stringify({ ...was, ...patch })).catch(() => undefined);
  });
}

/**
 * What push should do now. `ask`: may show iOS's question, which iOS shows once per install. Gives the state
 * for the page, and the token to register (with the account it was saved for today) or to remove from the website.
 */
export async function pushPlan(ask: boolean): Promise<{ state: PushState; register?: { token: string; last: string | null }; remove?: string }> {
  // Only iOS release builds carry the push entitlement (app.config.ts): others never ask and show no switch.
  if (Platform.OS !== "ios" || extra?.push !== true) return { state: "unsupported" };
  const was = await saved();
  // Settings that can't be read: Off, nothing registered, until they can.
  if (!was) return { state: "off" };
  try {
    let permission = await Notifications.getPermissionsAsync();
    if (ask && !was.off && permission.status === "undetermined" && (await websiteSends())) permission = await Notifications.requestPermissionsAsync();
    const granted = permission.granted || permission.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;
    if (granted && !was.off) {
      // The free-team dev build has no push entitlement: this throws, and the switch stays hidden.
      const token = String((await Notifications.getDevicePushTokenAsync()).data).toLowerCase();
      const fresh = token === was.token && Date.now() - (was.at ?? 0) < DAY;
      return { state: "on", register: { token, last: fresh ? (was.account ?? null) : null } };
    }
    // Turned off, here or in iOS Settings: the website forgets this phone each time the app opens (tokenToRemove).
    const remove = tokenToRemove(was);
    return { state: permission.status === "denied" && !was.off ? "denied" : "off", remove };
  } catch {
    return { state: "unsupported" };
  }
}

/** Shows a push that arrives while the app is open, except for the thread on screen. `path` asks the page. */
export function dropPushOnScreen(path: () => Promise<string | null>) {
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const thread = pushThread(notification.request);
      // Another account's push (one Apple held across a sign-out) doesn't show.
      const show = sameAccount(notification.request, (await saved())?.account) && !(thread && showsThread(await path().catch(() => null), thread));
      return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
    },
  });
}
