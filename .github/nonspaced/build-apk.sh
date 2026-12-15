#!/usr/bin/env bash
# Fork-only (nonspaced releases). Builds the T3 Code Dev APK (arm64) with T3 Connect on.
# Leave it out of any upstream PR. Usage: build-apk.sh <version> <out dir>
set -euo pipefail
V=${1:?version} O=${2:?out dir}
mkdir -p "$O"
node scripts/update-release-package-versions.ts "$V" >/dev/null
cd apps/mobile
APP_VARIANT=development EXPO_NO_GIT_STATUS=1 CI=1 ./node_modules/.bin/expo prebuild --clean --platform android --no-install
# The React Native template's public debug key, the one earlier APKs carry: a different key
# would make Android refuse the update over an installed APK.
echo "221e0a3106aa4c3ccc154e0a418b55020b3f9ea6e84f92e8749cd9e2f39f5e58  android/app/debug.keystore" | sha256sum -c -
cd android
# One retry: Gradle's plugin and Maven downloads sometimes fail on a runner.
gradle() { APP_VARIANT=development ./gradlew app:assembleRelease -PreactNativeArchitectures=arm64-v8a --no-daemon; }
gradle || { echo "::warning::Gradle failed; retrying once"; sleep 20; gradle; }
cp app/build/outputs/apk/release/app-release.apk "$O/T3-Code-Dev-$V-t3connect-arm64.apk"
cd ../../..
git checkout -q -- .
ls -la "$O"
