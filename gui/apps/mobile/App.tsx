// The Cloudroom app (phone roadmap Phase 5): one WebView around the phone app, plus native sign-in, links and a small
// bridge. Native screens only where the web can't do the job: sign-in and a page that didn't load.
import { useCallback, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, Animated, BackHandler, Easing, Linking, Platform, Pressable, Share, StatusBar, StyleSheet, Text, View, useColorScheme } from "react-native";
import Constants from "expo-constants";
import * as Haptics from "expo-haptics";
import * as SplashScreen from "expo-splash-screen";
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from "react-native-webview";
import { bridgeMessage, bridgeScript, decide, originOf, rateLimit, signInError, signInReturn, type Haptic } from "./src/rules";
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
    setSource(next);
    setKey((value) => value + 1);
    setScreen({ kind: "web" });
  }, []);

  // A code (from the sheet, or a link after Android restarted the app) becomes the WebView's first load.
  const finish = useCallback(async (result: Awaited<ReturnType<typeof signIn>>) => {
    if ("code" in result) {
      if (handled.has(result.code)) return;
      handled.add(result.code);
      exchanging.current = true;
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
    }
  }, [screen.kind]);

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
            if (originOf(event.nativeEvent.url) === originOf(APP)) setTimeout(hideSplash, 1500);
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
      {screen.kind === "sign-in" && (
        <View style={styles.center}>
          <Text style={[styles.title, { color: colors.fg }]}>Cloudroom</Text>
          <Text style={[styles.body, { color: colors.muted }]}>Sign in with the account you use on your Mac.</Text>
          {screen.error && <Text style={[styles.body, styles.error]}>{screen.error}</Text>}
          {consent === false && (
            <Text style={[styles.small, { color: colors.muted }]}>
              Your messages, files and photos go to the AI agent you pick (Anthropic&apos;s Claude or OpenAI&apos;s Codex) to do the work. By continuing, you agree to send them.
            </Text>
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
