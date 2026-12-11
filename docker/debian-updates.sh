#!/bin/sh
# Debian's published stable and security updates for a target-architecture
# slim Debian root, applied on the build machine without running any
# target-architecture code, and written out as one layer.
#
#   debian-updates.sh <target-root> <out> <target-arch>
#
# <target-root> is a copy of the target's base image. apt runs `upgrade` for
# it: the target's own sources and dpkg database, packages verified against
# the signed archive, no new or removed packages. Its dpkg installs them into
# the copy with --root and --force-script-chrootless, Debian's way of
# installing a root it cannot chroot into: maintainer scripts run here with
# DPKG_ROOT pointing at the copy, which the essential packages a slim image
# consists of support. A script that tries to run a target binary fails the
# build.
#
# Every file the install changed is copied to <out>, except the dynamic
# linker cache: this machine's ldconfig cannot read another architecture's
# libraries, and security updates keep every library's name and path, so the
# base image's cache stays correct. Time stamps the build produced are set to
# the epoch; package files keep their own, so the same package versions give
# the same layer bytes.
set -eu

root="$1"
out="$2"
arch="$3"
work="$(mktemp -d)"

set -- -o "Dir::Etc=$root/etc/apt" -o "Dir::State::status=$root/var/lib/dpkg/status" \
  -o "Dir::State::Lists=$work/lists" -o "Dir::Cache=$work/cache" \
  -o "APT::Architecture=$arch" -o "APT::Architectures::=$arch" -o Debug::NoLocking=1
mkdir -p "$work/lists/partial" "$work/cache/archives/partial" "$work/log" "$out"
apt-get "$@" update -qq
apt-get "$@" -s upgrade >"$work/plan"
if grep -qE '^(Remv|Purg) ' "$work/plan"; then
  echo "the upgrade would remove packages:" >&2
  grep -E '^(Remv|Purg) ' "$work/plan" >&2
  exit 1
fi
if ! grep -q '^Inst ' "$work/plan"; then
  echo "no Debian updates for the base image"
  rm -rf "$work"
  exit 0
fi

started="$(date +%s)"
touch "$work/stamp"
DEBIAN_FRONTEND=noninteractive apt-get "$@" -y \
  -o "DPkg::Options::=--root=$root" -o DPkg::Options::=--force-architecture \
  -o DPkg::Options::=--force-script-chrootless -o DPkg::Options::=--log=/dev/null \
  -o "Dir::Log=$work/log" upgrade
audit="$(dpkg --root="$root" --audit)"
if [ -n "$audit" ]; then
  echo "$audit" >&2
  exit 1
fi

(cd "$root" && find . -xdev ! -type d -cnewer "$work/stamp" \
  ! -path ./etc/ld.so.cache ! -path './var/cache/ldconfig/*' \
  ! -path './var/lib/dpkg/*-old' ! -path './var/lib/dpkg/lock*' ! -path ./var/lib/dpkg/triggers/Lock \
  ! -path './var/cache/debconf/*-old' ! -path './var/log/*' \
  -exec cp -a --parents {} "$out/" \;)
find "$out" -newermt "@$started" -exec touch -h -d @0 {} +
rm -rf "$work"
