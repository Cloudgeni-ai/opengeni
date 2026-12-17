# A compute sandbox host, on any cloud, as root from the sync timer (after
# the variables above, from templates/sandbox-host.env.tftpl, and with the
# cloud adapter at /etc/opengeni/cloud.sh): fetches the bundle, takes the
# first certificate the Opengeni VM (or the operator) put in its secret, and
# installs the host agent on its state volume. Idempotent; a new bundle is
# installed in place and running sandboxes keep running. It may share its
# machine with the Opengeni VM.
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
. /etc/opengeni/cloud.sh

# A public address may be attached just after launch; until then there is
# no way out.
for _ in $(seq 60); do online 2>/dev/null && break; sleep 5; done
apt() { apt-get -o DPkg::Lock::Timeout=600 "$@"; }
apt install -y -qq jq >/dev/null 2>&1 || { apt update -qq && apt install -y -qq jq >/dev/null; }
cloud_tools
[ -c /dev/kvm ] || { log "no /dev/kvm: launch the instance with nested virtualization"; exit 1; }

log bundle
bundle=/opt/compute-bundle/$BUNDLE_SHA256
if [ ! -x "$bundle/install.sh" ]; then
  w=$(mktemp -d)
  blob_get "$BUNDLE_KEY" "$w/bundle.tar.gz"
  echo "$BUNDLE_SHA256  $w/bundle.tar.gz" | sha256sum -c --quiet -
  mkdir -p "$bundle.part" && tar -xzf "$w/bundle.tar.gz" -C "$bundle.part" --strip-components=1
  (cd "$bundle.part" && sha256sum -c --quiet --strict SHA256SUMS)
  rm -rf "$w" "$bundle" && mv "$bundle.part" "$bundle"
fi
mark bundle

# Behind an Opengeni VM, the agent link is served on its public name; reach
# it privately.
if [ -n "$APP_HOST" ]; then
  grep -q " $APP_HOST\$" /etc/hosts || echo "$STACK_IP $APP_HOST" >>/etc/hosts
fi

etc=/etc/compute
install -d -m 700 "$etc"
if [ -n "${MANAGED_GROUP:-}" ]; then
  enroll=/var/lib/opengeni-enroll
  for _ in $(seq 360); do
    [ ! -s "$enroll/cert.pem" ] || break
    sleep 5
  done
  HOST_NAME=$(cat "$enroll/host.name")
  if [ ! -L "$etc/certificate" ]; then
    openssl verify -CAfile "$enroll/ca.pem" -verify_hostname "$HOST_NAME" "$enroll/cert.pem"
    install -d -m 700 "$etc/request"
    install -m 600 "$enroll/host.key" "$etc/request/host.key"
    install -m 600 "$enroll/cert.pem" "$etc/request/host.pem"
    install -m 600 "$enroll/ca.pem" "$etc/authority.pem.new"
  fi
elif [ ! -L "$etc/certificate" ]; then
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

# The state volume, on the first install: the data disk the adapter names,
# which some clouds attach a little after the first boot.
state=""
if [ ! -s "$etc/state-volume.uuid" ]; then
  for _ in $(seq 24); do
    state=$(state_disk)
    [ -z "$state" ] || break
    sleep 5
  done
  [ -n "$state" ] || { log "no data disk for the state volume after 2 minutes"; exit 1; }
  [ -z "$(lsblk -no MOUNTPOINTS "$state" | tr -d '[:space:]')" ] || { log "$state is in use; not formatting it"; exit 1; }
fi

address=$(private_ip)
[ "$ADVERTISE" = public ] && address=$PUBLIC_IP
huge=$(($(awk '/MemTotal/ {print $2}' /proc/meminfo) * HUGE_PCT / 100 / 2048))
# What guests may not reach beyond the host's built-in blocks: its own
# public address, and the ranges the cloud's root adds (BLOCK,
# space-separated), such as Azure's public WireServer address. Then the
# root's further serve flags (HOST_ARGS), such as --reach for a private
# destination guests need. tests/test.sh runs it.
host_args() {
  [ -z "${PUBLIC_IP:-}" ] || printf ' --block %s/32' "$PUBLIC_IP"
  for range in ${BLOCK:-}; do printf ' --block %s' "$range"; done
  [ -z "${HOST_ARGS:-}" ] || printf ' %s' "$HOST_ARGS"
}
args="--memory-profile nested$(host_args)"
# Sharing the machine with Opengeni: the sandboxes' share is the huge pages.
machine=dedicated
share=""
if [ -n "${SHARED:-}" ]; then machine=shared share=$((huge * 2)); fi
umask 077
cat >"$etc/host.env.new" <<EOF
COMPUTE_CONTROL=$CONTROL_URL
COMPUTE_NAME=$HOST_NAME
COMPUTE_ADDRESS=$address:7443
COMPUTE_ZONE=$(zone)
COMPUTE_STORE=$ARCHIVE
COMPUTE_BASE_IMAGE_REF=$BASE_IMAGE
COMPUTE_HUGE_PAGES=$huge
COMPUTE_MACHINE=$machine
COMPUTE_MEMORY_TOTAL_MIB=$share
COMPUTE_HOST_ARGS="$args"
$(cloud_env | jq -r 'to_entries[] | "\(.key)=\(.value)"')
EOF

# Docker's FORWARD chain drops by default, and a packet passes only if
# every chain accepts it: on a machine that runs Docker, let the sandboxes'
# links through, at every boot (compute/docs/operations.md).
if systemctl cat docker.service >/dev/null 2>&1; then
  umask 022
  cat >/usr/local/sbin/opengeni-docker-user <<'EOF'
#!/bin/sh
iptables -nL DOCKER-USER >/dev/null 2>&1 || exit 0
for rule in "-i ogc+" "-o ogc+ -m conntrack --ctstate RELATED,ESTABLISHED"; do
  iptables -C DOCKER-USER $rule -j ACCEPT 2>/dev/null || iptables -I DOCKER-USER $rule -j ACCEPT
done
EOF
  chmod 755 /usr/local/sbin/opengeni-docker-user
  cat >/etc/systemd/system/opengeni-docker-user.service <<'EOF'
[Unit]
Description=Let compute sandboxes through Docker's forward chain
After=docker.service
PartOf=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/opengeni-docker-user

[Install]
WantedBy=multi-user.target docker.service
EOF
  systemctl daemon-reload
  systemctl enable --now opengeni-docker-user.service
  umask 077
fi

log "installing $(cat "$bundle/VERSION" 2>/dev/null) as $HOST_NAME"
authority=()
[ -s "$etc/authority.pem.new" ] && authority=(--authority "$etc/authority.pem.new")
"$bundle/install.sh" --config "$etc/host.env.new" "${authority[@]}" ${state:+--state-device "$state"}
mark installed

# Sharing the machine with k3s: the kubelet counts the huge pages only when
# it starts, and until then takes the sandboxes' memory for its pods. So
# k3s starts after the huge pages at every boot, and the first install
# restarts it once (which leaves the pods running).
if [ -n "${SHARED:-}" ]; then
  umask 022
  install -d /etc/systemd/system/k3s.service.d
  printf '[Unit]\nWants=compute-host-setup.service\nAfter=compute-host-setup.service\n' \
    >/etc/systemd/system/k3s.service.d/compute-huge-pages.conf
  systemctl daemon-reload
  umask 077
fi
if [ -n "${SHARED:-}" ] && systemctl is-active -q k3s; then
  pages=$(awk '/HugePages_Total/ {print $2}' /proc/meminfo)
  seen=$(k3s kubectl get nodes -o jsonpath='{.items[0].status.capacity.hugepages-2Mi}' 2>/dev/null) || seen=""
  # A quantity in its canonical form (0, 512Mi, 8Gi) in MiB.
  case $seen in
    *Gi) seen=$((${seen%Gi} * 1024)) ;;
    *Mi) seen=${seen%Mi} ;;
    *Ki) seen=$((${seen%Ki} / 1024)) ;;
    [0-9]*) seen=$((seen / 1048576)) ;;
    *) seen="" ;;
  esac
  if [ "$pages" -gt 0 ] && [ -n "$seen" ] && [ "$seen" -ne $((pages * 2)) ]; then
    log "restarting k3s so the kubelet counts the huge pages"
    systemctl restart k3s
  fi
fi
log "installed; the agent connects to $CONTROL_URL"
