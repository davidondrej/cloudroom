# Cloudroom app (iOS and Android)

A thin Expo app around the phone app (`gui/apps/app` at `app.cloudroom.run`): one WebView plus native sign-in, links and a small bridge. Plan: [phone roadmap, Phase 5](../../../docs/scopes/phone-roadmap.md#phase-5-the-native-app-expo-ios-and-android).

- **Own install:** its own `pnpm-workspace.yaml` and lockfile; `gui/pnpm-workspace.yaml` excludes this folder.
- **Addresses:** `CLOUDROOM_APP_URL` (default `https://app.cloudroom.run`) and `CLOUDROOM_SITE_URL` (default `https://www.cloudroom.dev`) at build time, in `app.config.ts`. The app reads them back through `expo-constants`, so the JS and Info.plist agree.
- **Files:** `App.tsx` (the WebView and the two native screens), `src/rules.ts` (links, bridge checks and push scripts, tested with `pnpm test`), `src/signin.ts` (PKCE sign-in), `src/push.ts` (push: permission, token, the foreground drop).
- **Push:** after each page load, the page posts the APNs token to `/__cloud/push` (when the token or account changed, or daily). The website sends straight to Apple ([web/lib/push.ts](../../../web/lib/push.ts)).
- **Android's top-frame check runs in native code:** `patches/react-native-webview@14.0.1.patch` (applied by pnpm) decides in `shouldOverrideUrlLoading` and `shouldInterceptRequest`, since the JS check answers late there and never sees POSTs. It reads the app's origin from a manifest entry that `app.config.ts` adds. `pnpm test:android` (JDK 17) runs it on `src/top-frame-cases.txt`, which `pnpm test` also checks against `src/rules.ts`.

## Sign-in

1. The app opens `<site>/m?app=<challenge>&os=ios|android` in the system browser sheet. The verifier is saved in the keychain first.
2. `/m` shows **Continue as** for the browser's login, or GitHub, Google and email sign-in. It posts to the relay's `/__signin` with the challenge.
3. The relay answers `cloudroom://signin?code=…`, or `?error=…` for any failure. The sheet closes.
4. The WebView's first load posts the code and verifier to `/__app-signin` (only with `Sec-Fetch-Site: none`), which sets the session cookie.

## Build on an iPhone with Xcode (no Expo account)

```sh
pnpm install
cat > env.local.sh <<'ENV'
export CLOUDROOM_APP_URL=https://app.cloudroom.run
export CLOUDROOM_SITE_URL=https://www.cloudroom.dev
export CLOUDROOM_BUNDLE_ID=dev.cloudroom.app.dev
ENV
scripts/device-build.sh env.local.sh <TEAM ID> <device id from xcrun devicectl list devices>
```

- A free (Personal) team works for testing. It has no push or Universal Links, and its builds stop opening after 7 days: run the script again.
- First launch: Settings → General → VPN & Device Management → your Apple ID → Trust.
- Staging: set both addresses to the staging phone host, for example `https://<mac>.ts.net:10000`.

## Build for Android (no Expo account)

`scripts/android-build.sh <env file> apk` for a sideload or emulator build, `aab` for Play ([PLAY.md](PLAY.md)). Needs JDK 17 and the Android SDK (`ANDROID_HOME`).

- **ARM64 Linux (cloud sandboxes):** Google's aapt2 and Hermes compiler are x86-64 only there. Run them through `qemu-x86_64`, use NDK r31 (the first with an ARM64 Linux build) and the system's cmake, all from a `CLOUDROOM_ANDROID_PREPARE` script. Keep Gradle under the sandbox's 8 GB: a 3 GB heap, 2 workers, and `ninja -j2`.

## Checks

`pnpm typecheck`, `pnpm test`, `pnpm test:android`, and `npx expo prebuild --no-install` (both platforms; delete `ios/` and `android/` after).

- **Dependencies follow the 48-hour rule** (`minimumReleaseAge` in `pnpm-workspace.yaml`, enforced by pnpm 10.16 or newer). Expo ranges are `~58.x.0`, so a patch younger than 48 hours waits; `expo-doctor` may call one a patch behind until then.
