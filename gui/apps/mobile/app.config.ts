// The Cloudroom iOS and Android app (phone roadmap Phase 5): a WebView around the phone app, plus what only native
// code can do. The app reads its addresses from here (expo-constants), so the JS and Info.plist always agree.
import type { ExpoConfig } from "expo/config";

// The phone app the WebView shows, and the website whose /m signs the app in. Staging builds set both.
const appUrl = process.env.CLOUDROOM_APP_URL || "https://app.cloudroom.run";
const siteUrl = process.env.CLOUDROOM_SITE_URL || "https://www.cloudroom.dev";
const appHost = new URL(appUrl).hostname;
// App-Bound Domains: the only way WKWebView runs service workers. An entry binds its whole registrable domain, so the
// app checks the exact host itself (src/rules.ts). The sign-in page opens in the system browser, so it needs none.
const appBound = appHost.endsWith(".cloudroom.run") ? "cloudroom.run" : appHost;
const version = "1.0.0";
// Release builds (dev.cloudroom.app) are signed by the paid team only, so they can carry what a free team can't sign.
// Dev builds (CLOUDROOM_BUNDLE_ID=dev.cloudroom.app.dev) stay free-team friendly. Never sign with another team.
const bundleId = process.env.CLOUDROOM_BUNDLE_ID || "dev.cloudroom.app";
const release = bundleId === "dev.cloudroom.app";

const config: ExpoConfig = {
  name: "Cloudroom",
  slug: "cloudroom",
  version,
  orientation: "portrait",
  icon: "./assets/icon.png",
  scheme: "cloudroom",
  userInterfaceStyle: "automatic",
  backgroundColor: "#ffffff",
  ios: {
    bundleIdentifier: bundleId,
    supportsTablet: true,
    // Portrait only: older App Store Connect checks refuse an iPad app that splits the screen without every orientation.
    // iPadOS 27 resizes the window anyway; the page's layout follows the width.
    requireFullScreen: true,
    // Universal Links for /threads/* (5c, left out until the paid team). The relay's apple-app-site-association and the
    // app's handler for an opened link come with them; until then this entitlement changes nothing.
    ...(release ? { associatedDomains: [`applinks:${appHost}`] } : {}),
    // Apple's required reasons for the system APIs React Native and Expo use (an upload without them is refused).
    privacyManifests: {
      NSPrivacyAccessedAPITypes: [
        { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults", NSPrivacyAccessedAPITypeReasons: ["CA92.1"] },
        { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp", NSPrivacyAccessedAPITypeReasons: ["C617.1"] },
        { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategorySystemBootTime", NSPrivacyAccessedAPITypeReasons: ["35F9.1"] },
      ],
    },
    infoPlist: {
      WKAppBoundDomains: [appBound],
      NSMicrophoneUsageDescription: "Cloudroom uses the microphone when you dictate a message.",
      NSCameraUsageDescription: "Cloudroom uses the camera when you take a photo to send to an agent.",
      NSPhotoLibraryUsageDescription: "Cloudroom opens your photos when you pick one to send to an agent.",
      ITSAppUsesNonExemptEncryption: false,
    },
  },
  android: {
    package: bundleId,
    permissions: ["RECORD_AUDIO", "MODIFY_AUDIO_SETTINGS", "CAMERA"],
    softwareKeyboardLayoutMode: "resize",
    adaptiveIcon: { backgroundColor: "#457500", foregroundImage: "./assets/adaptive-foreground.png" },
    predictiveBackGestureEnabled: false,
  },
  plugins: [
    "expo-web-browser",
    "expo-secure-store",
    // The launch screen matches the phone's light or dark mode, so a dark phone never flashes white.
    ["expo-splash-screen", { image: "./assets/adaptive-foreground.png", imageWidth: 120, backgroundColor: "#ffffff", dark: { backgroundColor: "#000000" } }],
  ],
  extra: {
    appUrl,
    siteUrl,
    ...(process.env.EAS_PROJECT_ID ? { eas: { projectId: process.env.EAS_PROJECT_ID } } : {}),
  },
};

export default config;
