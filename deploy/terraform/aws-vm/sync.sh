# Every machine's bootstrap and sync (after REGION, BUCKET and CONFIG above:
# CONFIG names the bucket keys of the machine's environment file and its
# install script). From cloud-init it installs itself with a timer. Each run
# fetches both and, when either changed, runs the install again in place:
# settings, images and host bundles change without replacing the machine,
# and a host's sandboxes keep running while its agent is upgraded. When
# nothing changed the script runs with REFRESH=1 (the stack then refreshes
# the hosts' first certificates; a host does nothing).
set -euo pipefail
self=/usr/local/sbin/opengeni-sync
if [ "$0" != "$self" ]; then
  install -m 0755 "$0" "$self"
  cat >/etc/systemd/system/opengeni-sync.service <<EOF
[Unit]
Description=Apply this machine's Opengeni configuration
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$self
TimeoutStartSec=2h
EOF
  cat >/etc/systemd/system/opengeni-sync.timer <<EOF
[Unit]
Description=Apply this machine's Opengeni configuration every 5 minutes

[Timer]
OnBootSec=1min
OnUnitInactiveSec=5min

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now opengeni-sync.timer
  systemctl start --no-block opengeni-sync.service
  exit 0
fi

exec 8>/run/opengeni-sync.lock
flock -n 8 || exit 0
exec >>/var/log/opengeni-sync.log 2>&1
online() { curl -sS -o /dev/null --max-time 5 "https://s3.$REGION.amazonaws.com"; }
[ -f /etc/opengeni/hooks.sh ] && . /etc/opengeni/hooks.sh
# The public address is attached just after launch; until then there is no
# way out.
for _ in $(seq 60); do online 2>/dev/null && break; sleep 5; done
command -v aws >/dev/null || snap install aws-cli --classic >/dev/null

read -r env_key script_key <<<"$CONFIG"
d=/etc/opengeni/sync
install -d -m 700 "$d"
aws s3 cp --only-show-errors --region "$REGION" "s3://$BUCKET/$env_key" "$d/env.new"
aws s3 cp --only-show-errors --region "$REGION" "s3://$BUCKET/$script_key" "$d/script.new"
sum=$(cat "$d/env.new" "$d/script.new" | sha256sum | cut -d' ' -f1)
if [ "$sum" != "$(cat "$d/applied" 2>/dev/null)" ] || [ ! -s "$d/run.sh" ]; then
  printf '[sync %s] applying configuration %s\n' "$(date -u +%T)" "${sum:0:12}"
  { echo '#!/bin/bash'; cat "$d/env.new" "$d/script.new"; } >"$d/run.sh.new"
  mv "$d/run.sh.new" "$d/run.sh"
  bash "$d/run.sh"
  echo "$sum" >"$d/applied"
  printf '[sync %s] applied %s\n' "$(date -u +%T)" "${sum:0:12}"
else
  REFRESH=1 bash "$d/run.sh"
fi
