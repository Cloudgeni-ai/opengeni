#!/usr/bin/env bash
# Checks of the machine scripts that need no cloud: every adapter defines
# exactly the contract, and sync.sh applies each role on its own.
#   bash deploy/bootstrap/tests/test.sh
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }

for f in "$here"/*.sh "$here"/cloud/*.sh "$here"/tests/*.sh; do
  bash -n "$f" || fail "syntax: $f"
done

# The adapter contract (README.md): these functions and no others.
contract="blob_get cloud_env cloud_tools online private_ip secret_get secret_put zone"
for f in "$here"/cloud/*.sh; do
  defined=$(env -i bash -c '. "$1"; declare -F | awk "{print \$3}"' _ "$f" | grep -vx imds | sort | xargs)
  [ "$defined" = "$contract" ] || fail "$(basename "$f") defines [$defined], want [$contract] (helpers other than imds belong inside a contract function)"
done

# sync.sh against a scratch directory and a fake adapter whose bucket is a
# local directory.
w=$(mktemp -d)
trap 'rm -rf "$w"' EXIT
mkdir -p "$w/etc" "$w/bucket/bootstrap" "$w/bucket/stack" "$w/bucket/hosts"
cat >"$w/etc/cloud.sh" <<EOF
online() { :; }
cloud_tools() { :; }
blob_get() { cp "$w/bucket/\$1" "\$2"; }
EOF
for role in opengeni-vm sandbox-host; do
  cat >"$w/bucket/bootstrap/$role.sh" <<EOF
[ -e "$w/fail-$role" ] && exit 3
echo "$role \${SETTING:-} \${REFRESH:-apply}" >>"$w/runs"
EOF
done
echo "export CONFIG='stack/vm.env bootstrap/opengeni-vm.sh,hosts/vm.env bootstrap/sandbox-host.sh'" >"$w/etc/settings.env"
echo "export SETTING=a" >"$w/bucket/stack/vm.env"
echo "export SETTING=b" >"$w/bucket/hosts/vm.env"
sync() {
  OPENGENI_ETC=$w/etc OPENGENI_RUN=$w OPENGENI_LOG=$w/log \
    bash -c "$(cat "$here/sync.sh")" /usr/local/sbin/opengeni-sync
}
runs() { cat "$w/runs" 2>/dev/null | xargs; : >"$w/runs"; }

sync || fail "first sync"
[ "$(runs)" = "opengeni-vm a apply sandbox-host b apply" ] || fail "the first sync applies both roles in order"
sync || fail "second sync"
[ "$(runs)" = "opengeni-vm a 1 sandbox-host b 1" ] || fail "an unchanged role runs with REFRESH=1"
echo "export SETTING=c" >"$w/bucket/hosts/vm.env"
sync || fail "third sync"
[ "$(runs)" = "opengeni-vm a 1 sandbox-host c apply" ] || fail "a changed role is applied again, the other refreshed"
touch "$w/fail-opengeni-vm"
echo "export SETTING=d" >"$w/bucket/stack/vm.env"
echo "export SETTING=e" >"$w/bucket/hosts/vm.env"
if sync; then fail "a failed role fails the sync"; fi
[ "$(runs)" = "sandbox-host e apply" ] || fail "a failed role does not stop the next one"
rm "$w/fail-opengeni-vm"
sync || fail "sync after the failure"
[ "$(runs)" = "opengeni-vm d apply sandbox-host e 1" ] || fail "a failed role is applied again on the next sync"
echo "bootstrap tests passed"
