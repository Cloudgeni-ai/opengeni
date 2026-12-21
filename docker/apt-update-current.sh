#!/bin/sh
# Run an apt update until its indexes are at least as new as the archive state
# BuildKit fetched to key the calling step (debian-archives, docker-archive).
#
#   apt-update-current.sh <apt-lists-dir> <state-dir>... -- <apt-get update command>
#
# The state and apt's own update are separate fetches, and right after an
# archive publishes a mirror can still serve the previous InRelease to one of
# them. A step whose apt saw the older one would be cached under the newer
# state and kept until the archive publishes again. So for every InRelease
# under the <state-dir>s, apt's lists must hold the same archive (Origin and
# Suite) dated no earlier; until they do, the update runs again, a few times,
# and then the step fails. The newest such list counts, so a pinned snapshot
# of the same archive beside the live one (the sandbox images' Chromium
# source) never holds the step back. A state dir without InRelease files (the
# OPENGENI_ARCHIVE_STATE=off variants) checks nothing. A file without a
# Date fails. (OPENGENI_APT_UPDATE_ATTEMPTS and _DELAY exist for its test.)
set -eu

lists="$1"
shift
states=""
while [ "$1" != -- ]; do
  states="$states $1"
  shift
done
shift
attempts="${OPENGENI_APT_UPDATE_ATTEMPTS:-5}"

field() {
  sed -n "s/^$1: //p" "$2" | head -n 1
}

attempt=1
while :; do
  "$@"
  behind=""
  # shellcheck disable=SC2086 # the state dirs are separate words
  for release in $(find ${states:?no state dir} -name InRelease | LC_ALL=C sort); do
    origin="$(field Origin "$release")"
    suite="$(field Suite "$release")"
    wanted="$(field Date "$release")"
    wanted="$(date -d "${wanted:?$release has no Date}" +%s)"
    have=0
    for list in "$lists"/*_InRelease; do
      [ -f "$list" ] && [ "$(field Origin "$list")" = "$origin" ] && [ "$(field Suite "$list")" = "$suite" ] || continue
      listed="$(field Date "$list")"
      listed="$(date -d "${listed:?$list has no Date}" +%s)"
      [ "$listed" -le "$have" ] || have="$listed"
    done
    [ "$have" -ge "$wanted" ] || behind="$behind $origin/$suite"
  done
  [ -n "$behind" ] || exit 0
  if [ "$attempt" -ge "$attempts" ]; then
    echo "apt-update-current: apt's indexes are still older than the archive state for:$behind" >&2
    exit 1
  fi
  echo "apt-update-current: apt's indexes are older than the archive state for:$behind; updating again" >&2
  attempt=$((attempt + 1))
  sleep "${OPENGENI_APT_UPDATE_DELAY:-30}"
done
