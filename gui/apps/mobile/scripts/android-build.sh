#!/bin/bash
# Builds the Android app with Gradle (no Expo account). scripts/android-build.sh <env file> [apk|aab] [build number].
# apk: a release APK signed with the debug key, to sideload or run in an emulator. aab: the bundle for Google Play,
# signed with the upload key named in the env file (CLOUDROOM_UPLOAD_KEYSTORE and CLOUDROOM_UPLOAD_ALIAS; the keystore
# and its password stay off the repo). Runbook: PLAY.md. Optional CLOUDROOM_ANDROID_PREPARE: a script run in android/
# after prebuild, for machines that need local Gradle tweaks.
set -euo pipefail
cd "$(dirname "$0")/.."
. "$1"
KIND=${2:-apk}
# Each Play upload needs a higher versionCode than the last one (Play refuses a repeat). Default: Unix seconds, like iOS.
export CLOUDROOM_BUILD_NUMBER=${3:-$(date -u +%s)}
[[ "$CLOUDROOM_BUILD_NUMBER" =~ ^[1-9][0-9]{0,9}$ ]] && [ "$CLOUDROOM_BUILD_NUMBER" -le 2100000000 ] || { echo "the versionCode must be 1 to 2100000000"; exit 1; }
APP_URL=${CLOUDROOM_APP_URL:-https://app.cloudroom.run} SITE_URL=${CLOUDROOM_SITE_URL:-https://www.cloudroom.dev}
if [ "$KIND" = aab ]; then
  [ "${CLOUDROOM_BUNDLE_ID:-dev.cloudroom.app}" = dev.cloudroom.app ] || { echo "Play builds use dev.cloudroom.app"; exit 1; }
  [ -n "${CLOUDROOM_UPLOAD_KEYSTORE:-}" ] && [ -n "${CLOUDROOM_UPLOAD_ALIAS:-}" ] || { echo "set CLOUDROOM_UPLOAD_KEYSTORE and CLOUDROOM_UPLOAD_ALIAS"; exit 1; }
fi
npx expo prebuild --platform android --clean --no-install
[ -z "${CLOUDROOM_ANDROID_PREPARE:-}" ] || (cd android && "$CLOUDROOM_ANDROID_PREPARE")
TASK=$([ "$KIND" = aab ] && echo bundleRelease || echo assembleRelease)
(cd android && NODE_ENV=production ./gradlew "$TASK" --console=plain > ../gradle-android.log 2>&1) || { grep -A8 "What went wrong" gradle-android.log | head -20; exit 1; }
OUT=$([ "$KIND" = aab ] && echo android/app/build/outputs/bundle/release/app-release.aab || echo android/app/build/outputs/apk/release/app-release.apk)
# The embedded config and the manifest's origin (the native top-frame check) must name exactly these addresses.
PACKAGE=$(unzip -p "$OUT" "$([ "$KIND" = aab ] && echo base/assets/app.config || echo assets/app.config)" | APP_URL=$APP_URL SITE_URL=$SITE_URL node -e '
  const c = JSON.parse(require("fs").readFileSync(0, "utf8"));
  if (c.extra?.appUrl !== process.env.APP_URL || c.extra?.siteUrl !== process.env.SITE_URL) process.exit(1);
  console.log(c.android.package);') || { echo "the embedded config names another app or sign-in site"; exit 1; }
ORIGIN=$(node -p 'new URL(process.argv[1]).origin' "$APP_URL")
grep -qF "android:name=\"dev.cloudroom.APP_ORIGIN\" android:value=\"$ORIGIN\"" android/app/src/main/AndroidManifest.xml \
  || { echo "the manifest's app origin isn't $ORIGIN"; exit 1; }
mkdir -p build-android
NAME=build-android/cloudroom-$PACKAGE-$CLOUDROOM_BUILD_NUMBER.$KIND
if [ "$KIND" = aab ]; then
  # Gradle signed it with the debug key: drop that signature and sign a copy with the upload key. It gets its final
  # name only once it verifies and its signer is the upload key's certificate.
  read -rsp "Upload keystore password: " UPLOAD_PASS && echo && export UPLOAD_PASS
  cp "$OUT" "$NAME.tmp"
  zip -qd "$NAME.tmp" $(unzip -Z1 "$NAME.tmp" | grep -E '^META-INF/([^/]+\.(SF|RSA|EC|DSA)|MANIFEST\.MF)$')
  jarsigner -sigalg SHA256withRSA -digestalg SHA-256 -keystore "$CLOUDROOM_UPLOAD_KEYSTORE" -storepass:env UPLOAD_PASS "$NAME.tmp" "$CLOUDROOM_UPLOAD_ALIAS" > /dev/null
  WANT=$(keytool -list -keystore "$CLOUDROOM_UPLOAD_KEYSTORE" -storepass:env UPLOAD_PASS -alias "$CLOUDROOM_UPLOAD_ALIAS" | grep -o '(SHA-256): [0-9A-F:]*' | cut -d' ' -f2)
  GOT=$(keytool -printcert -jarfile "$NAME.tmp" | grep -o 'SHA256: [0-9A-F:]*' | cut -d' ' -f2 | sort -u)
  jarsigner -verify "$NAME.tmp" | grep -q "^jar verified" && [ -n "$WANT" ] && [ "$GOT" = "$WANT" ] \
    || { rm -f "$NAME.tmp"; echo "the bundle isn't signed by the upload key"; exit 1; }
  mv "$NAME.tmp" "$NAME"
else
  cp "$OUT" "$NAME"
fi
echo "built $NAME (versionCode $CLOUDROOM_BUILD_NUMBER) for $APP_URL"
