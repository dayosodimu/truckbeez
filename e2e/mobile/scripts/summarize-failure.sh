#!/usr/bin/env bash
# Prints why an Android E2E run failed into the job log and the step summary, so nobody has
# to download the artifact to see it: app crashes, JS errors, and the testIDs on screen.
set -u
cd "$(dirname "$0")/.."
out="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
section() { printf '\n### %s\n\n```\n' "$1" | tee -a "$out"; }
end() { printf '```\n' | tee -a "$out"; }

section "App crash log (adb logcat -b crash)"
if [ -s reports/logs/crash.txt ]; then head -n 60 reports/logs/crash.txt | tee -a "$out"; else echo "(empty: the app did not crash)" | tee -a "$out"; fi
end

section "React Native / AndroidRuntime errors (last 40 lines)"
if [ -s reports/logs/react-native.txt ]; then tail -n 40 reports/logs/react-native.txt | tee -a "$out"; else echo "(none)" | tee -a "$out"; fi
end

section "App not responding (ANR) records"
if [ -s reports/logs/anr.txt ]; then head -n 30 reports/logs/anr.txt | tee -a "$out"; else echo "(none)" | tee -a "$out"; fi
end

section "Text on screen when the first test failed (dialogs, titles)"
src0="$(ls -1 reports/allure-results/*-attachment.xml 2>/dev/null | head -n 1)"
if [ -n "$src0" ]; then grep -o ' text="[^"]\+"' "$src0" | sed 's/^ text="//; s/"$//' | head -n 20 | tee -a "$out"; else echo "(no page source attached)" | tee -a "$out"; fi
end

section "testIDs (resource-id) on screen when the first test failed"
src="$(ls -1 reports/allure-results/*-attachment.xml 2>/dev/null | head -n 1)"
if [ -n "$src" ]; then
  grep -o 'resource-id="[^"]*"' "$src" | sed 's/resource-id="//; s/"$//' | grep -v '^$' | sort -u | head -n 80 | tee -a "$out"
  echo "package: $(grep -o 'package="[^"]*"' "$src" | sort -u | tr '\n' ' ')" | tee -a "$out"
else
  echo "(no page source attached)" | tee -a "$out"
fi
end
