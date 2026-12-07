# A compute sandbox host, as root from the sync timer (after the variables
# above): fetches the bundle, takes the first certificate the stack (or the
# operator) put in its secret, and installs the host agent on its state
# volume. Idempotent; a new bundle is installed in place and running
# sandboxes keep running.
set -euo pipefail
# Nothing to refresh on a host.
[ -z "${REFRESH:-}" ] || exit 0
# One run at a time: a second run waits for the first.
exec 9>/run/compute-host-init.lock
flock 9
export HOME=/root
exec >>/var/log/compute-host-init.log 2>&1
log() { printf '[host %s] %s\n' "$(date -u +%T)" "$*"; }
mark() { echo "$1 $(date +%s)" >>/var/log/opengeni-init.times; }
mark start

# Cloud hooks (AWS). A file /etc/opengeni/hooks.sh may replace them.
imds() {
  local token
  token=$(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)
  curl -fsS -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/meta-data/$1"
}
private_ip() { imds local-ipv4; }
zone() { imds placement/availability-zone; }
online() { curl -sS -o /dev/null --max-time 5 "https://s3.$REGION.amazonaws.com"; }
fetch_bundle() { aws s3 cp --only-show-errors --region "$REGION" "$BUNDLE_URL" "$1"; }
secret_get() { aws secretsmanager get-secret-value --region "$REGION" --secret-id "$1" --query SecretString --output text; }
cloud_tools() { command -v aws >/dev/null || snap install aws-cli --classic >/dev/null; }
store_env() { printf 'AWS_REGION=%s\nAWS_DEFAULT_REGION=%s\n' "$REGION" "$REGION"; }
[ -f /etc/opengeni/hooks.sh ] && . /etc/opengeni/hooks.sh

# The public address is attached just after launch; until then there is no
# way out.
for _ in $(seq 60); do online 2>/dev/null && break; sleep 5; done
apt-get install -y -qq jq >/dev/null 2>&1 || { apt-get update -qq && apt-get install -y -qq jq >/dev/null; }
cloud_tools
[ -c /dev/kvm ] || { log "no /dev/kvm: launch the instance with nested virtualization"; exit 1; }

log bundle
bundle=/opt/compute-bundle/$BUNDLE_SHA256
if [ ! -x "$bundle/install.sh" ]; then
  w=$(mktemp -d)
  fetch_bundle "$w/bundle.tar.gz"
  echo "$BUNDLE_SHA256  $w/bundle.tar.gz" | sha256sum -c --quiet -
  mkdir -p "$bundle.part" && tar -xzf "$w/bundle.tar.gz" -C "$bundle.part" --strip-components=1
  (cd "$bundle.part" && sha256sum -c --quiet --strict SHA256SUMS)
  rm -rf "$w" "$bundle" && mv "$bundle.part" "$bundle"
fi
mark bundle

# Behind the stack, the agent link is served on the stack's public name;
# reach it privately.
if [ -n "$APP_HOST" ]; then
  grep -q " $APP_HOST\$" /etc/hosts || echo "$STACK_IP $APP_HOST" >>/etc/hosts
fi

etc=/etc/compute
install -d -m 700 "$etc"
if [ ! -L "$etc/certificate" ]; then
  log "waiting for the first certificate"
  # A valid one (at least an hour left): the stack re-issues an expired one
  # within 5 minutes; with existing_control the operator does (README).
  valid() { jq -er .cert <<<"$1" 2>/dev/null | openssl x509 -noout -checkend 3600 >/dev/null 2>&1; }
  said=""
  for _ in $(seq 360); do
    handoff=$(secret_get "$CERT_SECRET" 2>/dev/null || true)
    valid "$handoff" && break
    if [ -z "$said" ] && jq -e .cert >/dev/null 2>&1 <<<"$handoff"; then
      log "the certificate in $CERT_SECRET has expired or expires within an hour; waiting for a new one"
      said=1
    fi
    sleep 5
  done
  valid "$handoff" || { log "no valid certificate in $CERT_SECRET after 30 minutes"; exit 1; }
  (umask 077 && install -d -m 700 "$etc/request" &&
    jq -r .key <<<"$handoff" >"$etc/request/host.key" &&
    jq -r .cert <<<"$handoff" >"$etc/request/host.pem" &&
    jq -r .ca <<<"$handoff" >"$etc/authority.pem.new")
fi
mark certificate

# The state volume: the one disk that is neither the boot disk nor in use.
root_disk=$(lsblk -no PKNAME "$(findmnt -no SOURCE /)" | head -1)
state=""
if [ ! -s "$etc/state-volume.uuid" ]; then
  for d in $(lsblk -dpno NAME,TYPE | awk '$2 == "disk" {print $1}'); do
    [ "$(basename "$d")" = "$root_disk" ] && continue
    [ -n "$(lsblk -no MOUNTPOINTS "$d" | tr -d '[:space:]')" ] && continue
    state=$d
  done
  [ -n "$state" ] || { log "no free disk for the state volume"; exit 1; }
fi

address=$(private_ip)
[ "$ADVERTISE" = public ] && address=$PUBLIC_IP
huge=$(($(awk '/MemTotal/ {print $2}' /proc/meminfo) * HUGE_PCT / 100 / 2048))
args="--memory-profile nested"
[ -n "$PUBLIC_IP" ] && args="$args --block $PUBLIC_IP/32"
umask 077
cat >"$etc/host.env.new" <<EOF
COMPUTE_CONTROL=$CONTROL_URL
COMPUTE_NAME=$HOST_NAME
COMPUTE_ADDRESS=$address:7443
COMPUTE_ZONE=$(zone)
COMPUTE_STORE=$ARCHIVE
COMPUTE_BASE_IMAGE_REF=$BASE_IMAGE
COMPUTE_HUGE_PAGES=$huge
COMPUTE_HOST_ARGS="$args"
$(store_env)
EOF
log "installing $(cat "$bundle/VERSION" 2>/dev/null) as $HOST_NAME"
authority=()
[ -s "$etc/authority.pem.new" ] && authority=(--authority "$etc/authority.pem.new")
"$bundle/install.sh" --config "$etc/host.env.new" "${authority[@]}" ${state:+--state-device "$state"}
mark installed
log "installed; the agent connects to $CONTROL_URL"
