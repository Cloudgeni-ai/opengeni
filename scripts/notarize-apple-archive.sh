#!/usr/bin/env bash
# notarize-apple-archive.sh — submit one archive to Apple's notary service and
# wait for its verdict.
#
#   scripts/notarize-apple-archive.sh API_KEY_JSON ARCHIVE
#
# `rcodesign notary-submit --wait` gives up when a single status request fails,
# which throws away an hour of build. This submits the archive exactly once and
# then only asks about that submission, again after a failed request, until the
# deadline.
#
# The verdict is the state Apple reported, never the exit code of
# `rcodesign notary-wait`: that command also exits 0 for a rejected archive.
# Only "Accepted" succeeds. A failed or unclear submission stops here too, since
# trying it again could submit the archive twice.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 API_KEY_JSON ARCHIVE" >&2
  exit 2
fi
API_KEY="$1"
ARCHIVE="$2"
WAIT_SECONDS="${NOTARY_WAIT_SECONDS:-600}"
RETRY_SECONDS="${NOTARY_RETRY_SECONDS:-10}"

OUTPUT="$(mktemp)"
trap 'rm -f "$OUTPUT"' EXIT

rcodesign notary-submit --api-key-path "$API_KEY" "$ARCHIVE" 2>&1 | tee "$OUTPUT"
SUBMISSION_ID="$(sed -nE 's/^.*created submission ID: ([0-9A-Fa-f-]{36})$/\1/p' "$OUTPUT")"
if [[ ! "$SUBMISSION_ID" =~ ^[0-9A-Fa-f-]{36}$ ]]; then
  echo "::error::rcodesign named no single submission ID for $ARCHIVE" >&2
  exit 1
fi

SECONDS=0
while [ "$SECONDS" -lt "$WAIT_SECONDS" ]; do
  rcodesign notary-wait --api-key-path "$API_KEY" \
    --max-wait-seconds "$((WAIT_SECONDS - SECONDS))" "$SUBMISSION_ID" 2>&1 | tee "$OUTPUT" || true
  STATE="$(sed -nE 's/^.*poll state after [0-9]+s: ([A-Za-z]+)$/\1/p' "$OUTPUT" | tail -n 1)"
  case "$STATE" in
    Accepted)
      echo "Apple accepted $ARCHIVE (submission $SUBMISSION_ID)"
      exit 0
      ;;
    "" | InProgress)
      echo "no verdict yet for submission $SUBMISSION_ID; asking Apple again in ${RETRY_SECONDS}s"
      sleep "$RETRY_SECONDS"
      ;;
    *)
      echo "::error::Apple did not accept $ARCHIVE: $STATE (submission $SUBMISSION_ID)" >&2
      exit 1
      ;;
  esac
done
echo "::error::no verdict from Apple within ${WAIT_SECONDS}s for $ARCHIVE (submission $SUBMISSION_ID)" >&2
exit 1
