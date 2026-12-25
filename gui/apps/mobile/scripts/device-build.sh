#!/bin/bash
# Builds the app for a real iPhone with Xcode (no Expo account) and installs it.
# scripts/device-build.sh <env file> <team id> [device id]. The env file exports CLOUDROOM_APP_URL, CLOUDROOM_SITE_URL and
# CLOUDROOM_BUNDLE_ID (README). The app reads its addresses from app.config.ts, so the JS and Info.plist agree.
set -euo pipefail
cd "$(dirname "$0")/.."
. "$1"
TEAM=$2 DEVICE=${3:-}
npx expo prebuild --platform ios
rm -rf "$TMPDIR"/metro-* node_modules/.cache
(cd ios && xcodebuild -workspace Cloudroom.xcworkspace -scheme Cloudroom -configuration Release -destination "generic/platform=iOS" \
  -derivedDataPath build-device -allowProvisioningUpdates DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic build > ../xcodebuild-device.log 2>&1) \
  || { grep -E "error:" xcodebuild-device.log | tail -5; exit 1; }
APP=ios/build-device/Build/Products/Release-iphoneos/Cloudroom.app
/usr/libexec/PlistBuddy -c "Print :WKAppBoundDomains" "$APP/Info.plist"
# The app reads its addresses from the config expo-constants embeds: it must name the app this build is for.
grep -q "\"appUrl\":\"${CLOUDROOM_APP_URL:-https://app.cloudroom.run}\"" "$APP/EXConstants.bundle/app.config" || { echo "the embedded config names another app"; exit 1; }
[ -n "$DEVICE" ] && xcrun devicectl device install app --device "$DEVICE" "$APP"
echo "built $APP for ${CLOUDROOM_APP_URL:-https://app.cloudroom.run}"
