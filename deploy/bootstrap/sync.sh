#!/bin/bash
# Every machine's bootstrap and sync, on every cloud. It needs
# /etc/opengeni/settings.env (BUCKET, CLOUD, the adapter's own settings such
# as REGION, and CONFIG) and /etc/opengeni/cloud.sh (the cloud adapter,
# cloud/$CLOUD.sh). CONFIG lists the machine's roles, comma-separated, each as
# the bucket keys of its environment file and its install script: one role
# (opengeni-vm.sh or sandbox-host.sh) on most machines, both on a single
# machine that runs Opengeni and its sandboxes.
# From cloud-init it installs itself with a timer. Each run fetches every
# role's two files and, when either changed, runs that install again in
# place: settings, images and host bundles change without replacing the
# machine, and a host's sandboxes keep running while its agent is upgraded.
# When nothing changed the install runs with REFRESH=1 (the Opengeni VM then
# refreshes the hosts' first certificates; a host does nothing). Roles run
# one after another, in CONFIG's order. This runner and the adapter come
# from the bucket too (bootstrap/sync.sh, bootstrap/cloud/$CLOUD.sh), so
# they change with the role scripts.
set -euo pipefail
# Fixed on a machine; tests/test.sh points them at a scratch directory.
self=${OPENGENI_SELF:-/usr/local/sbin/opengeni-sync}
etc=${OPENGENI_ETC:-/etc/opengeni} run=${OPENGENI_RUN:-/run} log=${OPENGENI_LOG:-/var/log/opengeni-sync.log}
. "$etc/settings.env"
if [ "$0" != "$self" ]; then
  install -m 0755 "$0" "$self"
  cat >/etc/systemd/system/opengeni-sync.service <<EOF
[Unit]
Description=Apply this machine's Opengeni configuration
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/bin/bash $self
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

exec 8>"$run/opengeni-sync.lock"
flock -n 8 || exit 0
exec >>"$log" 2>&1
. "$etc/cloud.sh"
# A public address may be attached just after launch; until then there is
# no way out.
for _ in $(seq 60); do online 2>/dev/null && break; sleep 5; done
cloud_tools

# A changed runner or adapter is installed, and the run starts again with it.
if blob_get bootstrap/sync.sh "$run/opengeni-sync.new" && blob_get "bootstrap/cloud/$CLOUD.sh" "$run/opengeni-cloud.new"; then
  fresh=""
  cmp -s "$run/opengeni-cloud.new" "$etc/cloud.sh" || { install -m 0644 "$run/opengeni-cloud.new" "$etc/cloud.sh"; fresh=1; }
  cmp -s "$run/opengeni-sync.new" "$self" || { install -m 0755 "$run/opengeni-sync.new" "$self"; fresh=1; }
  rm -f "$run/opengeni-sync.new" "$run/opengeni-cloud.new"
  if [ -n "$fresh" ]; then
    printf '[sync %s] updated the runner or the adapter; starting again\n' "$(date -u +%T)"
    exec bash "$self"
  fi
else
  printf '[sync %s] cannot fetch the runner and the adapter; keeping these\n' "$(date -u +%T)"
fi

failed=0
IFS=, read -ra roles <<<"$CONFIG"
for role in "${roles[@]}"; do
  read -r env_key script_key <<<"$role"
  d=$etc/sync/$(basename "$script_key" .sh)
  install -d -m 700 "$d"
  if ! blob_get "$env_key" "$d/env.new" || ! blob_get "$script_key" "$d/script.new"; then
    printf '[sync %s] cannot fetch %s\n' "$(date -u +%T)" "$role"
    failed=1
    continue
  fi
  sum=$(cat "$d/env.new" "$d/script.new" | sha256sum | cut -d' ' -f1)
  if [ "$sum" != "$(cat "$d/applied" 2>/dev/null)" ] || [ ! -s "$d/run.sh" ]; then
    printf '[sync %s] applying %s %s\n' "$(date -u +%T)" "$script_key" "${sum:0:12}"
    { echo '#!/bin/bash'; cat "$d/env.new" "$d/script.new"; } >"$d/run.sh.new"
    mv "$d/run.sh.new" "$d/run.sh"
    # Nothing counts as applied until this install succeeds: one that fails
    # may already have written its settings, so going back to the earlier
    # ones has to install them again, not refresh.
    rm -f "$d/applied"
    if bash "$d/run.sh"; then
      echo "$sum" >"$d/applied"
      printf '[sync %s] applied %s %s\n' "$(date -u +%T)" "$script_key" "${sum:0:12}"
    else
      printf '[sync %s] %s failed; the next run tries again\n' "$(date -u +%T)" "$script_key"
      failed=1
    fi
  else
    REFRESH=1 bash "$d/run.sh" || failed=1
  fi
done
exit "$failed"
