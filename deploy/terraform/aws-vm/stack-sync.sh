# The stack's bootstrap and sync (after REGION and BUCKET above). From
# cloud-init it installs itself with a timer; each run fetches stack.env and
# stack-init.sh from the bucket and, when either changed, runs the install
# again in place. Otherwise it only refreshes the hosts' first certificates.
set -euo pipefail
self=/usr/local/sbin/opengeni-stack-sync
if [ "$0" != "$self" ]; then
  install -m 0755 "$0" "$self"
  cat >/etc/systemd/system/opengeni-stack-sync.service <<EOF
[Unit]
Description=Apply the Opengeni stack configuration
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$self
TimeoutStartSec=2h
EOF
  cat >/etc/systemd/system/opengeni-stack-sync.timer <<EOF
[Unit]
Description=Apply the Opengeni stack configuration every 5 minutes

[Timer]
OnBootSec=1min
OnUnitInactiveSec=5min

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now opengeni-stack-sync.timer
  systemctl start --no-block opengeni-stack-sync.service
  exit 0
fi

exec 8>/run/opengeni-stack-sync.lock
flock -n 8 || exit 0
exec >>/var/log/opengeni-stack-init.log 2>&1
online() { curl -sS -o /dev/null --max-time 5 "https://s3.$REGION.amazonaws.com"; }
[ -f /etc/opengeni/hooks.sh ] && . /etc/opengeni/hooks.sh
# The public address is attached just after launch; until then there is no
# way out.
for _ in $(seq 60); do online 2>/dev/null && break; sleep 5; done
command -v aws >/dev/null || snap install aws-cli --classic >/dev/null

d=/etc/opengeni/stack
install -d -m 700 "$d"
aws s3 cp --only-show-errors --region "$REGION" "s3://$BUCKET/stack/stack.env" "$d/stack.env.new"
aws s3 cp --only-show-errors --region "$REGION" "s3://$BUCKET/stack/stack-init.sh" "$d/stack-init.sh.new"
sum=$(cat "$d/stack.env.new" "$d/stack-init.sh.new" | sha256sum | cut -d' ' -f1)
if [ "$sum" != "$(cat "$d/applied" 2>/dev/null)" ] || [ ! -s "$d/run.sh" ]; then
  printf '[sync %s] applying configuration %s\n' "$(date -u +%T)" "${sum:0:12}"
  cat "$d/stack.env.new" "$d/stack-init.sh.new" >"$d/run.sh.new"
  mv "$d/run.sh.new" "$d/run.sh"
  bash "$d/run.sh"
  echo "$sum" >"$d/applied"
else
  STACK_STEP=certificates bash "$d/run.sh"
fi
