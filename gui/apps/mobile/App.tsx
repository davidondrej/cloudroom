// The Cloudroom app (phone roadmap Phase 5): one WebView around the phone app, plus native sign-in, links and a small
// bridge. Native screens only where the web can't do the job: sign-in and a page that didn't load.
import { useCallback, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, Animated, AppState, BackHandler, Easing, Linking, Platform, Pressable, Share, StatusBar, StyleSheet, Text, View, useColorScheme } from "react-native";
import Constants from "expo-constants";
import * as Haptics from "expo-haptics";
import * as Notifications from "expo-notifications";
import * as SplashScreen from "expo-splash-screen";
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from "react-native-webview";
import { bridgeMessage, bridgeScript, decide, openThreadScript, originOf, pathScript, pushScript, pushStateScript, pushThread, pushAccount, rateLimit, serial, signInError, signInReturn, type Haptic } from "./src/rules";
import { dropPushOnScreen, pushPlan, save as savePush, saved } from "./src/push";
import * as Crypto from "expo-crypto";
import { clearVerifier, finishFromLink, firstLoad, giveConsent, hasConsent, signIn } from "./src/signin";

const extra = Constants.expoConfig?.extra as { appUrl?: string; siteUrl?: string } | undefined;
const APP = (extra?.appUrl ?? "https://app.cloudroom.run").replace(/\/$/, "");
const SITE = (extra?.siteUrl ?? "https://www.cloudroom.dev").replace(/\/$/, "");
const VERSION = Constants.expoConfig?.version ?? "0";
// The launch screen stays until the first page has drawn (the bridge's "painted") or a native screen shows, at most
// 10 s: hiding it when the JS starts left a blank screen while the page loaded.
// Then the app's own copy of it (same background, logo in the same place) takes over and opens into the page: the logo
// grows a little as everything fades, about 350 ms (a plain fade with Reduce Motion).
void SplashScreen.preventAutoHideAsync().catch(() => undefined);
// Android's own fade runs 400 ms even with `fade: false` unless its duration is 0: the overlay below does the fading.
SplashScreen.setOptions({ fade: false, duration: 0 });
let revealed = false;
let onReveal: (() => void) | null = null;
const hideSplash = () => {
  if (revealed) return;
  revealed = true;
  onReveal?.();
};
setTimeout(hideSplash, 10_000);
const LOGO = require("./assets/adaptive-foreground.png");

// A new secret each launch, only in the top frame's bridge: messages without it are dropped (src/rules.ts).
const SECRET = [...Crypto.getRandomBytes(16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const BRIDGE = bridgeScript(Platform.OS, VERSION, SECRET, originOf(APP));
// react-native-webview 14.0.1 types default P to `undefined`, so its props become `never`. `{}` fixes the typing only.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
const Web = WebView<{}>;
type Web = WebView<{}>;

type Source = { uri: string; method?: string; body?: string; headers?: Record<string, string> };
type Screen = { kind: "web" } | { kind: "sign-in"; error?: string } | { kind: "failed"; detail: string };

const AI_CONSENT_TEXT =
  "Your messages, files and photos go to the AI provider behind the agent you pick (Anthropic, OpenAI, Google, Venice AI, Abliterator, Silk Compute, Morph, or Cloudroom GPUs) to do the work. By continuing, you agree to send them.";

const haptic = (kind: Haptic) => {
  if (kind === "selection") return Haptics.selectionAsync();
  if (kind === "success" || kind === "warning" || kind === "error") {
    return Haptics.notificationAsync({ success: Haptics.NotificationFeedbackType.Success, warning: Haptics.NotificationFeedbackType.Warning, error: Haptics.NotificationFeedbackType.Error }[kind]);
  }
  return Haptics.impactAsync({ light: Haptics.ImpactFeedbackStyle.Light, medium: Haptics.ImpactFeedbackStyle.Medium, heavy: Haptics.ImpactFeedbackStyle.Heavy }[kind]);
};

export default function App() {
  const dark = useColorScheme() === "dark";
  const web = useRef<Web>(null);
  const canGoBack = useRef(false);
  const busy = useRef(false);
  /** A sign-in's first load is on its way: once the app shows, the verifier is done. */
  const exchanging = useRef(false);
  const hapticAllowed = useRef(rateLimit(10)).current;
  // One share sheet at a time, and a page can't open one after another: plugins run in the page too.
  const shareAllowed = useRef(rateLimit(1)).current;
  const sharing = useRef(false);
  /** Codes already handled: a repeated link never restarts an exchange. */
  const handled = useRef(new Set<string>()).current;
  const [screen, setScreen] = useState<Screen>({ kind: "web" });
  const [source, setSource] = useState<Source>({ uri: `${APP}/` });
  const [key, setKey] = useState(0);
  const [consent, setConsent] = useState<boolean | null>(null);
  const [working, setWorking] = useState(false);
  const [intro, setIntro] = useState(true);
  const introOpacity = useRef(new Animated.Value(1)).current;
  /** The app's own page has loaded since load(): scripts for push can run in it. Not cleared by onLoadStart, which also
   *  fires for hash links, downloads and swipes back, where no new page loads. */
  const ready = useRef(false);
  /** A tapped push's thread, opened once the page has loaded. */
  const pendingThread = useRef<{ thread: string; account: string } | null>(null);
  const pathWaiters = useRef(new Map<number, (path: string) => void>()).current;
  const pathId = useRef(0);
  const logoScale = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    onReveal = () => {
      void SplashScreen.hideAsync().catch(() => undefined);
      void AccessibilityInfo.isReduceMotionEnabled().catch(() => false).then((reduce) => {
        const ease = Easing.out(Easing.cubic);
        Animated.parallel([
          Animated.timing(introOpacity, { toValue: 0, duration: reduce ? 150 : 350, easing: ease, useNativeDriver: true }),
          ...(reduce ? [] : [Animated.timing(logoScale, { toValue: 1.25, duration: 350, easing: ease, useNativeDriver: true })]),
        ]).start(() => setIntro(false));
      });
    };
    if (revealed) onReveal();
    return () => {
      onReveal = null;
    };
  }, [introOpacity, logoScale]);

  const load = useCallback((next: Source) => {
    ready.current = false;
    setSource(next);
    setKey((value) => value + 1);
    setScreen({ kind: "web" });
  }, []);

  // Push (phone roadmap 5b): after each page load and each return to the app, the page registers this phone's token
  // with the website (or removes it, when turned off) and learns the state for its Settings switch.
  const pushQueue = useRef(serial()).current;
  const syncPush = useCallback((ask: boolean, error?: string) => pushQueue(async () => {
    const plan = await pushPlan(ask);
    const page = web.current;
    if (!page || !ready.current) return;
    // A script that talks to the website tells the page's switch itself, once the website answered.
    if (plan.register) page.injectJavaScript(pushScript("subscribe", plan.register.token, SECRET, originOf(APP), plan.register.last));
    else if (plan.remove) page.injectJavaScript(pushScript("unsubscribe", plan.remove, SECRET, originOf(APP)));
    else page.injectJavaScript(pushStateScript(plan.state, SECRET, plan.state === "denied" ? error : undefined));
  }), [pushQueue]);

  /** The path the app's page shows, or null without an answer in time: iOS dropped the page, or a file shows in its place. */
  const pagePath = useCallback((ms: number) => new Promise<string | null>((resolve) => {
    if (!ready.current || !web.current) return resolve(null);
    const id = ++pathId.current;
    const timer = setTimeout(() => { pathWaiters.delete(id); resolve(null); }, ms);
    pathWaiters.set(id, (path) => { clearTimeout(timer); pathWaiters.delete(id); resolve(path); });
    web.current.injectJavaScript(pathScript(id, SECRET));
  }), [pathWaiters]);

  // The push's account goes along: the page opens the thread only if it is still signed in to that account.
  const openThread = useCallback(async (thread: string | null, account: string | null) => {
    if (!thread || !account) return;
    const tap = (pendingThread.current = { thread, account });
    if (!ready.current || !web.current) return;
    web.current.injectJavaScript(openThreadScript(thread, account));
    const path = await pagePath(2000);
    // A page that loaded meanwhile opened it. With no page to answer, a fresh one does.
    if (pendingThread.current !== tap) return;
    if (path !== null) pendingThread.current = null;
    else load({ uri: `${APP}/` });
  }, [load, pagePath]);

  useEffect(() => {
    dropPushOnScreen(() => pagePath(1000));
    const opened = new Set<string>();
    const tapped = (response: Notifications.NotificationResponse | null) => {
      const id = response && `${response.notification.request.identifier}:${response.notification.date}`;
      if (!response || !id || opened.has(id)) return;
      opened.add(id);
      // Handled once: a later launch without a tap must not open it again.
      Notifications.clearLastNotificationResponse();
      // A tap on another account's push opens the app, not that thread.
      void openThread(pushThread(response.notification.request), pushAccount(response.notification.request));
    };
    tapped(Notifications.getLastNotificationResponse());
    const tap = Notifications.addNotificationResponseReceivedListener(tapped);
    const active = AppState.addEventListener("change", (next) => { if (next === "active") void syncPush(false); });
    return () => {
      tap.remove();
      active.remove();
    };
  }, [openThread, pagePath, syncPush]);

  // A code (from the sheet, or a link after Android restarted the app) becomes the WebView's first load.
  const finish = useCallback(async (result: Awaited<ReturnType<typeof signIn>>) => {
    if ("code" in result) {
      if (handled.has(result.code)) return;
      handled.add(result.code);
      exchanging.current = true;
      // A new sign-in is a new relay session: the token is saved again for it, even for the same account.
      await savePush({ account: undefined });
      load(firstLoad(APP, result.code, result.verifier));
    }
    else if ("error" in result) setScreen({ kind: "sign-in", error: signInError(result.error) });
  }, [load, handled]);

  const startSignIn = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setWorking(true);
    try {
      if (!consent) {
        await giveConsent();
        setConsent(true);
      }
      await finish(await signIn(SITE));
    } catch {
      setScreen({ kind: "sign-in", error: signInError("unknown") });
    } finally {
      busy.current = false;
      setWorking(false);
    }
  }, [consent, finish]);

  // Back has nothing to go back to once the WebView is gone (a native screen shows), and the launch screen goes.
  useEffect(() => {
    if (screen.kind !== "web") {
      canGoBack.current = false;
      hideSplash();
    } else if (consent === false) {
      hideSplash();
    }
    // Signed out: iOS takes no more alerts for the old account and clears the shown ones. The next sign-in registers again.
    if (screen.kind === "sign-in") {
      void Notifications.unregisterForNotificationsAsync().catch(() => undefined);
      void Notifications.dismissAllNotificationsAsync().catch(() => undefined);
    }
  }, [consent, screen.kind]);

  useEffect(() => {
    void hasConsent().then(setConsent);
    const fromLink = (url: string | null | undefined) => {
      if (url && !busy.current && !exchanging.current && signInReturn(url)) void finishFromLink(url, true).then(finish);
    };
    void Linking.getInitialURL().then(fromLink);
    const link = Linking.addEventListener("url", ({ url }) => fromLink(url));
    // Android Back goes back in the WebView, and leaves the app only at its first page.
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!canGoBack.current) return false;
      web.current?.goBack();
      return true;
    });
    return () => {
      link.remove();
      back.remove();
    };
  }, [finish]);

  /** The one place every navigation goes through. False keeps it out of the WebView. */
  const route = (url: string, topFrame: boolean): boolean => {
    const decision = decide(url, topFrame, APP, SITE);
    if (decision === "allow") return true;
    if (decision === "sign-in") setScreen({ kind: "sign-in" });
    if (decision === "return") {
      const answer = signInReturn(url);
      setScreen({ kind: "sign-in", error: answer && "error" in answer ? signInError(answer.error) : undefined });
    }
    if (decision === "external") void Linking.openURL(url).catch(() => undefined);
    return false;
  };

  // The second check: a top-frame page the first check missed stops, loading or loaded. Android skips the first check
  // for POSTs, and lets a load through when JS answers late.
  const onNavigation = (state: WebViewNavigation) => {
    canGoBack.current = state.canGoBack;
    if (decide(state.url, true, APP, SITE) === "allow") {
      if (exchanging.current && !state.loading && !state.url.includes("/__app-signin")) {
        exchanging.current = false;
        void clearVerifier();
      }
      return;
    }
    web.current?.stopLoading();
    if (state.canGoBack) web.current?.goBack();
    else if (decide(state.url, true, APP, SITE) !== "sign-in") load({ uri: `${APP}/` });
    route(state.url, true);
  };

  const onMessage = (event: WebViewMessageEvent) => {
    const message = bridgeMessage(event.nativeEvent.data, event.nativeEvent.url, APP, SITE, SECRET);
    if (!message) return;
    if (message.type === "painted") hideSplash();
    if (message.type === "loaded") {
      // Only the app's own documents have the bridge: a sandboxed preview opened in place never gets push scripts.
      ready.current = true;
      void syncPush(true);
      const pending = pendingThread.current;
      pendingThread.current = null;
      if (pending) web.current?.injectJavaScript(openThreadScript(pending.thread, pending.account));
    }
    if (message.type === "haptic" && hapticAllowed()) void haptic(message.kind).catch(() => undefined);
    if (message.type === "share" && !sharing.current && shareAllowed()) {
      sharing.current = true;
      const body = [message.text, Platform.OS === "android" ? message.url : undefined].filter(Boolean).join("\n");
      void Share.share({ title: message.title, message: body, url: message.url })
        .catch(() => undefined)
        .finally(() => {
          sharing.current = false;
        });
    }
    if (message.type === "open") void Linking.openURL(message.url).catch(() => undefined);
    // The Settings switch: on asks iOS (again, if it never did); off makes the website forget this phone.
    if (message.type === "push") {
      void savePush(message.on ? { off: false } : { off: true }).then(() =>
        syncPush(message.on, "Notifications are off for Cloudroom. Allow them in your iPhone's Settings, then try again."));
    }
    // A registration that finished after the user turned push off is removed again.
    if (message.type === "push-saved") void savePush({ token: message.token, account: message.account, at: Date.now() }).then(saved).then((was) => (was?.off ? syncPush(false) : undefined));
    if (message.type === "push-removed") void savePush({ account: undefined });
    if (message.type === "path") pathWaiters.get(message.id)?.(message.path);
  };

  const colors = dark ? { bg: "#000000", fg: "#ffffff", muted: "#a1a1aa", button: "#BFFF00", buttonText: "#000000" } : { bg: "#ffffff", fg: "#0a0a0a", muted: "#52525b", button: "#457500", buttonText: "#ffffff" };

  return (
    <View style={[styles.root, { backgroundColor: colors.bg }]}>
      <StatusBar barStyle={dark ? "light-content" : "dark-content"} />
      {screen.kind === "web" && (
        <Web
          key={key}
          ref={web}
          source={source}
          style={{ flex: 1, backgroundColor: colors.bg }}
          // Every scheme reaches route(): the library would otherwise hand non-http links to the OS first.
          originWhitelist={["*"]}
          limitsNavigationsToAppBoundDomains
          applicationNameForUserAgent={`CloudroomApp/${VERSION}`}
          injectedJavaScriptBeforeContentLoaded={BRIDGE}
          injectedJavaScriptBeforeContentLoadedForMainFrameOnly
          javaScriptEnabled
          domStorageEnabled
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          mediaCapturePermissionGrantType="prompt"
          setSupportMultipleWindows
          allowsBackForwardNavigationGestures
          pullToRefreshEnabled={false}
          bounces={false}
          contentInsetAdjustmentBehavior="never"
          automaticallyAdjustContentInsets={false}
          hideKeyboardAccessoryView
          webviewDebuggingEnabled={__DEV__}
          onShouldStartLoadWithRequest={(request) => route(request.url, (request as { isTopFrame?: boolean }).isTopFrame !== false)}
          onNavigationStateChange={onNavigation}
          // If the bridge never says "painted" (Android can miss the early script), the app's own page having loaded
          // is enough: the launch screen goes 1.5 s later instead of after 10.
          onLoadEnd={(event) => {
            if (originOf(event.nativeEvent.url) !== originOf(APP)) return;
            setTimeout(hideSplash, 1500);
          }}
          // `target=_blank` on the app's own address (an attachment) opens in place; anything else goes through route().
          onOpenWindow={(event) => {
            const url = event.nativeEvent.targetUrl;
            if (route(url, true)) web.current?.injectJavaScript(`window.location.assign(${JSON.stringify(url)}); true;`);
          }}
          onMessage={onMessage}
          onError={(event) => {
            const { code, description, url } = event.nativeEvent;
            // Cancelled loads (iOS -999, and 102 when the app kept a link out) are ours, not failures.
            if (code === -999 || code === 102 || decide(url, true, APP, SITE) !== "allow") return;
            setScreen({ kind: "failed", detail: description || "The page didn't load." });
          }}
          // A fresh GET, not reload(): before a page commits, the source may still be the spent sign-in POST.
          onContentProcessDidTerminate={() => load({ uri: `${APP}/` })}
          // The sign-in exchange answering with an HTTP error (an edge 5xx, a refused load) goes back to sign-in.
          onHttpError={(event) => {
            const { url, statusCode } = event.nativeEvent;
            if (!url.includes("/__app-signin")) return;
            exchanging.current = false;
            setScreen({ kind: "sign-in", error: signInError(statusCode === 403 ? "expired" : "unavailable") });
          }}
          // A fresh GET: the source may still be the sign-in POST, whose code is spent.
          onRenderProcessGone={() => load({ uri: `${APP}/` })}
        />
      )}
      {screen.kind === "web" && consent === false && (
        <View style={[StyleSheet.absoluteFill, styles.center, { backgroundColor: dark ? "#000000" : "#ffffff" }]}>
          <Text style={[styles.title, { color: colors.fg }]}>AI data sharing</Text>
          <Text style={[styles.small, { color: colors.muted }]}>{AI_CONSENT_TEXT}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void giveConsent().catch(() => undefined).then(() => setConsent(true))}
            style={[styles.button, { backgroundColor: colors.button }]}
          >
            <Text style={[styles.buttonText, { color: colors.buttonText }]}>Agree and continue</Text>
          </Pressable>
        </View>
      )}
      {screen.kind === "sign-in" && (
        <View style={styles.center}>
          <Text style={[styles.title, { color: colors.fg }]}>Cloudroom</Text>
          <Text style={[styles.body, { color: colors.muted }]}>Sign in with the account you use on your Mac.</Text>
          {screen.error && <Text style={[styles.body, styles.error]}>{screen.error}</Text>}
          {consent === false && (
            <Text style={[styles.small, { color: colors.muted }]}>{AI_CONSENT_TEXT}</Text>
          )}
          <Pressable accessibilityRole="button" disabled={working || consent === null} onPress={() => void startSignIn()} style={[styles.button, { backgroundColor: colors.button, opacity: working ? 0.5 : 1 }]}>
            {working ? <ActivityIndicator color={colors.buttonText} /> : <Text style={[styles.buttonText, { color: colors.buttonText }]}>{consent === false ? "Agree and sign in" : "Sign in"}</Text>}
          </Pressable>
        </View>
      )}
      {screen.kind === "failed" && (
        <View style={styles.center}>
          <Text style={[styles.title, { color: colors.fg }]}>Cloudroom didn&apos;t load</Text>
          <Text style={[styles.body, { color: colors.muted }]}>{screen.detail}</Text>
          <Pressable accessibilityRole="button" onPress={() => load({ uri: `${APP}/` })} style={[styles.button, { backgroundColor: colors.button }]}>
            <Text style={[styles.buttonText, { color: colors.buttonText }]}>Try again</Text>
          </Pressable>
        </View>
      )}
      {intro && (
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.intro, { backgroundColor: dark ? "#000000" : "#ffffff", opacity: introOpacity }]}>
          <Animated.Image source={LOGO} style={[styles.logo, { transform: [{ scale: logoScale }] }]} />
        </Animated.View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  // Matches the launch screen (expo-splash-screen: the logo 120 wide, centred), so the swap can't be seen.
  intro: { alignItems: "center", justifyContent: "center" },
  logo: { width: 120, height: 120 },
  center: { flex: 1, justifyContent: "center", padding: 32, gap: 16 },
  title: { fontSize: 28, fontWeight: "700" },
  body: { fontSize: 16, lineHeight: 22 },
  small: { fontSize: 13, lineHeight: 18 },
  error: { color: "#dc2626" },
  button: { marginTop: 8, height: 50, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  buttonText: { fontSize: 17, fontWeight: "600" },
});
