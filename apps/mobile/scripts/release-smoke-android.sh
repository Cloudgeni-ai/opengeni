#!/usr/bin/env bash
# Starts a Release APK on a running emulator, signed out, and checks that each step
# shows its screen through launch, losing and regaining the network, a chat link
# and a relaunch (read with uiautomator).
# Usage: release-smoke-android.sh <app-release.apk> <output dir>
set -euo pipefail

apk="$1"
out="$2"
package="ai.opengeni.app"
mkdir -p "$out"

# check <step> <text the screen must show, as an extended regex>
check() {
  local step="$1" expect="$2"
  sleep 12
  adb exec-out screencap -p >"$out/$step.png"
  if ! adb shell pidof "$package" >/dev/null || grep -q "$package" <<<"$(adb logcat -d -b crash)"; then
    echo "The app stopped after: $step" >&2
    adb logcat -d >"$out/logcat.txt"
    exit 1
  fi
  # A dump can fail while the screen animates; retry, and never read an older dump.
  : >"$out/$step.xml"
  for _ in 1 2 3; do
    adb shell rm -f /sdcard/screen.xml
    adb shell uiautomator dump /sdcard/screen.xml >/dev/null 2>&1 || true
    adb exec-out cat /sdcard/screen.xml >"$out/$step.xml" 2>/dev/null || true
    grep -q "<hierarchy" "$out/$step.xml" && break
    sleep 2
  done
  if ! grep -qiE "$expect" "$out/$step.xml"; then
    echo "After $step the screen doesn't show \"$expect\"." >&2
    adb logcat -d >"$out/logcat.txt"
    exit 1
  fi
  echo "Shows the expected screen after: $step"
}

signed_out="sign-in|sign in"
# Signed out, the chat screen opens and says it can't load the chat.
chat_screen="load this session"

adb logcat -c
adb install -r "$apk"
adb shell monkey -p "$package" -c android.intent.category.LAUNCHER 1 >/dev/null
check launch "$signed_out"

adb shell cmd connectivity airplane-mode enable
check offline "$signed_out"
adb shell cmd connectivity airplane-mode disable
check online "$signed_out"

session="00000000-0000-4000-8000-000000000001"
workspace="00000000-0000-4000-8000-000000000002"
started="$(adb shell am start -W -a android.intent.action.VIEW \
  -d "'opengeni://session/$session?workspace=$workspace&at=5'" "$package")"
if ! grep -q "Status: ok" <<<"$started"; then
  echo "The chat link didn't reach the app: $started" >&2
  exit 1
fi
check chat-link "$chat_screen"

adb shell am force-stop "$package"
adb shell monkey -p "$package" -c android.intent.category.LAUNCHER 1 >/dev/null
check relaunch "$signed_out"
adb logcat -d >"$out/logcat.txt"
