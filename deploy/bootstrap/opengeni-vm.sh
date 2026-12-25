# The Opengeni VM, on any cloud, as root from the sync timer (after the
# variables above, from templates/opengeni-vm.env.tftpl, and with the cloud
# adapter at /etc/opengeni/cloud.sh). Idempotent: run it again to finish an
# interrupted install.
# Steps: tools, the hosts' authority and each host's first certificate,
# k3s, Secrets, the chart (single-node and self-host profiles +
# compute-control), Caddy.
# Sign-in: people have their own accounts; ADMIN_EMAIL may create the first
# one, with the setup code kept in SETUP_CODE_SECRET.
# REFRESH=1 (the sync timer, when nothing changed) only refreshes the hosts'
# first certificates, unless the setup code changed in its secret.
set -euo pipefail
# One run at a time: a second run waits for the first.
exec 9>/run/opengeni-stack-init.lock
flock 9
export HOME=/root DEBIAN_FRONTEND=noninteractive
install -d -m 700 /root/stack
exec >>/var/log/opengeni-stack-init.log 2>&1
log() { printf '[stack %s] %s\n' "$(date -u +%T)" "$*"; }
mark() { echo "$1 $(date +%s)" >>/var/log/opengeni-init.times; }
trim() { sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'; }
# The setup code the app accepts: 16 or more printable ASCII characters, no
# spaces (stricter than the app, so the app never refuses it at startup).
valid_setup_code() {
  local LC_ALL=C
  [[ $1 =~ ^[!-~]{16,}$ ]]
}
# The chart values on stdin with APP_CONFIG (a JSON object of app
# configuration from the deployment's root, such as a model provider that
# signs in with the machine's identity; empty for none) over their config.
# tests/test.sh runs it.
with_app_config() {
  jq -e --argjson c "${APP_CONFIG:-null}" \
    'if ($c // {} | type) == "object" then .config += ($c // {}) else error("APP_CONFIG is not a JSON object") end'
}
# The migrations a commit knows by name, squashed ones included.
known_migrations() {
  local w
  w=$(mktemp -d)
  curl -fsSL "https://codeload.github.com/Cloudgeni-ai/opengeni/tar.gz/$1" |
    tar -xz -C "$w" --strip-components=1 --wildcards '*/packages/db/drizzle/*.sql' '*/packages/db/src/*' &&
    { ls "$w/packages/db/drizzle" && grep -rhoE '[0-9]{4}_[A-Za-z0-9_]+\.sql' "$w/packages/db/src"; } | sort -u ||
    { rm -rf "$w"; return 1; }
  rm -rf "$w"
}
# The migrations in the database, once PostgreSQL answers and no upgrade is
# still running in it; none before the first one ran.
applied_migrations() {
  local table held tries=0
  local psql=(k exec "$full-postgres-0" -c postgres -- psql -U opengeni -d opengeni -AtqX -v ON_ERROR_STOP=1 -c)
  k rollout status "statefulset/$full-postgres" --timeout 5m >&2 || return 1
  # PostgreSQL finishes, and may commit, the statement of a client that is
  # gone. It holds the upgrade lock (UPGRADE_LOCK_KEY in packages/db) until
  # then. Asked again and again, because a waiting query can block that
  # statement.
  while held=$("${psql[@]}" "SELECT pg_try_advisory_lock(727458)") || return 1; [ "$held" != t ]; do
    [ $((tries += 1)) -lt 60 ] || { log "a database upgrade is still running" >&2; return 1; }
    sleep 10
  done
  table=$("${psql[@]}" "SELECT to_regclass('public.schema_migrations')") || return 1
  [ -z "$table" ] || "${psql[@]}" "SELECT name FROM public.schema_migrations" | sort -u
}
# An install or upgrade that failed or was cut off (a reboot, the timeout) may
# already have changed the database, and an older version must not start on it.
# So it is never rolled back: the settings' version is installed over it, and
# if those settings now name a version that doesn't know the database's
# migrations, the run stops. $upgrading names the version being installed.
clear_interrupted_upgrade() {
  local status history volume known applied unknown was runs=$OPENGENI_REF
  if ! history=$(helm history "$release" -n "$ns" -o json 2>&1); then
    [[ $history == *"not found"* ]] || { log "can't read the Helm release: $history"; return 1; }
    history='[]'
  fi
  status=$(jq -r 'last.status // ""' <<<"$history")
  if [ -e "$upgrading" ] || [[ $status =~ ^(failed|pending-.*)$ ]]; then
    was=$(cat "$upgrading" 2>/dev/null) || was=""
    # The volume outlives the release. Without one there is no database yet.
    volume=$(k get pvc "data-$full-postgres-0" --ignore-not-found -o name)
    if [ "$was" != "$OPENGENI_REF $OG_TAG" ] && [ -n "$volume" ]; then
      log "the last install or upgrade did not finish; checking the database before installing $OG_TAG"
      # Helm's migration job outlives Helm. It must not change the database
      # after this check.
      k delete job "$full-migrate" --ignore-not-found --cascade=foreground --timeout=5m
      # The image decides which migrations run, so a tag that names its commit
      # is checked by that commit, even when opengeni_ref names another.
      [[ ! $OG_TAG =~ (^|[^0-9a-f])([0-9a-f]{40})$ ]] || runs=${BASH_REMATCH[2]}
      if ! applied=$(applied_migrations) || ! known=$(known_migrations "$runs"); then
        log "stopped: can't check whether $OG_TAG can use the database. See the error above; the next run tries again. If PostgreSQL doesn't start, look at: sudo kubectl -n $ns describe pod $full-postgres-0.${was:+ To finish the install that was cut off: set opengeni_ref and the image tags to $was and apply.} To install a newer version without this check: deploy/README.md"
        return 1
      fi
      unknown=$(comm -23 <(echo "$applied") <(echo "$known") | sed '/^$/d')
      if [ -n "$unknown" ]; then
        log "stopped: the unfinished install already changed the database, and $OG_TAG ($runs) is older than those changes ($(wc -l <<<"$unknown") it doesn't know, such as $(tail -1 <<<"$unknown")). Set opengeni_ref and the image tags to ${was:-the version of that install} or a newer version and apply, or restore the backup from before it (deploy/README.md)"
        return 1
      fi
    fi
    # Recorded before Helm's record goes: nothing else would show that an
    # install was cut off if this run is cut off too.
    echo "$OPENGENI_REF $OG_TAG" >"$upgrading"
  fi
  if [ "$status" = pending-install ]; then
    log "an interrupted first install; starting it again"
    helm uninstall "$release" -n "$ns" --wait
  elif [[ $status == pending-* ]]; then
    log "an interrupted upgrade; finishing it"
    k delete secret -l "owner=helm,name=$release,status in (pending-upgrade,pending-rollback)"
  fi
}
. /etc/opengeni/cloud.sh

HELM_VERSION=v3.22.1
HELM_SHA256=896cf63684a42a723d61c980369d6e588330927deb13676ca0d85006dd6da0ea
CADDY_VERSION=2.11.7
CADDY_SHA256=727b91701a392de6ebc5027509f548bf39979e5216340d0faed8fa5e69c84f8b
CC_IMAGE=ghcr.io/cloudgeni-ai/opengeni-compute-control:$CC_TAG
ns=opengeni release=og full=og-opengeni
app=opengeni.$DOMAIN relay=relay.$DOMAIN files=files.$DOMAIN nats=nats.$DOMAIN
ha=/root/stack/ha sec=/root/stack/secrets upgrading=/root/stack/upgrading
[ -n "${ADMIN_EMAIL:-}" ] && [ -n "${SETUP_CODE_SECRET:-}" ] || {
  log "the settings have no ADMIN_EMAIL or SETUP_CODE_SECRET: apply the Terraform root again (or wait for the next sync)"
  exit 1
}

# The hosts' authority, made here so its key never leaves this machine, and
# each host's first certificate, handed over in the host's own secret. A
# first certificate lasts 7 days, so it is issued again when it is missing,
# from another authority, or within 2 days of expiry: a host replaced later
# still gets a valid one.
issue_certificates() {
  docker image inspect "$CC_IMAGE" >/dev/null 2>&1 || docker pull -q "$CC_IMAGE" >/dev/null
  install -d -m 700 "$ha"
  [ -s "$ha/a/ca.key" ] || docker run --rm --network none --user 0 -v "$ha:/w" "$CC_IMAGE" new-host-authority --out /w/a >/dev/null
  local pair name secret w
  for pair in $HOST_SECRETS; do
    name=${pair%%=*} secret=${pair#*=}
    w=$(mktemp -d -p "$ha")
    if secret_get "$secret" 2>/dev/null | jq -er .cert >"$w/current.pem" 2>/dev/null &&
      openssl verify -CAfile "$ha/a/ca.crt" "$w/current.pem" >/dev/null 2>&1 &&
      openssl x509 -noout -checkend 172800 -in "$w/current.pem" >/dev/null; then
      rm -rf "$w"
      continue
    fi
    log "first certificate for $name"
    openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$w/host.key" \
      -subj "/CN=$name" -out "$w/host.csr" 2>/dev/null
    docker run --rm --network none --user 0 -v "$ha:/w" "$CC_IMAGE" issue-host-certificate --name "$name" \
      --csr "/w/$(basename "$w")/host.csr" --authority /w/a >"$w/host.pem"
    jq -n --rawfile ca "$ha/a/ca.crt" --rawfile key "$w/host.key" --rawfile cert "$w/host.pem" \
      '{ca: $ca, key: $key, cert: $cert}' >"$w/handoff.json"
    secret_put "$secret" "$w/handoff.json"
    rm -rf "$w"
  done
}

if [ -n "${REFRESH:-}" ]; then
  issue_certificates
  # Any new value, a blank one included, runs the full bootstrap, which
  # applies it or, if the app would refuse it, puts the current code back in
  # the secret. A rotation that failed part way runs again.
  code=$(secret_get "$SETUP_CODE_SECRET" | trim)
  [ -e "$sec/setup-code.pending" ] || [ "$code" != "$(cat "$sec/setup-code" 2>/dev/null)" ] || exit 0
  log "the setup code changed in its secret"
fi

mark start
log tools
# The public address is attached just after launch; until then there is no
# way out.
for _ in $(seq 60); do online 2>/dev/null && break; sleep 5; done
# Docker only runs one-shot tools here, with no network. Left to itself it
# sets the kernel's FORWARD policy to DROP, which would cut off the
# sandboxes of a host on this machine.
install -d /etc/docker
[ -s /etc/docker/daemon.json ] || echo '{"iptables": false, "ip6tables": false, "bridge": "none"}' >/etc/docker/daemon.json
apt-get -o DPkg::Lock::Timeout=600 update -qq
apt-get -o DPkg::Lock::Timeout=600 install -y -qq docker.io jq curl openssl caddy >/dev/null
systemctl enable --now docker
cloud_tools
if ! caddy version 2>/dev/null | grep -q "^v$CADDY_VERSION "; then
  w=$(mktemp -d)
  curl -fsSL -o "$w/caddy.tgz" "https://github.com/caddyserver/caddy/releases/download/v$CADDY_VERSION/caddy_${CADDY_VERSION}_linux_amd64.tar.gz"
  echo "$CADDY_SHA256  $w/caddy.tgz" | sha256sum -c --quiet -
  tar -xzf "$w/caddy.tgz" -C "$w" caddy && install -m 0755 "$w/caddy" /usr/bin/caddy && rm -rf "$w"
  apt-mark hold caddy >/dev/null
fi
if ! helm version --short 2>/dev/null | grep -q "^$HELM_VERSION"; then
  w=$(mktemp -d)
  curl -fsSL -o "$w/helm.tgz" "https://get.helm.sh/helm-$HELM_VERSION-linux-amd64.tar.gz"
  echo "$HELM_SHA256  $w/helm.tgz" | sha256sum -c --quiet -
  tar -xzf "$w/helm.tgz" -C "$w" && install -m 0755 "$w/linux-amd64/helm" /usr/local/bin/helm && rm -rf "$w"
fi
mark tools

log "hosts' authority"
docker pull -q "$CC_IMAGE" >/dev/null
issue_certificates
mark certificates

log k3s
mkdir -p /root/stack/src
if [ ! -s /root/stack/src/.ref ] || [ "$(cat /root/stack/src/.ref)" != "$OPENGENI_REF" ]; then
  rm -rf /root/stack/src && mkdir -p /root/stack/src
  curl -fsSL "https://codeload.github.com/Cloudgeni-ai/opengeni/tar.gz/$OPENGENI_REF" |
    tar -xz -C /root/stack/src --strip-components=1 --wildcards \
      '*/deploy/helm/opengeni/*' '*/deploy/stacks/k3s-source.lock' '*/scripts/operator/bootstrap-opensandbox-k3s.sh'
  echo "$OPENGENI_REF" >/root/stack/src/.ref
fi
[ -s /root/stack/src/deploy/helm/opengeni/values.self-host.yaml ] || {
  log "opengeni_ref $OPENGENI_REF predates the chart's values.self-host.yaml: pin a newer commit"
  exit 1
}
# Until the bootstrap has finished once (it writes the kubeconfig last). A
# k3s that has just started may not have registered its node yet, which
# fails the bootstrap at older refs: try again.
boot=/root/stack/src/scripts/operator/bootstrap-opensandbox-k3s.sh
# The node keeps one name: some clouds change the hostname to the full name
# just after boot, and a k3s that comes up under the other name registers a
# second node and strands every pod and volume on the first.
if [ ! -e /var/lib/rancher/k3s/server/db ] && ! grep -qs '^node-name:' /etc/rancher/k3s/config.yaml; then
  install -d /etc/rancher/k3s
  echo "node-name: $(hostname -s)" >>/etc/rancher/k3s/config.yaml
fi
if [ ! -s /root/.kube/config ] || ! /usr/local/bin/k3s kubectl get --raw=/readyz >/dev/null 2>&1; then
  bash "$boot" || { sleep 10; bash "$boot"; }
fi
ln -sf /usr/local/bin/k3s /usr/local/bin/kubectl
export KUBECONFIG=/root/.kube/config
k() { kubectl -n "$ns" "$@"; }
mark k3s

log secrets
install -d -m 700 "$sec"
umask 077
gen() { [ -s "$sec/$1" ] || openssl rand -hex 32 >"$sec/$1"; }
for n in postgres app-db compute-db delegation stream relay enrollment nats-control nats-callout nats-api nats-worker nats-outbox compute-opengeni-key compute-operator-key; do gen "$n"; done
[ -s "$sec/environments-key" ] || openssl rand -base64 32 >"$sec/environments-key"
[ -s "$sec/garage-key-id" ] || echo "GK$(openssl rand -hex 16)" >"$sec/garage-key-id"
for n in garage-secret garage-rpc; do gen "$n"; done
[ -s "$sec/link.pem" ] || openssl genpkey -algorithm ed25519 -out "$sec/link.pem" 2>/dev/null
gen better-auth
# The setup code lives in its secret: a new install generates it (as the
# chart does), and a value the operator puts there replaces it (the app
# restarts). A failed read fails the run (sync retries), so it can't undo a
# change. A value the app would refuse is replaced by the current code (or a
# new one on a fresh install), so the app always starts.
code=$(secret_get "$SETUP_CODE_SECRET" | trim)
if [ -n "$code" ] && ! valid_setup_code "$code"; then
  log "the setup code in its secret isn't 16 or more letters, digits or symbols without spaces: ignoring it"
  code=""
fi
# A new code reaches the app only once the pods restart; until then the
# marker makes every run (refreshes included) finish the rotation.
rotated=""
[ -e "$sec/setup-code.pending" ] && rotated=1
if [ -n "$code" ]; then
  if [ "$code" != "$(cat "$sec/setup-code" 2>/dev/null)" ]; then
    if [ -s "$sec/setup-code" ]; then
      rotated=1
      touch "$sec/setup-code.pending"
    fi
    printf %s "$code" >"$sec/setup-code"
  fi
else
  [ -s "$sec/setup-code" ] || openssl rand -hex 12 | tr -d '\n' >"$sec/setup-code"
  secret_put "$SETUP_CODE_SECRET" "$sec/setup-code"
fi
# The shared access key earlier versions used; nothing reads it any more.
rm -f "$sec/access-key"
if [ ! -s "$sec/nats-seed" ]; then
  docker run --rm --network none natsio/nats-box:0.20.0@sha256:d2f04223f40e016f77922a8115d34b0cd5fad2ec10b19b39316ae92d07f3d295 nk -gen account -pubout >"$sec/nats-keys"
  sed -n 1p "$sec/nats-keys" >"$sec/nats-seed"
  sed -n 2p "$sec/nats-keys" >"$sec/nats-public"
  rm -f "$sec/nats-keys"
fi
# The auth callout's curve key pair (seed, then public key): nats-server seals
# authorization requests to it.
if [ ! -s "$sec/nats-xkey-seed" ]; then
  docker run --rm --network none natsio/nats-box:0.20.0@sha256:d2f04223f40e016f77922a8115d34b0cd5fad2ec10b19b39316ae92d07f3d295 nk -gen curve -pubout >"$sec/nats-xkeys"
  sed -n 1p "$sec/nats-xkeys" >"$sec/nats-xkey-seed"
  sed -n 2p "$sec/nats-xkeys" >"$sec/nats-xkey-public"
  rm -f "$sec/nats-xkeys"
fi
# The key the API and workers sign Connected Machine control requests with.
[ -s "$sec/control-signing.pem" ] || openssl genpkey -algorithm ed25519 -out "$sec/control-signing.pem" 2>/dev/null
svc=$full-compute-control.$ns.svc
if [ ! -s "$sec/api.pem" ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 -keyout "$sec/api-ca.key" \
    -out "$sec/api-ca.pem" -subj "/CN=compute API authority" 2>/dev/null
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$sec/api.key" -out "$sec/api.csr" \
    -subj "/CN=$svc" 2>/dev/null
  printf 'subjectAltName=DNS:%s,DNS:%s.cluster.local\nextendedKeyUsage=serverAuth\n' "$svc" "$svc" >"$sec/api.ext"
  openssl x509 -req -in "$sec/api.csr" -CA "$sec/api-ca.pem" -CAkey "$sec/api-ca.key" -CAcreateserial \
    -days 3650 -extfile "$sec/api.ext" -out "$sec/api.pem" 2>/dev/null
fi
model_key=""
if [ -n "$MODEL_SECRET" ]; then
  model_key=$(secret_get "$MODEL_SECRET")
  [ -n "$model_key" ] || { log "the model key secret has no value"; exit 1; }
fi
microsoft_secret=""
if [ -n "${MICROSOFT_SECRET:-}" ]; then
  microsoft_secret=$(secret_get "$MICROSOFT_SECRET")
  [ -n "$microsoft_secret" ] || { log "the Microsoft client secret has no value"; exit 1; }
fi
kubectl create namespace "$ns" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
pg=$full-postgres
rm -rf "$sec/k8s"
put() { mkdir -p "$sec/k8s/$1" && printf '%s' "$3" >"$sec/k8s/$1/$2"; }
put opengeni-runtime OPENGENI_DELEGATION_SECRET "$(cat "$sec/delegation")"
put opengeni-runtime OPENGENI_BETTER_AUTH_SECRET "$(cat "$sec/better-auth")"
# Asked for only while no account exists.
put opengeni-runtime OPENGENI_FIRST_ACCOUNT_SETUP_CODE "$(cat "$sec/setup-code")"
put opengeni-runtime OPENGENI_STREAM_TOKEN_SECRET "$(cat "$sec/stream")"
put opengeni-runtime OPENGENI_SELFHOSTED_RELAY_TOKEN_SECRET "$(cat "$sec/relay")"
put opengeni-runtime OPENGENI_ENROLLMENT_SIGNING_SECRET "$(cat "$sec/enrollment")"
put opengeni-runtime OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED "$(cat "$sec/nats-seed")"
put opengeni-runtime OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY "$(cat "$sec/nats-public")"
put opengeni-runtime OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD "$(cat "$sec/nats-control")"
put opengeni-runtime OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD "$(cat "$sec/nats-callout")"
put opengeni-runtime OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED "$(cat "$sec/nats-xkey-seed")"
put opengeni-runtime OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY "$(cat "$sec/nats-xkey-public")"
put opengeni-runtime OPENGENI_NATS_API_PASSWORD "$(cat "$sec/nats-api")"
put opengeni-runtime OPENGENI_NATS_WORKER_PASSWORD "$(cat "$sec/nats-worker")"
put opengeni-runtime OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD "$(cat "$sec/nats-outbox")"
put opengeni-runtime OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY "$(cat "$sec/control-signing.pem")"
put opengeni-runtime OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY "$(cat "$sec/environments-key")"
put opengeni-runtime OPENGENI_COMPUTE_API_KEY "$(cat "$sec/compute-opengeni-key")"
put opengeni-runtime OPENGENI_DATABASE_URL "postgres://opengeni_app:$(cat "$sec/app-db")@$pg:5432/opengeni"
[ -n "$model_key" ] && put opengeni-runtime OPENGENI_OPENAI_API_KEY "$model_key"
[ -n "$microsoft_secret" ] && put opengeni-runtime OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET "$microsoft_secret"
put opengeni-migrations OPENGENI_MIGRATIONS_DATABASE_URL "postgres://opengeni:$(cat "$sec/postgres")@$pg:5432/opengeni"
put opengeni-migrations OPENGENI_APP_DATABASE_PASSWORD "$(cat "$sec/app-db")"
put opengeni-migrations OPENGENI_APP_DATABASE_USER opengeni_app
put opengeni-migrations OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES opengeni_app
put opengeni-garage GARAGE_ACCESS_KEY_ID "$(cat "$sec/garage-key-id")"
# Garage's S3 region must match the chart's OPENGENI_OBJECT_STORAGE_REGION.
garage_region=$(awk '/OPENGENI_OBJECT_STORAGE_REGION:/ {print $2; exit}' /root/stack/src/deploy/helm/opengeni/values.yaml)
put opengeni-garage GARAGE_SECRET_ACCESS_KEY "$(cat "$sec/garage-secret")"
put opengeni-garage GARAGE_RPC_SECRET "$(cat "$sec/garage-rpc")"
put opengeni-garage garage.toml "$(cat <<TOML
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$(cat "$sec/garage-rpc")"

[s3_api]
s3_region = "$garage_region"
api_bind_addr = "[::]:3900"
root_domain = ".s3.garage.localhost"

[s3_web]
bind_addr = "[::]:3902"
root_domain = ".web.garage.localhost"
index = "index.html"

[admin]
api_bind_addr = "127.0.0.1:3903"
TOML
)"
put opengeni-postgres POSTGRES_PASSWORD "$(cat "$sec/postgres")"
put compute-db COMPUTE_DATABASE_PASSWORD "$(cat "$sec/compute-db")"
put compute-keys keys "$(printf 'opengeni %s\noperator %s' "$(cat "$sec/compute-opengeni-key")" "$(cat "$sec/compute-operator-key")")"
put compute-link link.pem "$(cat "$sec/link.pem")"
put compute-hosts-tls ca.crt "$(cat "$ha/a/ca.crt")"
put compute-hosts-tls ca.key "$(cat "$ha/a/ca.key")"
put compute-api-tls tls.crt "$(cat "$sec/api.pem")"
put compute-api-tls tls.key "$(cat "$sec/api.key")"
put compute-api-tls ca.crt "$(cat "$sec/api-ca.pem")"
# Pods read the runtime Secret at start: a changed value (a rotated model
# key) rolls them through this checksum.
runtime_sum=$(find "$sec/k8s/opengeni-runtime" -type f | sort | xargs cat | sha256sum | cut -c1-16)
for d in "$sec"/k8s/*; do
  k create secret generic "$(basename "$d")" --from-file="$d" --dry-run=client -o yaml | k apply -f - >/dev/null
done
mark secrets

log "chart values"
# Bedrock and workspace AWS roles use the instance role from the api and
# worker pods (IMDSv2, hop limit 2), in AWS_REGION unless set otherwise.
# The adapter's cloud_env reaches the app and compute-control (archives).
# values.self-host.yaml comes before these: Caddy (below) stays the TLS
# front instead of the profile's Ingress, and this script makes the Secrets
# instead of the chart.
stack_values() {
  local fleet='{}'
  if [ -n "${HOST_SCALING:-}" ]; then
    fleet=$(printf '%s' "$HOST_SCALING" | base64 -d) || return 1
  fi
  jq -n --arg app "$app" --arg relay "$relay" --arg files "$files" --arg nats "$nats" --arg ogtag "$OG_TAG" \
  --argjson fleet "$fleet" \
  --arg cctag "$CC_TAG" --arg archive "$ARCHIVE" --arg hosturl "https://$STACK_IP:$HOSTS_PORT" \
  --arg sandbox "$SANDBOX_IMAGE" --arg desktop "$DESKTOP_IMAGE" --argjson port "$HOSTS_PORT" \
  --argjson cloud "$(cloud_env)" --arg murl "$MODEL_URL" --arg mname "$MODEL_NAME" \
  --arg bregion "$BEDROCK_REGION" --arg bmodel "$BEDROCK_MODEL" --arg bmodels "$BEDROCK_MODELS" \
  --arg roles "$AGENT_ROLES" --arg rsum "$runtime_sum" --arg admin "$ADMIN_EMAIL" \
  --arg ref "$OPENGENI_REF" --arg domains "${ALLOWED_EMAIL_DOMAINS:-}" --arg msid "${MICROSOFT_CLIENT_ID:-}" \
  --arg mstenant "${MICROSOFT_TENANT_ID:-}" --arg msonly "${MICROSOFT_SIGNUP_ONLY:-}" '
  def img($r): {repository: $r, tag: $ogtag, pullPolicy: "IfNotPresent"};
  def pod: {"opengeni.ai/runtime-secret": $rsum};
  {
    global: {imageRegistry: "ghcr.io/cloudgeni-ai"},
    ingress: {enabled: false}, generatedSecrets: {enabled: false},
    secret: {existingSecret: "opengeni-runtime"},
    migrations: {image: img("opengeni-api"), secret: {existingSecret: "opengeni-migrations"}},
    api: {image: img("opengeni-api"), podAnnotations: pod}, worker: {image: img("opengeni-worker"), podAnnotations: pod},
    web: {image: img("opengeni-web")},
    relay: {enabled: true, image: img("opengeni-relay"), podAnnotations: pod},
    postgres: {enabled: true, auth: {existingSecret: "opengeni-postgres"}, runtime: {existingSecret: "opengeni-runtime"}},
    temporal: {enabled: true, postgres: {existingSecret: "opengeni-postgres"}},
    nats: {enabled: true, authCallout: {enabled: true}},
    garage: {enabled: true, publicEndpoint: "https://\($files)", sandboxEndpoint: "https://\($files)"},
    selfhosted: {enabled: true, relayUrl: "wss://\($relay)", natsUrl: "wss://\($nats)"},
    config: ({
      # The chart comes from a checkout, which says "dev" where a packaged
      # chart names its commit.
      OPENGENI_DEPLOYMENT_REVISION: $ref,
      OPENGENI_SANDBOX_BACKEND: "compute",
      OPENGENI_SANDBOX_OWNERSHIP_ENABLED: "true",
      OPENGENI_SANDBOX_LAZY_PROVISION: "true",
      OPENGENI_RIG_VERIFICATION_LEASE_OWNERSHIP_ENABLED: "false",
      OPENGENI_SANDBOX_PREPARATION_PROFILES: "none",
      OPENGENI_PUBLIC_BASE_URL: "https://\($app)", OPENGENI_WEB_BASE_URL: "https://\($app)", OPENGENI_WEB_ALLOWED_HOSTS: $app,
      OPENGENI_COMPUTE_IMAGE: "opengeni", OPENGENI_COMPUTE_DESKTOP_IMAGE: "opengeni-desktop",
      OPENGENI_ALLOWED_USER_EMAILS: $admin,
      # Slack must reach /v1/integrations/slack/*, which only allowed_cidrs
      # may, so the stack does not offer "Create Slack app".
      OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED: "false",
      # Caddy is the one proxy in front, and it sets X-Forwarded-For.
      OPENGENI_API_TRUSTED_PROXY_HOPS: "1"
    }
    + (if $mname != "" then {
      OPENGENI_OPENAI_PROVIDER: "openai", OPENGENI_OPENAI_BASE_URL: $murl, OPENGENI_OPENAI_MODEL: $mname,
      OPENGENI_OPENAI_ALLOWED_MODELS: $mname, OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED: "false"
    } else {} end)
    + $cloud
    + (if $bmodel != "" then {
      OPENGENI_BEDROCK_REGION: $bregion, OPENGENI_OPENAI_MODEL: "bedrock/\($bmodel)",
      OPENGENI_OPENAI_ALLOWED_MODELS: "bedrock/\($bmodel)"
    } + (if $bmodels != "" then {OPENGENI_BEDROCK_MODELS: $bmodels} else {} end) else {} end)
    + (if $roles == "true" then {OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED: "true"} else {} end)
    + (if $domains != "" then {OPENGENI_ALLOWED_USER_EMAIL_DOMAINS: $domains} else {} end)
    + (if $msid != "" then {OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID: $msid}
      + (if $mstenant != "" then {OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID: $mstenant} else {} end)
      + (if $msonly == "true" then {OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY: "true"} else {} end)
    else {} end)),
    computeControl: ($fleet + {
      enabled: true,
      image: {repository: "opengeni-compute-control", tag: $cctag, pullPolicy: "IfNotPresent"},
      database: {existingSecret: "compute-db"}, keys: {existingSecret: "compute-keys"},
      hostUrl: $hosturl, hostsTls: {secretName: "compute-hosts-tls"},
      apiTls: {secretName: "compute-api-tls"}, link: {existingSecret: "compute-link"},
      teamLinks: {opengeni: "wss://\($app)/v1/compute/agent-link"},
      archive: $archive,
      imageSources: {opengeni: $sandbox, "opengeni-desktop": $desktop},
      hostsService: {type: "NodePort", nodePort: $port},
      extraEnv: ($cloud | to_entries | map({name: .key, value: .value}))
    })
  }'
}
stack_values | with_app_config >/root/stack/values.json

log "helm upgrade --install"
chart=/root/stack/src/deploy/helm/opengeni
profile=()
[ -s "$chart/values.single-node.example.yaml" ] && profile=(-f "$chart/values.single-node.example.yaml")
profile+=(-f "$chart/values.self-host.yaml")
clear_interrupted_upgrade
echo "$OPENGENI_REF $OG_TAG" >"$upgrading"
helm upgrade --install "$release" "$chart" -n "$ns" "${profile[@]}" -f /root/stack/values.json --timeout 25m
[ -z "$rotated" ] || k rollout restart deploy
# An assignment, so a failed list stops the run (set -e) and keeps the marker.
deployments=$(k get deploy -o name)
for d in $deployments; do k rollout status "$d" --timeout 15m; done
# Only now: Helm doesn't wait for the pods, and a version that never started
# has already changed the database.
rm -f "$upgrading"
rm -f "$sec/setup-code.pending"
mark chart

log Caddy
ip() { k get svc "$1" -o jsonpath='{.spec.clusterIP}'; }
port() { k get svc "$1" -o jsonpath="{.spec.ports[?(@.name==\"$2\")].port}"; }
# Only the admitted addresses (allowed_cidrs, the network, the hosts) reach
# anything but the agent link and the identity documents, whatever the
# firewall in front lets through.
cat >/etc/caddy/Caddyfile <<EOF
(admitted) {
	@outside not remote_ip $ADMIN_CIDRS
	respond @outside 403
}
$app {
	@link path /v1/compute/agent-link /v1/compute/agent-link/*
	@identity path /v1/organizations/*/identity/.well-known/openid-configuration /v1/organizations/*/identity/.well-known/oauth-authorization-server /v1/organizations/*/identity/jwks.json /.well-known/oauth-authorization-server/v1/organizations/*/identity
	@outside not remote_ip $ADMIN_CIDRS
	# The API's paths: keep in step with ingress.hosts in the chart's values.yaml
	# and the MCP OAuth paths in templates/ingress.yaml.
	@api path /v1/* /healthz /install.sh /install.ps1 /uninstall.sh /opengeni-agent-minisign.pub /agent /agent/* /desktop /desktop/* /.well-known/* /oauth/register /oauth/authorize /oauth/token
	route {
		reverse_proxy @link $(ip "$full-api"):$(port "$full-api" http)
		reverse_proxy @identity $(ip "$full-api"):$(port "$full-api" http)
		respond @outside 403
		reverse_proxy @api $(ip "$full-api"):$(port "$full-api" http)
		reverse_proxy $(ip "$full-web"):$(port "$full-web" http)
	}
}
$relay {
	import admitted
	reverse_proxy $(ip "$full-relay"):$(k get svc "$full-relay" -o jsonpath='{.spec.ports[0].port}')
}
$files {
	import admitted
	reverse_proxy $(ip "$full-garage"):3900
}
$nats {
	import admitted
	reverse_proxy $(ip "$full-nats"):$(port "$full-nats" websocket)
}
EOF
systemctl enable caddy >/dev/null 2>&1 || true
systemctl reload caddy || systemctl restart caddy
# Through the private address: the stack's own public address is not admitted.
health() { curl -fsS --resolve "$app:443:$STACK_IP" "https://$app/healthz" >/dev/null; }
for _ in $(seq 60); do health 2>/dev/null && break; sleep 5; done
cat >/root/stack/endpoints.env <<EOF
APP=https://$app
API=http://$(ip "$full-api"):$(port "$full-api" http)
EOF
if health; then
  mark ready
  log "Opengeni is at https://$app: create the account for $ADMIN_EMAIL with the setup code (terraform output setup_code_command)"
else
  log "https://$app/healthz does not answer yet (certificate or DNS); see journalctl -u caddy"
fi
