#!/usr/bin/env bash
# Starts a Release APK on a running emulator and checks that it stays up through
# launch, losing and regaining the network, a chat link and a relaunch.
# Usage: release-smoke-android.sh <app-release.apk> <output dir>
set -euo pipefail

apk="$1"
out="$2"
package="ai.opengeni.app"
mkdir -p "$out"

check() {
  local step="$1"
  sleep 12
  adb exec-out screencap -p >"$out/$step.png"
  if ! adb shell pidof "$package" >/dev/null || adb logcat -d -b crash | grep -q "$package"; then
    echo "The app stopped after: $step" >&2
    adb logcat -d >"$out/logcat.txt"
    exit 1
  fi
  echo "Still running after: $step"
}

adb logcat -c
adb install -r "$apk"
adb shell monkey -p "$package" -c android.intent.category.LAUNCHER 1 >/dev/null
check launch

adb shell cmd connectivity airplane-mode enable
check offline
adb shell cmd connectivity airplane-mode disable
check online

session="00000000-0000-4000-8000-000000000001"
workspace="00000000-0000-4000-8000-000000000002"
adb shell am start -a android.intent.action.VIEW \
  -d "'opengeni://session/$session?workspace=$workspace&at=5'" "$package" >/dev/null
check chat-link

adb shell am force-stop "$package"
adb shell monkey -p "$package" -c android.intent.category.LAUNCHER 1 >/dev/null
check relaunch
adb logcat -d >"$out/logcat.txt"
