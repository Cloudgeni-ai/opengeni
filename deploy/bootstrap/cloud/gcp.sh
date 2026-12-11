# Cloud adapter: Google Cloud. The only cloud-specific part of the machine
# scripts (sync.sh, opengeni-vm.sh, sandbox-host.sh), installed as
# /etc/opengeni/cloud.sh and sourced by each. Needs BUCKET (the deployment's
# Cloud Storage bucket). Secrets are Secret Manager resource names
# (projects/<project>/secrets/<name>). Every call uses the machine's service
# account through the metadata server; no CLI is needed. Every adapter
# defines the same functions; see ../README.md.

# Every call has bounded time and retries transient failures (a hung call
# would hold the sync lock).
curl_opts=(-sS --connect-timeout 10 --max-time 300 --retry 3 --retry-connrefused)

# imds PATH [--token]: the metadata server; with --token, a bearer token for
# the machine's service account instead.
imds() {
  if [ "${2:-}" = --token ]; then
    curl "${curl_opts[@]}" -f -H 'Metadata-Flavor: Google' \
      http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token | jq -r .access_token
  else
    curl "${curl_opts[@]}" -f -H 'Metadata-Flavor: Google' "http://169.254.169.254/computeMetadata/v1/$1"
  fi
}

# True once the machine reaches the cloud's APIs.
online() { curl -sS -o /dev/null --max-time 5 https://storage.googleapis.com; }

# What the functions below use: curl and jq (Google's images have curl).
cloud_tools() {
  command -v jq >/dev/null ||
    { apt-get -o DPkg::Lock::Timeout=600 install -y -qq jq >/dev/null 2>&1 ||
      { apt-get -o DPkg::Lock::Timeout=600 update -qq && apt-get -o DPkg::Lock::Timeout=600 install -y -qq jq >/dev/null; }; }
}

# blob_get KEY FILE: one object of the deployment bucket.
blob_get() {
  curl "${curl_opts[@]}" -f -o "$2" -H "Authorization: Bearer $(imds - --token)" \
    "https://storage.googleapis.com/storage/v1/b/$BUCKET/o/$(jq -rn --arg k "$1" '$k|@uri')?alt=media"
}

# secret_get NAME: print a hand-off secret (the setup code, the model key, a
# host's first certificate); nothing while it has no version yet, and fail
# on any other error, a missing secret included (Secret Manager answers 404
# for both, so its versions are listed: that needs no more than the
# secretVersionManager role the stack holds; a host, which may only access
# its certificate, fails instead of printing nothing and waits for it the
# same way). secret_put NAME FILE: add a new version and destroy the ones
# before it (each kept version is billed; a host's certificate is issued
# again every few days).
secret_get() {
  local auth code body data rc api=https://secretmanager.googleapis.com/v1
  auth="Authorization: Bearer $(imds - --token)" || return 1
  # The body goes to a file, which curl rewrites on each retry.
  body=$(mktemp)
  code=$(curl "${curl_opts[@]}" -o "$body" -w '%{http_code}' -H "$auth" "$api/$1/versions/latest:access") || code=000
  case $code in
    200) data=$(jq -er .payload.data "$body") && base64 -d <<<"$data" ;;
    404) curl "${curl_opts[@]}" -f -o /dev/null -H "$auth" "$api/$1/versions?pageSize=1" ;;
    *) cat "$body" >&2; false ;;
  esac
  rc=$?
  rm -f "$body"
  return "$rc"
}
secret_put() {
  local auth new old api=https://secretmanager.googleapis.com/v1
  auth="Authorization: Bearer $(imds - --token)"
  new=$(jq -n --rawfile v "$2" '{payload: {data: ($v | @base64)}}' |
    curl "${curl_opts[@]}" -f -X POST -H "$auth" -H 'Content-Type: application/json' --data-binary @- "$api/$1:addVersion" | jq -er .name)
  for old in $(curl "${curl_opts[@]}" -f -H "$auth" "$api/$1/versions?filter=state:ENABLED" | jq -r '.versions[]?.name'); do
    [ "$old" = "$new" ] || curl "${curl_opts[@]}" -f -o /dev/null -X POST -H "$auth" -d '' "$api/$old:destroy"
  done
}

private_ip() { imds instance/network-interfaces/0/ip; }
zone() { imds instance/zone | sed 's|.*/||'; }

# The disk for a compute host's state: the persistent disk attached with
# device name "state", never the boot disk or a local SSD (a stop wipes
# those). Nothing when there is none.
state_disk() {
  if [ -e /dev/disk/by-id/google-state ]; then readlink -f /dev/disk/by-id/google-state; fi
}

# Environment, as a JSON object, for what reaches the cloud with the
# machine's identity: the host agent and compute-control find the service
# account through the metadata server themselves (gs:// archives).
cloud_env() { echo '{}'; }
