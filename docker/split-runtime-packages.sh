#!/bin/sh
# Move an assembled server runtime's third-party packages into their own
# byte-reproducible tree, which the image copies with --link onto / before
# the rest of the runtime: split-runtime-packages.sh RUNTIME OUT
#
# node_modules/.bun holds every installed npm package the runtime loads (the
# workspace packages and the bundles live elsewhere in the runtime). It
# changes only when the lockfile does, but the assembly copies it afresh, with
# new time stamps, on every build, so the runtime layer used to carry it again
# in every release. Here it keeps the owners and modes it has in the image
# (/app root, /app/node_modules and below the bun user) with every time
# stamp at the epoch, so the same packages give the same layer digest and
# nodes pull it again only when a dependency changes.
set -eu

runtime="$1"
out="$2"

install -d -o root -g root -m 0755 "$out/app"
install -d -o bun -g bun -m 0755 "$out/app/node_modules"
mv "$runtime/node_modules/.bun" "$out/app/node_modules/.bun"
chown -R -h bun:bun "$out/app/node_modules/.bun"
find "$out" -exec touch -h -d @0 {} +
