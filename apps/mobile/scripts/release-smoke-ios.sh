#!/usr/bin/env bash
# Starts a Release simulator build (no Metro), signed out, and checks that each step
# shows the screen it should: sign-in at launch, sign-in again after a chat link and
# a reply push that reached the app (from its log), with no system prompt, and
# sign-in after a relaunch. The screen is read from screenshots with Vision. A push
# is only delivered here; tapping it needs a device or TestFlight.
# Usage: release-smoke-ios.sh <Opengeni.app> <output dir>
set -euo pipefail

app="$1"
out="$2"
bundle="ai.opengeni.ios"
mkdir -p "$out"

tools="$(mktemp -d)"
swiftc -O -o "$tools/screen-text" "$(dirname "$0")/screen-text.swift"

device="$(xcrun simctl list devices available -j |
  jq -r '[.devices | to_entries[] | select(.key | test("iOS")) | .value[] | select(.name | test("^iPhone"))] | last | .udid')"
if [ -z "$device" ] || [ "$device" = "null" ]; then
  echo "No iPhone simulator is available." >&2
  exit 1
fi
# Approve the app's URL schemes for the simulator bridge, so `simctl openurl` reaches
# the app instead of stopping at the "Open in Opengeni?" prompt.
schemes="$(plutil -extract CFBundleURLTypes json -o - "$app/Info.plist" | jq -r '.[].CFBundleURLSchemes[]?')"
xcrun simctl shutdown "$device" >/dev/null 2>&1 || true
prefs="$HOME/Library/Developer/CoreSimulator/Devices/$device/data/Library/Preferences"
mkdir -p "$prefs"
for scheme in $schemes; do
  key="com.apple.CoreSimulator.CoreSimulatorBridge-->$scheme"
  /usr/libexec/PlistBuddy -c "Delete :$key" "$prefs/com.apple.launchservices.schemeapproval.plist" >/dev/null 2>&1 || true
  /usr/libexec/PlistBuddy -c "Add :$key string $bundle" "$prefs/com.apple.launchservices.schemeapproval.plist"
done
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" -b
for scheme in $schemes; do
  xcrun simctl spawn "$device" defaults write com.apple.launchservices.schemeapproval \
    "com.apple.CoreSimulator.CoreSimulatorBridge-->$scheme" -string "$bundle"
done
echo "Approved URL schemes:" $schemes

app_log() {
  xcrun simctl spawn "$device" log show --last 15m --style compact --predicate 'process == "Opengeni"' >"$out/app.log" 2>&1 || true
}
trap app_log EXIT

crash_reports() {
  find "$HOME/Library/Logs/DiagnosticReports" -name 'Opengeni*' -newer "$out/started" 2>/dev/null || true
}

running() {
  xcrun simctl spawn "$device" launchctl list | awk -v id="UIKitApplication:$bundle" 'index($3, id) == 1 && $1 != "-" { found = 1 } END { exit !found }'
}

# check <step> <seconds to wait> <text the screen must show, as an extended regex>
check() {
  local step="$1" expect="$3"
  sleep "$2"
  xcrun simctl io "$device" screenshot "$out/$step.png" >/dev/null
  if ! running || [ -n "$(crash_reports)" ]; then
    echo "The app stopped after: $step" >&2
    crash_reports | while read -r report; do cp "$report" "$out/"; done
    exit 1
  fi
  "$tools/screen-text" "$out/$step.png" >"$out/$step.txt"
  if grep -qE 'Open in .?Opengeni' "$out/$step.txt"; then
    echo "The \"Open in Opengeni?\" prompt covers the app after: $step" >&2
    exit 1
  fi
  if ! grep -qiE "$expect" "$out/$step.txt"; then
    echo "After $step the screen doesn't show \"$expect\". It shows:" >&2
    cat "$out/$step.txt" >&2
    exit 1
  fi
  echo "Shows the expected screen after: $step"
}

# Signed out, a chat link or notification shows sign-in, and the chat opens after.
signed_out="sign-in|sign in"

# app_received <since> <text>: the app's own process logged <text> since then.
# The system logs handing the app a link or a push there. If iOS rewords these
# lines, this check fails without an app change: look here first.
app_received() {
  local logged
  logged="$(xcrun simctl spawn "$device" log show --start "$1" --style compact \
    --predicate "process == \"Opengeni\" AND eventMessage CONTAINS \"$2\"" || true)"
  grep -q "$2" <<<"$logged"
}

touch "$out/started"
xcrun simctl install "$device" "$app"
xcrun simctl launch "$device" "$bundle"
check launch 25 "$signed_out"

session="00000000-0000-4000-8000-000000000001"
workspace="00000000-0000-4000-8000-000000000002"
subject="00000000-0000-4000-8000-000000000003"
linked_at="$(date '+%Y-%m-%d %H:%M:%S')"
xcrun simctl openurl "$device" "opengeni://session/$session?workspace=$workspace&at=5"
check chat-link 12 "$signed_out"
if ! app_received "$linked_at" UIOpenURLAction; then
  echo "The chat link never reached the app." >&2
  exit 1
fi
echo "The chat link reached the app."

# The shape apps/api/src/native-push-dispatch.ts sends for a ready reply.
cat >"$out/reply-push.json" <<JSON
{
  "Simulator Target Bundle": "$bundle",
  "aps": {
    "alert": { "title": "Opengeni", "body": "Your agent replied." },
    "sound": "default",
    "thread-id": "$session",
    "interruption-level": "active"
  },
  "body": {
    "rule": "reply_ready",
    "sessionId": "$session",
    "workspaceId": "$workspace",
    "subjectId": "$subject",
    "sequence": 5
  }
}
JSON
pushed_at="$(date '+%Y-%m-%d %H:%M:%S')"
xcrun simctl push "$device" "$bundle" "$out/reply-push.json"
check reply-push 12 "$signed_out"
if ! app_received "$pushed_at" UIWillPresentNotificationAction; then
  echo "The reply push never reached the app." >&2
  exit 1
fi
echo "The reply push reached the app."

xcrun simctl terminate "$device" "$bundle"
xcrun simctl launch "$device" "$bundle"
check relaunch 12 "$signed_out"
rm -rf "$tools"
