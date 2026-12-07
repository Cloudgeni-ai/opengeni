# Cloud adapter: Azure. The only cloud-specific part of the machine scripts
# (sync.sh, opengeni-vm.sh, sandbox-host.sh), installed as
# /etc/opengeni/cloud.sh and sourced by each. It works with the machine's
# user-assigned managed identity through the instance metadata service and
# calls Blob Storage and Key Vault over their REST APIs: curl and jq only,
# no Azure CLI. Needs BUCKET (the deployment's blob container), BLOB_URL
# (the storage account's blob endpoint), VAULT_URL (the Key Vault holding
# hand-off secrets), CLIENT_ID (the identity's client id) and REGION. Every
# adapter defines the same functions; see ../README.md.

# imds PATH: the instance metadata service. imds token RESOURCE: an access
# token of the machine's identity for an Azure service.
imds() {
  if [ "$1" = token ]; then
    imds "identity/oauth2/token?api-version=2018-02-01&client_id=$CLIENT_ID&resource=$2" | jq -er .access_token
  else
    curl -fsS --max-time 10 -H Metadata:true "http://169.254.169.254/metadata/$1"
  fi
}

# True once the machine reaches the cloud's APIs.
online() { curl -sS -o /dev/null --max-time 5 "$BLOB_URL"; }

# What the functions below use beyond curl.
cloud_tools() {
  command -v jq >/dev/null ||
    apt-get -o DPkg::Lock::Timeout=600 install -y -qq jq >/dev/null 2>&1 ||
    { apt-get update -qq && apt-get -o DPkg::Lock::Timeout=600 install -y -qq jq >/dev/null; }
}

# blob_get KEY FILE: one blob of the deployment container.
blob_get() {
  curl -fsS --retry 3 -o "$2" -H "Authorization: Bearer $(imds token https://storage.azure.com/)" \
    -H 'x-ms-version: 2023-11-03' "${BLOB_URL%/}/$BUCKET/$1"
}

# secret_get NAME: print a hand-off secret (the access key, the model key, a
# host's first certificate). secret_put NAME FILE: replace its value.
secret_get() {
  curl -fsS -H "Authorization: Bearer $(imds token https://vault.azure.net)" \
    "${VAULT_URL%/}/secrets/$1?api-version=7.4" | jq -er .value
}
secret_put() {
  jq -n --rawfile v "$2" '{value: $v}' |
    curl -fsS -o /dev/null -X PUT -H "Authorization: Bearer $(imds token https://vault.azure.net)" \
      -H 'Content-Type: application/json' --data-binary @- "${VAULT_URL%/}/secrets/$1?api-version=7.4"
}

private_ip() { imds 'instance/network/interface/0/ipv4/ipAddress/0/privateIpAddress?api-version=2021-02-01&format=text'; }

# <region>-<zone>, or the region for a machine without a zone.
zone() {
  local z
  z=$(imds 'instance/compute/zone?api-version=2021-02-01&format=text' || true)
  printf '%s\n' "$REGION${z:+-$z}"
}

# Environment, as a JSON object, for what reaches the cloud with the
# machine's identity: object_store's Azure builder (host agent and
# compute-control archives, az://) and Azure SDK credentials in the app
# take a token for this identity from the metadata service.
cloud_env() {
  local account=${BLOB_URL#https://}
  jq -cn --arg a "${account%%.*}" --arg c "$CLIENT_ID" '{AZURE_STORAGE_ACCOUNT_NAME: $a, AZURE_CLIENT_ID: $c}'
}
