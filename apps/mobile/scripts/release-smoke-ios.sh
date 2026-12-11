#!/usr/bin/env bash
# Starts a Release simulator build (no Metro) and checks that it stays up through
# launch, a chat link and a reply push. Usage: release-smoke-ios.sh <Opengeni.app> <output dir>
set -euo pipefail

app="$1"
out="$2"
bundle="ai.opengeni.ios"
mkdir -p "$out"

device="$(xcrun simctl list devices available -j |
  jq -r '[.devices | to_entries[] | select(.key | test("iOS")) | .value[] | select(.name | test("^iPhone"))] | last | .udid')"
if [ -z "$device" ] || [ "$device" = "null" ]; then
  echo "No iPhone simulator is available." >&2
  exit 1
fi
# Approve opengeni:// links for the simulator bridge, so `simctl openurl` reaches the
# app instead of stopping at the "Open in Opengeni?" prompt.
xcrun simctl shutdown "$device" >/dev/null 2>&1 || true
defaults write "$HOME/Library/Developer/CoreSimulator/Devices/$device/data/Library/Preferences/com.apple.launchservices.schemeapproval" \
  "com.apple.CoreSimulator.CoreSimulatorBridge-->opengeni" -string "$bundle"
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" -b

crash_reports() {
  find "$HOME/Library/Logs/DiagnosticReports" -name 'Opengeni*' -newer "$out/started" 2>/dev/null || true
}

running() {
  xcrun simctl spawn "$device" launchctl list | awk -v id="UIKitApplication:$bundle" 'index($3, id) == 1 && $1 != "-" { found = 1 } END { exit !found }'
}

check() {
  local step="$1"
  sleep "${2:-12}"
  xcrun simctl io "$device" screenshot "$out/$step.png" >/dev/null
  if ! running || [ -n "$(crash_reports)" ]; then
    echo "The app stopped after: $step" >&2
    crash_reports | while read -r report; do cp "$report" "$out/"; done
    xcrun simctl spawn "$device" log show --last 5m --predicate "process == \"Opengeni\"" >"$out/app.log" 2>&1 || true
    exit 1
  fi
  echo "Still running after: $step"
}

touch "$out/started"
xcrun simctl install "$device" "$app"
xcrun simctl launch "$device" "$bundle"
check launch 25

session="00000000-0000-4000-8000-000000000001"
workspace="00000000-0000-4000-8000-000000000002"
xcrun simctl openurl "$device" "opengeni://session/$session?workspace=$workspace&at=5"
check chat-link

cat >"$out/reply-push.json" <<JSON
{
  "Simulator Target Bundle": "$bundle",
  "aps": { "alert": { "title": "Opengeni", "body": "Your agent replied." }, "sound": "default" },
  "body": { "rule": "reply_ready", "sessionId": "$session", "workspaceId": "$workspace", "sequence": 5 }
}
JSON
xcrun simctl push "$device" "$bundle" "$out/reply-push.json"
check reply-push

xcrun simctl terminate "$device" "$bundle"
xcrun simctl launch "$device" "$bundle"
check relaunch
