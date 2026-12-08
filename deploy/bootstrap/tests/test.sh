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
contract="blob_get cloud_env cloud_tools online private_ip secret_get secret_put state_disk zone"
for f in "$here"/cloud/*.sh; do
  defined=$(env -i bash -c '. "$1"; declare -F | awk "{print \$3}"' _ "$f" | grep -vx imds | sort | xargs)
  [ "$defined" = "$contract" ] || fail "$(basename "$f") defines [$defined], want [$contract] (helpers other than imds belong inside a contract function)"
done

# opengeni-vm.sh's APP_CONFIG: over the chart values' config, nothing else.
eval "$(sed -n '/^with_app_config() {/,/^}/p' "$here/opengeni-vm.sh")"
values='{"config":{"A":"1","B":"2"},"web":{}}'
[ "$(APP_CONFIG='{"B":"3","C":"4"}' with_app_config <<<"$values" | jq -c .)" = '{"config":{"A":"1","B":"3","C":"4"},"web":{}}' ] ||
  fail "APP_CONFIG is merged over the chart values' config"
[ "$(APP_CONFIG='' with_app_config <<<"$values" | jq -c .)" = "$(jq -c . <<<"$values")" ] || fail "an empty APP_CONFIG changes nothing"
if APP_CONFIG='["A"]' with_app_config <<<"$values" >/dev/null 2>&1; then fail "an APP_CONFIG that is not an object fails the run"; fi

# sandbox-host.sh's host_args: the host's public address, each BLOCK range,
# then HOST_ARGS.
eval "$(sed -n '/^host_args() {/,/^}/p' "$here/sandbox-host.sh")"
[ "$(PUBLIC_IP=203.0.113.7 BLOCK='168.63.129.16/32 192.0.2.0/24' HOST_ARGS='' host_args)" = " --block 203.0.113.7/32 --block 168.63.129.16/32 --block 192.0.2.0/24" ] ||
  fail "host_args blocks the public address and every BLOCK range"
[ "$(PUBLIC_IP='' BLOCK='' HOST_ARGS='--reach sts.eu-north-1.amazonaws.com:443' host_args)" = " --reach sts.eu-north-1.amazonaws.com:443" ] ||
  fail "host_args passes HOST_ARGS on"
[ -z "$(PUBLIC_IP='' BLOCK='' HOST_ARGS='' host_args)" ] || fail "host_args adds nothing without a public address, BLOCK or HOST_ARGS"

# Azure's state_disk before the data disk is attached (no LUN links here):
# nothing, and success, so sandbox-host.sh (set -e) keeps waiting.
out=$(env -i bash -ec '. "$1"; state_disk' _ "$here/cloud/azure.sh") || fail "azure.sh state_disk fails while the disk is not attached"
[ -z "$out" ] || fail "azure.sh state_disk names a disk where none is attached"

# sync.sh against a scratch directory and a fake adapter whose bucket is a
# local directory.
w=$(mktemp -d)
trap 'rm -rf "$w"' EXIT
mkdir -p "$w/etc" "$w/bucket/bootstrap/cloud" "$w/bucket/stack" "$w/bucket/hosts"
cat >"$w/etc/cloud.sh" <<EOF
online() { :; }
cloud_tools() { :; }
blob_get() { cp "$w/bucket/\$1" "\$2"; }
EOF
cp "$w/etc/cloud.sh" "$w/bucket/bootstrap/cloud/test.sh"
cp "$here/sync.sh" "$w/bucket/bootstrap/sync.sh"
cp "$here/sync.sh" "$w/opengeni-sync"
for role in opengeni-vm sandbox-host; do
  cat >"$w/bucket/bootstrap/$role.sh" <<EOF
[ -e "$w/fail-$role" ] && exit 3
echo "$role \${SETTING:-} \${REFRESH:-apply}" >>"$w/runs"
EOF
done
echo "export CLOUD=test CONFIG='stack/vm.env bootstrap/opengeni-vm.sh,hosts/vm.env bootstrap/sandbox-host.sh'" >"$w/etc/settings.env"
echo "export SETTING=a" >"$w/bucket/stack/vm.env"
echo "export SETTING=b" >"$w/bucket/hosts/vm.env"
sync() {
  OPENGENI_SELF=$w/opengeni-sync OPENGENI_ETC=$w/etc OPENGENI_RUN=$w OPENGENI_LOG=$w/log \
    bash "$w/opengeni-sync"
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

# A new runner and adapter in the bucket replace the machine's, and the run
# starts again with them: the roles still run once.
echo "adapter_version() { echo 2; }" >>"$w/bucket/bootstrap/cloud/test.sh"
{ head -1 "$here/sync.sh"; echo 'echo ran >>"$OPENGENI_RUN/new-runner"'; tail -n +2 "$here/sync.sh"; } >"$w/bucket/bootstrap/sync.sh"
sync || fail "sync with a new runner and adapter"
cmp -s "$w/etc/cloud.sh" "$w/bucket/bootstrap/cloud/test.sh" || fail "the new adapter is installed"
cmp -s "$w/opengeni-sync" "$w/bucket/bootstrap/sync.sh" || fail "the new runner is installed"
# systemd runs the runner itself, so it needs its own interpreter line.
[ "$(head -1 "$w/opengeni-sync")" = '#!/bin/bash' ] || fail "the installed runner starts with #!/bin/bash"
[ "$(cat "$w/new-runner" 2>/dev/null)" = ran ] || fail "the run starts again, once, with the new runner"
[ "$(runs)" = "opengeni-vm d 1 sandbox-host e 1" ] || fail "the roles run once after the restart"
rm "$w/bucket/bootstrap/sync.sh"
sync || fail "a missing runner in the bucket keeps the machine's"
[ "$(runs)" = "opengeni-vm d 1 sandbox-host e 1" ] || fail "the roles still run without the bucket's runner"
echo "bootstrap tests passed"
