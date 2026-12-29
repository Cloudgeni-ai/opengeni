#!/bin/sh
# Make a system-package layer byte-reproducible: run as the last command of
# the RUN that installs the packages, with the epoch second recorded before
# that RUN changed anything.
#
# Package files keep the modification times their .deb carries, so the same
# package versions give the same bytes. What differs between two builds is
# only build-time state: the time stamps of files and directories the RUN
# created or changed, the install logs, ldconfig's auxiliary cache, and
# fontconfig's caches, which record each font directory's time stamp. This
# empties the logs, drops the auxiliary cache, sets every time stamp the RUN
# produced to the epoch, then rebuilds the font caches against those times, so
# fontconfig still finds them current at run time. The same package versions
# then give the same layer digest in every build, cached or not, and nodes pull
# the layer again only when a package changes.
#
# git's package carries three programs twice, in /usr/bin and in its exec
# path. Identical copies become one file under both names, so the layer holds
# each once.
set -eu

started="$1"
since="@$((started - 1))"

# Leave out every mount (/proc, /sys, /dev, and the read-only /etc/hosts,
# /etc/resolv.conf and build mounts the builder places in the RUN): none of
# them is part of the layer.
set --
for point in $(awk '$5 != "/" { print $5 }' /proc/self/mountinfo | sort -u); do
  set -- "$@" -path "$point" -o
done

stamp() {
  find / -xdev \( "$@" -path /proc \) -prune \
    -o -newermt "$since" -exec touch -h -d @0 {} +
}

for program in git git-shell scalar; do
  if cmp -s "/usr/bin/$program" "/usr/lib/git-core/$program"; then
    ln -f "/usr/bin/$program" "/usr/lib/git-core/$program"
  fi
done

find /var/log -xdev -type f -newermt "$since" -exec truncate -s 0 {} +
rm -f /var/cache/ldconfig/aux-cache
stamp "$@"
if command -v fc-cache >/dev/null 2>&1; then
  fc-cache -f
  stamp "$@"
fi
