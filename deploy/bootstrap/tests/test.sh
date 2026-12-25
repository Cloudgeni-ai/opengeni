#!/usr/bin/env bash
# Checks of the machine scripts that need no cloud: every adapter defines
# exactly the contract, and sync.sh applies each role on its own.
#   bash deploy/bootstrap/tests/test.sh
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }

# Only after the one-shot installer has finished, deliver a replacement
# for an expired pair to the host's existing atomic publisher.
(
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT
  cd "$scratch"
  sed 's|/etc/compute|etc|g' "$here/../../compute/crates/compute-control/src/group/managed/renew.sh" > renew.sh
  mkdir etc
  echo host > host.name
  openssl req -x509 -newkey ed25519 -nodes -subj /CN=host -days 1 -keyout host.key -out cert.pem 2>/dev/null
  cp cert.pem etc/ca.pem
  systemctl() { echo "$*" >> actions; }
  . ./renew.sh
  test ! -e actions
  touch installed
  cp cert.pem etc/host.pem
  . ./renew.sh
  test ! -e actions
  rm etc/host.pem
  . ./renew.sh
  cmp host.key etc/request/host.key
  cmp cert.pem etc/request/host.pem
  test "$(cat actions)" = 'start compute-host-certificate.service
start compute-host.service'
)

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
# azure-vm's host settings: the WireServer BLOCK line, then HOST_ARGS.
[ "$(PUBLIC_IP='' BLOCK='' HOST_ARGS='' bash -c '. /dev/stdin; '"$(declare -f host_args)"'; host_args' <<<"export BLOCK='168.63.129.16/32'
export HOST_ARGS='--reach llm.internal.example.com:443 --reach 10.0.5.4:5432'")" = " --block 168.63.129.16/32 --reach llm.internal.example.com:443 --reach 10.0.5.4:5432" ] ||
  fail "host_args blocks BLOCK's ranges and then passes HOST_ARGS on from one settings file"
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
# Settings whose install fails, then the earlier settings again: they are
# installed again, because the failed install may have written its own.
touch "$w/fail-sandbox-host"
echo "export SETTING=f" >"$w/bucket/hosts/vm.env"
if sync; then fail "settings whose install fails fail the sync"; fi
runs >/dev/null
rm "$w/fail-sandbox-host"
echo "export SETTING=e" >"$w/bucket/hosts/vm.env"
sync || fail "sync after going back to the earlier settings"
[ "$(runs)" = "opengeni-vm d 1 sandbox-host e apply" ] || fail "going back to the earlier settings after a failed install applies them again"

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

# opengeni-vm.sh's upgrade step after one that failed or was cut off: it never
# rolls back, and stops rather than install a version older than the database.
if command -v jq >/dev/null; then
  for f in known_migrations applied_migrations clear_interrupted_upgrade; do
    eval "$(sed -n "/^$f() {/,/^}/p" "$here/opengeni-vm.sh")"
  done
  upgrade_step=$(sed -n '/^profile+=(/,/^rm -f "\$upgrading"/p' "$here/opengeni-vm.sh" | sed 1d)
  [[ $upgrade_step == *"helm upgrade --install"*'rm -f "$upgrading"' ]] || fail "the upgrade step is not where the test looks for it"
  # Two versions: the new one added 0002_b.sql.
  versions=$w
  for ref in old new; do
    mkdir -p "$w/src-$ref/repo/packages/db/drizzle" "$w/src-$ref/repo/packages/db/src"
    echo 'export const squashed = ["0000_a.sql"];' >"$w/src-$ref/repo/packages/db/src/history.ts"
    touch "$w/src-$ref/repo/packages/db/drizzle/0001_base.sql"
  done
  touch "$w/src-new/repo/packages/db/drizzle/0002_b.sql"
  # To stdout, as in the script.
  eval "$(grep '^log() ' "$here/opengeni-vm.sh")"
  sleep() { :; }
  curl() { tar -cz -C "$versions/src-${2##*/}" repo; }
  helm() {
    case "$1" in
      history) [ -s "$w/history" ] || { echo 'Error: release: not found' >&2; return 1; }; cat "$w/history" ;;
      status) jq '{info: {status: last.status}}' "$w/history" ;;
      upgrade) echo "upgrade $OPENGENI_REF" >>"$w/calls"; [ ! -e "$w/cut" ] ;;
      *) echo "$1" >>"$w/calls" ;;
    esac
  }
  k() {
    case "$*" in
      "rollout status statefulset/"*) [ ! -e "$w/no-database" ] ;;
      "rollout status"*) [ ! -e "$w/crashing" ] ;;
      "get deploy"*) echo deployment.apps/og-opengeni-api ;;
      "get pvc data-og-opengeni-postgres-0 "*) [ -e "$w/no-volume" ] || echo persistentvolumeclaim/data ;;
      *pg_try_advisory_lock*)
        # The first migration still commits while the lock is held.
        [ ! -e "$w/held" ] || { echo f; return; }
        [ -e "$w/committing" ] || { echo t; return; }
        echo f; cat "$w/committing" >>"$w/applied"; rm "$w/committing" ;;
      *to_regclass*) echo schema_migrations ;;
      *"SELECT name"*) cat "$w/applied" ;;
      delete*) echo "delete $2" >>"$w/calls" ;;
      *) fail "unexpected kubectl $*" ;;
    esac
  }
  # upgrade_after "<release statuses>" "<applied migrations>" <marker> <version> [image tag]:
  # what the step did, or "stopped" and what it did before that.
  upgrade_after() {
    : >"$w/calls"; : >"$w/upgrade.log"
    jq -nc '$ARGS.positional | map({status: .})' --args $1 >"$w/history"
    [ -n "$1" ] || : >"$w/history"
    printf '%s\n' $2 >"$w/applied"
    rm -f "$w/upgrading"
    [ -z "$3" ] || echo "$3" >"$w/upgrading"
    local rc=0
    # Not in a condition: bash would ignore set -e in the step.
    set +e
    (
      set -e
      release=og full=og-opengeni ns=opengeni chart=chart profile=() rotated="" upgrading=$w/upgrading
      OPENGENI_REF=$4 OG_TAG=${5:-canary-$4}
      eval "$upgrade_step"
    ) >"$w/upgrade.log" 2>&1
    rc=$?
    set -e
    [ "$rc" = 0 ] || echo stopped
    cat "$w/calls"
  }
  before="0000_a.sql 0001_base.sql" after="0000_a.sql 0001_base.sql 0002_b.sql"
  is() { [ "$(xargs <<<"$2")" = "$3" ] || fail "$1: did [$(xargs <<<"$2")], want [$3]"; }
  is "a normal upgrade" "$(upgrade_after deployed "$before" "" new)" "upgrade new"
  [ ! -e "$w/upgrading" ] || fail "a finished upgrade leaves no marker"
  is "a first install" "$(upgrade_after "" "" "" new)" "upgrade new"
  touch "$w/no-volume"
  is "an interrupted first install without a database" "$(upgrade_after pending-install "" "" new)" "uninstall upgrade new"
  rm "$w/no-volume"
  is "an interrupted first install" \
    "$(upgrade_after pending-install "$after" "new canary-new" new)" "uninstall upgrade new"
  for statuses in pending-install failed "failed pending-upgrade"; do
    is "the old version after a first install ($statuses) that never finished" \
      "$(upgrade_after "$statuses" "$after" "new canary-new" old)" "stopped delete job"
  done
  is "an interrupted upgrade is finished" \
    "$(upgrade_after "deployed pending-upgrade" "$after" "new canary-new" new)" "delete secret upgrade new"
  is "an interrupted upgrade from before the marker existed is finished" \
    "$(upgrade_after "deployed pending-upgrade" "$after" "" new)" "delete job delete secret upgrade new"
  is "an interrupted rollback is finished" \
    "$(upgrade_after "superseded deployed pending-rollback" "$before" "" new)" "delete job delete secret upgrade new"
  for status in pending-upgrade failed; do
    is "the old version after a $status one that changed the database" \
      "$(upgrade_after "deployed $status" "$after" "new canary-new" old)" "stopped delete job"
    grep -qF "opengeni_ref" "$w/upgrade.log" && grep -qF 0002_b.sql "$w/upgrade.log" ||
      fail "the stop says what to do: $(cat "$w/upgrade.log")"
    grep -qF "to new canary-new or a newer version" "$w/upgrade.log" || fail "the stop names the unfinished version"
    [ "$(cat "$w/upgrading")" = "new canary-new" ] || fail "a stop keeps the marker"
  done
  # Helm's pending record was cleared, and the finishing run was cut off too.
  is "the old version after a cleared record" \
    "$(upgrade_after deployed "$after" "new canary-new" old)" "stopped delete job"
  is "the old version after a failed one that changed nothing" \
    "$(upgrade_after "deployed failed" "$before" "new canary-new" old)" "delete job upgrade old"
  # The image, not opengeni_ref, brings the migrations.
  old_commit=00000000000000000000000000000000000000aa new_commit=00000000000000000000000000000000000000bb
  ln -s src-old "$w/src-$old_commit" && ln -s src-new "$w/src-$new_commit"
  is "only the image set back to the old version" \
    "$(upgrade_after "deployed failed" "$after" "new canary-new" new "canary-sha-$old_commit")" "stopped delete job"
  is "an image that knows the database's migrations" \
    "$(upgrade_after "deployed failed" "$after" "new canary-new" new "canary-sha-$new_commit")" "delete job upgrade new"
  touch "$w/no-database"
  is "the old version while the database doesn't answer" \
    "$(upgrade_after "deployed failed" "$before" "new canary-new" old)" "stopped delete job"
  grep -qF "to new canary-new and apply" "$w/upgrade.log" || fail "the stop names the version that needs no check"
  grep -qF "describe pod og-opengeni-postgres-0" "$w/upgrade.log" || fail "the stop says where to look"
  is "a newer version the operator vouched for (deploy/README.md) while the database doesn't answer" \
    "$(upgrade_after "deployed failed" "$after" "newer canary-newer" newer)" "upgrade newer"
  rm "$w/no-database"
  echo 0002_b.sql >"$w/committing"
  is "the old version while a migration still commits" \
    "$(upgrade_after "deployed failed" "$before" "new canary-new" old)" "stopped delete job"
  touch "$w/held"
  is "the old version while a database upgrade keeps running" \
    "$(upgrade_after "deployed failed" "$before" "new canary-new" old)" "stopped delete job"
  grep -qF "a database upgrade is still running" "$w/upgrade.log" || fail "the log says what the run waited for"
  rm "$w/held"
  touch "$w/crashing"
  is "a version whose pods don't start" "$(upgrade_after deployed "$before" "" new)" "stopped upgrade new"
  [ "$(cat "$w/upgrading")" = "new canary-new" ] || fail "pods that don't start leave the marker"
  rm "$w/crashing"
  touch "$w/cut"
  is "a failing upgrade" "$(upgrade_after deployed "$before" "" new)" "stopped upgrade new"
  [ "$(cat "$w/upgrading")" = "new canary-new" ] || fail "a failed upgrade leaves the marker"
  rm "$w/cut"
  unset -f curl helm k log sleep
fi

# The stack's chart values, rendered with the chart as opengeni-vm.sh
# installs it.
if command -v helm >/dev/null && command -v jq >/dev/null; then
  eval "$(sed -n '/^stack_values() {/,/^}/p' "$here/opengeni-vm.sh")"
  cloud_env() { echo '{}'; }
  app=opengeni.example.com relay=relay.example.com files=files.example.com nats=nats.example.com
  OPENGENI_REF=0123456789abcdef0123456789abcdef01234567
  OG_TAG=canary CC_TAG=sha-test ARCHIVE=gs://bucket/fleet STACK_IP=10.0.0.2 HOSTS_PORT=30843
  SANDBOX_IMAGE=ghcr.io/cloudgeni-ai/opengeni-sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa DESKTOP_IMAGE=ghcr.io/cloudgeni-ai/opengeni-desktop@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa MODEL_URL="" MODEL_NAME="" BEDROCK_REGION=""
  BEDROCK_MODEL="" BEDROCK_MODELS="" AGENT_ROLES="" runtime_sum=0 ADMIN_EMAIL=admin@example.com
  chart=$here/../helm/opengeni
  stack_values >"$w/values.json" || fail "stack_values"
  helm template og "$chart" -n opengeni -f "$chart/values.single-node.example.yaml" \
    -f "$chart/values.self-host.yaml" -f "$w/values.json" >"$w/rendered.yaml" ||
    fail "the chart renders with the stack's values"
  has() { grep -qF -- "$1" "$w/rendered.yaml"; }
  [ "$(grep -c max_connections= "$w/rendered.yaml")" = 1 ] && has 'max_connections=300' ||
    fail "PostgreSQL gets max_connections once"
  has 'OPENGENI_PRODUCT_ACCESS_MODE: "managed"' || fail "people have accounts"
  has 'OPENGENI_ALLOWED_USER_EMAILS: "admin@example.com"' || fail "only ADMIN_EMAIL may sign up"
  has "OPENGENI_DEPLOYMENT_REVISION: \"$OPENGENI_REF\"" || fail "the app reports the installed commit"
  has 'OPENGENI_PUBLIC_BASE_URL: "https://opengeni.example.com"' || fail "the stack's address is the public one"
  has 'OPENGENI_API_TRUSTED_PROXY_HOPS: "1"' || fail "the API trusts Caddy's X-Forwarded-For"
  has 'OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED: "false"' ||
    fail "Slack can't reach the stack, so no Create Slack app"
  has 'OPENGENI_AUTH_REQUIRED: "true"' && fail "accounts need no access key"
  has 'kind: Ingress' && fail "Caddy, not an Ingress, is the TLS front"
  has 'generate-secrets' && fail "the stack, not the chart, makes the Secrets"
  [ "$(grep -c 'type: NodePort' "$w/rendered.yaml")" = 1 ] && has 'nodePort: 30843' ||
    fail "only the hosts' port is published on the machine"
  has 'OPENGENI_ALLOWED_USER_EMAIL_DOMAINS' && fail "no domain sign-up unless asked for"
  has 'OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID' && fail "no Microsoft sign-in unless asked for"
  # Sign-up by company domain, and only with Microsoft.
  ALLOWED_EMAIL_DOMAINS=example.com,example.org MICROSOFT_CLIENT_ID=00000000-0000-0000-0000-000000000001
  MICROSOFT_TENANT_ID=00000000-0000-0000-0000-000000000002 MICROSOFT_SIGNUP_ONLY=true
  stack_values >"$w/values.json" || fail "stack_values with Microsoft"
  helm template og "$chart" -n opengeni -f "$chart/values.single-node.example.yaml" \
    -f "$chart/values.self-host.yaml" -f "$w/values.json" >"$w/rendered.yaml" ||
    fail "the chart renders with domain and Microsoft sign-up"
  has 'OPENGENI_ALLOWED_USER_EMAILS: "admin@example.com"' || fail "ADMIN_EMAIL stays listed"
  has 'OPENGENI_ALLOWED_USER_EMAIL_DOMAINS: "example.com,example.org"' || fail "domains reach the app"
  has 'OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID: "00000000-0000-0000-0000-000000000001"' &&
    has 'OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID: "00000000-0000-0000-0000-000000000002"' &&
    has 'OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY: "true"' || fail "Microsoft settings reach the app"
fi

# The setup code the stack accepts from its secret: what the app accepts
# (16+ characters after trimming), narrowed to printable ASCII without spaces.
eval "$(sed -n -e '/^trim()/p' -e '/^valid_setup_code() {/,/^}/p' "$here/opengeni-vm.sh")"
[ "$(printf ' \tcode-1234567890abc \r\n' | trim)" = "code-1234567890abc" ] || fail "trim keeps only the code"
for ok in 0123456789abcdef01234567 'aB3!_-~+/=.:@#%^&*'; do
  valid_setup_code "$ok" || fail "setup code [$ok] is refused"
done
for bad in '' abcdefghijklmno "abcdefghijklmno$(printf '\302\240')" 'abcdefgh ijklmnop' \
  "$(printf 'abcdefghijklmnopq\nx')" "$(printf '\303\261')bcdefghijklmnopq"; do
  valid_setup_code "$bad" && fail "setup code [$bad] is accepted"
done
echo "bootstrap tests passed"
