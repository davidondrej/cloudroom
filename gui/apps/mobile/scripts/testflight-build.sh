#!/bin/bash
# Archives the release app and uploads it to App Store Connect for TestFlight, with Xcode (no Expo account).
# scripts/testflight-build.sh <env file> [team id] [build number]. Runbook: TESTFLIGHT.md.
# Signs with the App Store Connect API key in ~/.appstoreconnect/cloudroom.env (IDs only; the .p8 stays on the Mac), or
# else the Xcode account. Cloudroom team only: never another team's id. No keys live in this repo.
set -euo pipefail
cd "$(dirname "$0")/.."
ASC_ENV=~/.appstoreconnect/cloudroom.env
[ -f "$ASC_ENV" ] && . "$ASC_ENV"
. "$1"
TEAM=${2:-${APPLE_TEAM_ID:?pass the team id}}
[ -z "${APPLE_TEAM_ID:-}" ] || [ "$TEAM" = "$APPLE_TEAM_ID" ] || { echo "team $TEAM isn't the Cloudroom team in $ASC_ENV"; exit 1; }
AUTH=()
[ -n "${ASC_KEY_PATH:-}" ] && AUTH=(-authenticationKeyPath "$ASC_KEY_PATH" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")
# Each upload needs a higher build number than the last one (the version, 1.0.0, can stay). Default: Unix seconds.
BUILD=${3:-$(date -u +%s)}
APP_URL=${CLOUDROOM_APP_URL:-https://app.cloudroom.run} SITE_URL=${CLOUDROOM_SITE_URL:-https://www.cloudroom.dev}
[ "${CLOUDROOM_BUNDLE_ID:-dev.cloudroom.app}" = dev.cloudroom.app ] || { echo "TestFlight builds use dev.cloudroom.app"; exit 1; }
# Production by default. A staging build (another app and sign-in site) needs CLOUDROOM_TESTFLIGHT_STAGING=1 in the env file.
if [ "$APP_URL $SITE_URL" != "https://app.cloudroom.run https://www.cloudroom.dev" ] && [ "${CLOUDROOM_TESTFLIGHT_STAGING:-}" != 1 ]; then
  echo "TestFlight builds point at app.cloudroom.run and sign in at www.cloudroom.dev (staging: CLOUDROOM_TESTFLIGHT_STAGING=1)"; exit 1
fi
npx expo prebuild --platform ios --clean
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD" ios/Cloudroom/Info.plist
rm -rf "$TMPDIR"/metro-* node_modules/.cache build-testflight
# Automatic signing with an Xcode account. An API key can't use Xcode's cloud-managed distribution certificate, so it
# signs manually: the Apple Distribution certificate from `scripts/asc.py distcert` (once) and its App Store profile.
SIGNING="<key>signingStyle</key><string>automatic</string>"
if [ -n "${ASC_KEY_PATH:-}" ]; then
  PROFILE=$(python3 scripts/asc.py profile dev.cloudroom.app)
  SIGNING="<key>signingStyle</key><string>manual</string><key>signingCertificate</key><string>Apple Distribution</string>
  <key>provisioningProfiles</key><dict><key>dev.cloudroom.app</key><string>$PROFILE</string></dict>"
fi
cat > ios/export-options.plist <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>teamID</key><string>$TEAM</string>
  $SIGNING
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
PLIST
(cd ios && xcodebuild -workspace Cloudroom.xcworkspace -scheme Cloudroom -configuration Release -destination "generic/platform=iOS" \
  -archivePath ../build-testflight/Cloudroom.xcarchive -allowProvisioningUpdates ${AUTH[@]+"${AUTH[@]}"} DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic \
  archive > ../xcodebuild-testflight.log 2>&1) || { grep -E "error:" xcodebuild-testflight.log | tail -5; exit 1; }
APP=build-testflight/Cloudroom.xcarchive/Products/Applications/Cloudroom.app
CONFIG="$APP/EXConstants.bundle/app.config"
grep -q "\"appUrl\":\"$APP_URL\"" "$CONFIG" && grep -q "\"siteUrl\":\"$SITE_URL\"" "$CONFIG" \
  || { echo "the embedded config names another app or sign-in site"; exit 1; }
xcodebuild -exportArchive -archivePath build-testflight/Cloudroom.xcarchive -exportOptionsPlist ios/export-options.plist \
  -exportPath build-testflight/export -allowProvisioningUpdates ${AUTH[@]+"${AUTH[@]}"} >> xcodebuild-testflight.log 2>&1 \
  || { grep -E "error" xcodebuild-testflight.log | tail -5; exit 1; }
echo "uploaded 1.0.0 ($BUILD) for $APP_URL. It shows in App Store Connect → TestFlight after Apple's processing (about 10 to 30 minutes)."
