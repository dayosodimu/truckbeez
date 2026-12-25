#!/usr/bin/env bash
# Runs the Android E2E suite inside reactivecircus/android-emulator-runner, then saves the
# device's crash log while the emulator is still up. Exit code is the suite's.
# Usage: scripts/run-android-ci.sh "<mocha grep>"
set -u
cd "$(dirname "$0")/.."
mkdir -p reports/logs

# Let boot finish, then switch the Pixel launcher off. On the API 34 CI image it hangs right
# after boot ("Pixel Launcher isn't responding") and its dialog covers the app. Appium starts
# TruckBeez directly, so nothing in the suite needs a launcher (BR-86).
adb wait-for-device
until [ "$(adb shell getprop sys.boot_completed | tr -d '\r')" = "1" ]; do sleep 2; done
for pkg in com.google.android.apps.nexuslauncher com.android.launcher3; do
  if adb shell pm list packages | tr -d '\r' | grep -qx "package:$pkg"; then
    adb shell pm disable-user --user 0 "$pkg" >/dev/null 2>&1 && echo "Disabled launcher $pkg for the E2E run"
  fi
done
sleep 5

npx wdio run ./wdio.android.conf.ts --mochaOpts.grep "${1:-@smoke}"
status=$?

# The crash buffer holds Java FATAL EXCEPTIONs (e.g. a missing Maps key) and native crashes.
adb logcat -d -b crash > reports/logs/crash.txt 2>&1 || true
adb logcat -d -s ReactNativeJS:V AndroidRuntime:E > reports/logs/react-native.txt 2>&1 || true
# "App isn't responding" dialogs: which process froze, and what its main thread was doing.
adb logcat -d | grep -E "ANR in |am_anr|Input dispatching timed out|Reason: " > reports/logs/anr.txt 2>&1 || true
exit $status
