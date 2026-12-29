#!/bin/sh
# The exact package versions that installing package sets into a
# target-architecture Debian root would add or upgrade, resolved on the build
# machine without running any target-architecture code.
#
#   debian-package-plan.sh <target-root> <out> <target-arch> <name>=<packages>...
#
# <target-root> holds the target's apt sources (etc/apt) and dpkg status
# (var/lib/dpkg/status). For every <name>, <out>/<name> lists, sorted and one
# per line, the "package version" pairs that `apt-get install
# --no-install-recommends <packages>` would install there now. A step that
# installs the set binds its list, so the build cache keeps the step's result
# only while the archives still serve those versions: a new version of any
# package it installs runs the step again, and every other change to the
# archives leaves it cached. An index that cannot be fetched fails the build,
# as do a plan apt prints in a form this does not read and a set apt cannot
# install, rather than leave a list that misses an update.
set -eu

root="$1"
out="$2"
arch="$3"
shift 3
work="$(mktemp -d)"

# apt on the target's sources and dpkg status, for the target architecture.
# The paths have no spaces, so the options split into words unquoted.
apt_target="apt-get -o Dir::Etc=$root/etc/apt -o Dir::State::status=$root/var/lib/dpkg/status
  -o Dir::State::Lists=$work/lists -o Dir::Cache=$work/cache
  -o APT::Architecture=$arch -o APT::Architectures::=$arch -o Debug::NoLocking=1"

mkdir -p "$work/lists/partial" "$work/cache/archives/partial" "$out"
# apt fetches as its unprivileged _apt user, as it does in an ordinary RUN.
chmod 0755 "$work"
chown _apt:root "$work/lists/partial" "$work/cache/archives/partial"
# The step binds debian-archives there, and docker-archive when it plans
# Docker's own packages (the server images): the indexes must be no older
# than them.
states=/run/opengeni-debian-archives
[ ! -d /run/opengeni-docker-archive ] || states="$states /run/opengeni-docker-archive"
# shellcheck disable=SC2086 # the state dirs are separate words; $apt_target is a command and its options
sh /run/opengeni-debian-archives/apt-update-current.sh "$work/lists" $states -- $apt_target update -qq --error-on=any
for set do
  name="${set%%=*}"
  # shellcheck disable=SC2086 # the command, its options and the package names are separate words
  $apt_target -s install --no-install-recommends ${set#*=} >"$work/plan"
  # Inst NAME [OLD-VERSION] (VERSION ORIGIN [ARCH])
  sed -n 's/^Inst \([^ ]*\) \(\[[^]]*\] \)\{0,1\}(\([^ ]*\) .*/\1 \3/p' "$work/plan" |
    LC_ALL=C sort >"$out/$name"
  if [ "$(grep -c '^Inst ' "$work/plan" || true)" -ne "$(wc -l <"$out/$name")" ]; then
    grep '^Inst ' "$work/plan" >&2
    echo "debian-package-plan: could not read every package apt plans to install for $name" >&2
    exit 1
  fi
  echo "debian-package-plan: $name installs $(wc -l <"$out/$name") packages"
done
rm -rf "$work"
