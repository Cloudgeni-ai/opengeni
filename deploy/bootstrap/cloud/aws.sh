# Cloud adapter: AWS. The only cloud-specific part of the machine scripts
# (sync.sh, opengeni-vm.sh, sandbox-host.sh), installed as
# /etc/opengeni/cloud.sh and sourced by each. Needs BUCKET (the deployment's
# S3 bucket) and REGION. Every adapter defines the same functions; see
# ../README.md.

imds() {
  local token
  token=$(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)
  curl -fsS -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/meta-data/$1"
}

# True once the machine reaches the cloud's APIs.
online() { curl -sS -o /dev/null --max-time 5 "https://s3.$REGION.amazonaws.com"; }

# The CLI the functions below use.
cloud_tools() { command -v aws >/dev/null || snap install aws-cli --classic >/dev/null; }

# blob_get KEY FILE: one object of the deployment bucket.
blob_get() { aws s3 cp --only-show-errors --region "$REGION" "s3://$BUCKET/$1" "$2"; }

# secret_get NAME: print a hand-off secret (the setup code, the model key, a
# host's first certificate); nothing while it has no value yet, and fail on
# any other error, a missing secret included. secret_put NAME FILE: replace
# its value.
secret_get() {
  local err
  { err=$(aws secretsmanager get-secret-value --region "$REGION" --secret-id "$1" --query SecretString --output text 2>&1 >&3); } 3>&1 && return 0
  case $err in *ResourceNotFoundException*AWSCURRENT*) return 0 ;; esac
  printf '%s\n' "$err" >&2
  return 1
}
secret_put() { aws secretsmanager put-secret-value --region "$REGION" --secret-id "$1" --secret-string "file://$2" >/dev/null; }

private_ip() { imds local-ipv4; }
zone() { imds placement/availability-zone; }

# The disk for a compute host's state: an attached EBS volume that is not
# the boot disk, never an instance-store disk (a stop wipes those).
state_disk() {
  local root
  root=/dev/$(lsblk -no PKNAME "$(findmnt -no SOURCE /)" | head -1)
  lsblk -dpno NAME,MODEL | awk -v root="$root" '$1 != root && /Amazon Elastic Block Store/ { print $1 }' | head -1
}

# Environment, as a JSON object, for what reaches the cloud with the
# machine's identity: the host agent and compute-control (archives) and the
# app (Bedrock, workspace AWS roles).
cloud_env() { printf '{"AWS_REGION":"%s","AWS_DEFAULT_REGION":"%s"}\n' "$REGION" "$REGION"; }
