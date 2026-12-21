#!/bin/sh
# Debian's published stable and security updates for a target-architecture
# slim Debian root, applied on the build machine without running any
# target-architecture code, and written out as one layer.
#
#   debian-updates.sh <target-root> <out> <target-arch>
#
# <target-root> is a copy of the target's base image. apt runs `upgrade` for
# it: the target's own sources and dpkg database, packages verified against
# the signed archive. Its dpkg installs them into
# the copy with --root and --force-script-chrootless, Debian's way of
# installing a root it cannot chroot into: maintainer scripts run here with
# DPKG_ROOT pointing at the copy, which the essential packages a slim image
# consists of support. A script that tries to run a target binary fails the
# build.
#
# Every file and directory the install changed is copied to <out>, except
# the dynamic linker cache: this machine's ldconfig cannot read another
# architecture's libraries, and security updates keep every library's name
# and path, so the base image's cache stays correct. A layer can add and
# replace files but not delete them, so an update that deletes a file fails
# the build. So does one apt holds back (it needs a package the base lacks),
# an index that cannot be fetched and a package dpkg leaves unconfigured: none
# of them may ship an image that silently misses a fix. To ship anyway, build
# with OPENGENI_DEBIAN_UPDATES=skip, which keeps the base image's packages.
# Time stamps the build produced are set to the epoch; package files keep
# their own, so the same package versions give the same layer bytes.
set -eu

root="$1"
out="$2"
arch="$3"
work="$(mktemp -d)"

fail() {
  echo "debian-updates: $1; to ship the base image's packages unchanged, set the repository variable OPENGENI_DEBIAN_UPDATES=skip (CI and release builds) or pass --build-arg OPENGENI_DEBIAN_UPDATES=skip" >&2
  exit 1
}

# The paths of <target-root> the comparison and the copy consider: every one
# except the build-time state dpkg and apt leave behind.
paths() {
  (cd "$root" && find . -xdev "$@" \
    ! -path ./etc/ld.so.cache ! -path ./var/cache/ldconfig ! -path './var/cache/ldconfig/*' \
    ! -path './var/lib/dpkg/*-old' ! -path './var/lib/dpkg/lock*' ! -path ./var/lib/dpkg/triggers/Lock \
    ! -path './var/cache/debconf/*-old' ! -path ./var/log ! -path './var/log/*' -print)
}

set -- -o "Dir::Etc=$root/etc/apt" -o "Dir::State::status=$root/var/lib/dpkg/status" \
  -o "Dir::State::Lists=$work/lists" -o "Dir::Cache=$work/cache" \
  -o "APT::Architecture=$arch" -o "APT::Architectures::=$arch" -o Debug::NoLocking=1
mkdir -p "$work/lists/partial" "$work/cache/archives/partial" "$work/log" "$out"
# apt fetches as its unprivileged _apt user, as it does in an ordinary RUN.
chmod 0755 "$work"
chown _apt:root "$work/lists/partial" "$work/cache/archives/partial"
# The step binds debian-archives there: the indexes must be no older than it.
sh /run/opengeni-debian-archives/apt-update-current.sh "$work/lists" /run/opengeni-debian-archives -- \
  apt-get "$@" update -qq --error-on=any || fail "a Debian package index could not be fetched, or stayed older than the archive state"
apt-get "$@" -s upgrade >"$work/plan"
if ! grep -qE ' 0 to remove and 0 not upgraded\.$' "$work/plan"; then
  grep -vE '^(Inst|Conf) ' "$work/plan" >&2
  fail "apt would hold back or remove packages, so the image would miss their updates"
fi
if ! grep -q '^Inst ' "$work/plan"; then
  echo "no Debian updates for the base image"
  rm -rf "$work"
  exit 0
fi

started="$(date +%s)"
paths | LC_ALL=C sort >"$work/before"
touch "$work/stamp"
DEBIAN_FRONTEND=noninteractive apt-get "$@" -y \
  -o "DPkg::Options::=--root=$root" -o DPkg::Options::=--force-architecture \
  -o DPkg::Options::=--force-script-chrootless -o DPkg::Options::=--log=/dev/null \
  -o "Dir::Log=$work/log" upgrade
audit="$(dpkg --root="$root" --audit)"
if [ -n "$audit" ]; then
  echo "$audit" >&2
  fail "dpkg left packages unconfigured"
fi

paths | LC_ALL=C sort >"$work/after"
removed="$(LC_ALL=C comm -23 "$work/before" "$work/after")"
if [ -n "$removed" ]; then
  echo "$removed" >&2
  fail "the updates delete these files, which a layer cannot"
fi

paths ! -type d -cnewer "$work/stamp" | (cd "$root" && xargs -r -d '\n' cp -a --parents -t "$out/")
paths -type d -cnewer "$work/stamp" ! -path . | (cd "$out" && xargs -r -d '\n' mkdir -p)
# Every directory in the layer replaces the target's, so each one takes the
# target's owner, mode and time stamp, including those mkdir -p created.
(cd "$out" && find . -mindepth 1 -type d) | while IFS= read -r dir; do
  chown --reference="$root/$dir" "$out/$dir"
  chmod --reference="$root/$dir" "$out/$dir"
  touch -r "$root/$dir" "$out/$dir"
done
find "$out" -newermt "@$started" -exec touch -h -d @0 {} +
rm -rf "$work"
