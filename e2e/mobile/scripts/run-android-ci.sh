#!/usr/bin/env bash
# Runs the Android E2E suite inside reactivecircus/android-emulator-runner, then saves the
# device's crash log while the emulator is still up. Exit code is the suite's.
# Usage: scripts/run-android-ci.sh "<mocha grep>"
set -u
cd "$(dirname "$0")/.."
mkdir -p reports/logs

npx wdio run ./wdio.android.conf.ts --mochaOpts.grep "${1:-@smoke}"
status=$?

# The crash buffer holds Java FATAL EXCEPTIONs (e.g. a missing Maps key) and native crashes.
adb logcat -d -b crash > reports/logs/crash.txt 2>&1 || true
adb logcat -d -s ReactNativeJS:V AndroidRuntime:E > reports/logs/react-native.txt 2>&1 || true
# "App isn't responding" dialogs: which process froze, and what its main thread was doing.
adb logcat -d | grep -E "ANR in |am_anr|Input dispatching timed out|Reason: " > reports/logs/anr.txt 2>&1 || true
exit $status
