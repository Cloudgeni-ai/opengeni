# Opengeni on plain Compute Engine machines (platform = "vm"):
# - the stack (stack.tf): one instance running k3s with the chart's
#   single-node profile and compute-control, behind Caddy with Let's
#   Encrypt certificates;
# - compute hosts (this file): instances with nested virtualization running
#   the compute host agent (Firecracker sandboxes), archiving to Cloud
#   Storage.
# With opengeni_vm_runs_sandboxes the stack machine is a compute host too
# (one machine for everything). For Opengeni on GKE, hosts come from
# ../gcp-compute instead (a group compute-control grows, whose hosts prove
# themselves with instance identity tokens).
# Every machine runs the cloud-neutral scripts in deploy/bootstrap with the
# Google Cloud adapter (bootstrap/cloud/gcp.sh).
# Each host's first certificate reaches it through a Secret Manager secret
# only that host can read, filled by the stack; no private key passes
# through Terraform state.

locals {
  zone       = var.zone
  fixed      = { project = var.project, region = var.region, zone = local.zone, vpc_cidr = var.vpc_cidr, name_prefix = var.name_prefix, host_state_disk_gb = var.host_state_disk_gb, opengeni_vm_runs_sandboxes = var.opengeni_vm_runs_sandboxes }
  bootstrap  = "${path.module}/../../bootstrap"
  subnet     = cidrsubnet(var.vpc_cidr, 8, 0)
  stack_ip   = cidrhost(local.subnet, 10)
  hosts_port = 30843
  host_names = [for i in range(var.host_count) : "${var.name_prefix}-host-${i + 1}"]
  # The stack machine's own compute host, when it runs sandboxes.
  vm_host    = var.opengeni_vm_runs_sandboxes ? "${var.name_prefix}-vm" : null
  bundle_key = "bundles/${basename(var.host_bundle.path)}"
  # The hosts connect here; compute-control dials them back on 7443.
  control_url = "https://${local.stack_ip}:${local.hosts_port}"
  archive     = "gs://${google_storage_bucket.main.name}/fleet"
  stack_tag   = "${var.name_prefix}-stack"
  host_tag    = "${var.name_prefix}-host"
  # Every machine reads the runner and the adapter (sync.sh keeps itself
  # current from them).
  runner_keys = ["bootstrap/sync.sh", "bootstrap/cloud/gcp.sh"]
  # Every machine's metadata: its cloud-init (the adapter and sync.sh, which
  # applies the machine's roles, bucket keys of its settings and script, on
  # a timer and keeps itself and the adapter current from the bucket) and
  # guest attributes, where the host agent records each boot.
  user_data = { for name, config in merge(
    { for name in local.host_names : name => "hosts/${name}.env bootstrap/sandbox-host.sh" },
    { stack = join(",", compact(["stack/opengeni-vm.env bootstrap/opengeni-vm.sh", local.vm_host == null ? "" : "hosts/${local.vm_host}.env bootstrap/sandbox-host.sh"])) },
    ) : name => templatefile("${local.bootstrap}/templates/user-data.tftpl", {
      settings = { CLOUD = "gcp", BUCKET = google_storage_bucket.main.name }
      config   = config
      cloud    = file("${local.bootstrap}/cloud/gcp.sh")
      sync     = file("${local.bootstrap}/sync.sh")
  }) }
  metadata = { for name, data in local.user_data : name => merge(
    # Shell access through OS Login (IAP), or the operator's key when one
    # is given; never the project's SSH keys.
    { user-data = data, enable-guest-attributes = "TRUE", block-project-ssh-keys = "TRUE", enable-oslogin = var.ssh_public_key == "" ? "TRUE" : "FALSE" },
    var.ssh_public_key == "" ? {} : { ssh-keys = "ubuntu:${var.ssh_public_key}" },
  ) }
  # A host's settings (templates/sandbox-host.env.tftpl): the agent link is
  # reached at the stack's private address and compute-control dials the
  # host's private one.
  host_env = { for name in concat(local.host_names, compact([local.vm_host])) : name => {
    archive       = local.archive
    bundle_key    = local.bundle_key
    bundle_sha256 = var.host_bundle.sha256
    name          = name
    control_url   = local.control_url
    # Guests may not reach their own host's public address; on the stack
    # machine that is Opengeni's, which they need.
    public_ip  = lookup(zipmap(local.host_names, google_compute_address.host[*].address), name, "")
    advertise  = "private"
    stack_ip   = local.stack_ip
    app_host   = "opengeni.${local.domain}"
    base_image = var.images.host_base
    huge_pct   = name == local.vm_host ? var.opengeni_vm_huge_pages_percent : var.huge_pages_percent
    # On the Opengeni VM the host shares the machine (ADR 26): a stalled
    # guard must not reset the whole machine, and the sandboxes get only
    # the huge pages.
    shared = name == local.vm_host ? "1" : ""
  } }
  # Further host agent flags (sandbox-host.sh appends HOST_ARGS).
  host_extra    = var.host_args == "" ? "" : "export HOST_ARGS='${var.host_args}'\n"
  object_prefix = "projects/_/buckets/${google_storage_bucket.main.name}/objects"
}

# Settings fixed at the first apply: a new project, region, zone, network
# range or name prefix would replace the network or the bucket the machines
# sync from, and with them the stack machine and its data; a new host disk
# size would not reach existing hosts.
resource "terraform_data" "fixed" {
  input = local.fixed

  lifecycle {
    ignore_changes = [input]
    postcondition {
      condition     = jsonencode(self.output) == jsonencode(local.fixed)
      error_message = "These settings are fixed after the first apply: ${jsonencode(self.output)}. Changing one would replace the stack machine and lose its data, or would not reach existing hosts. To change one, set the old values back, terraform destroy, then apply with the new ones."
    }
  }
}

# Network: one subnet; every machine has its own public address.
resource "google_compute_network" "main" {
  name                    = var.name_prefix
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "main" {
  name          = var.name_prefix
  network       = google_compute_network.main.id
  region        = var.region
  ip_cidr_range = local.subnet
}

# Hosts get fixed addresses: sandboxes reach Opengeni's public names (files,
# relay) from them, and Opengeni admits exactly these.
resource "google_compute_address" "host" {
  count  = var.host_count
  name   = local.host_names[count.index]
  region = var.region
}

# A shell on every machine through Identity-Aware Proxy (output
# shell_commands), and SSH from allowed_cidrs with ssh_public_key.
resource "google_compute_firewall" "ssh" {
  name          = "${var.name_prefix}-ssh"
  network       = google_compute_network.main.id
  source_ranges = concat(["35.235.240.0/20"], var.ssh_public_key == "" ? [] : var.allowed_cidrs)
  target_tags   = [local.stack_tag, local.host_tag]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

# The archive (sandbox checkpoints), the host bundle and every machine's
# settings and scripts; the machines' service accounts reach only their part.
resource "google_storage_bucket" "main" {
  name                        = "${var.name_prefix}-deploy-${substr(sha256(var.project), 0, 8)}"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = true
}

resource "google_storage_bucket_object" "bundle" {
  bucket = google_storage_bucket.main.name
  name   = local.bundle_key
  source = var.host_bundle.path
}

# One service account per host, so a host can read only its own settings
# and certificate.
resource "google_service_account" "host" {
  count        = var.host_count
  account_id   = local.host_names[count.index]
  display_name = "Opengeni compute host ${local.host_names[count.index]}"
}

# One secret per host for its first certificate and key; only that host
# reads it.
resource "google_secret_manager_secret" "host" {
  count     = var.host_count
  secret_id = "${local.host_names[count.index]}-certificate"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret" "vm_host" {
  count     = local.vm_host == null ? 0 : 1
  secret_id = "${local.vm_host}-certificate"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_iam_member" "host" {
  count     = var.host_count
  secret_id = google_secret_manager_secret.host[count.index].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.host[count.index].member
}

# Bucket grants, each limited by a condition to the objects it names. The
# archive (fleet/) is read, written and swept by the hosts and
# compute-control (on the stack), which also list it.
locals {
  fleet = "resource.name == \"projects/_/buckets/${google_storage_bucket.main.name}\" || resource.name.startsWith(\"${local.object_prefix}/fleet/\")"
  reads = merge(
    { for i, name in local.host_names : name => {
      member = google_service_account.host[i].member
      keys   = concat([local.bundle_key, "hosts/${name}.env", "bootstrap/sandbox-host.sh"], local.runner_keys)
    } },
    { stack = {
      member = google_service_account.stack.member
      keys   = concat(["stack/opengeni-vm.env", "bootstrap/opengeni-vm.sh"], local.runner_keys, local.vm_host == null ? [] : [local.bundle_key, "hosts/${local.vm_host}.env", "bootstrap/sandbox-host.sh"])
    } },
  )
  archive_members = merge(
    { for i, name in local.host_names : name => google_service_account.host[i].member },
    { stack = google_service_account.stack.member },
  )
}

resource "google_storage_bucket_iam_member" "reads" {
  for_each = local.reads
  bucket   = google_storage_bucket.main.name
  role     = "roles/storage.objectViewer"
  member   = each.value.member

  condition {
    title      = "${each.key} settings"
    expression = join(" || ", [for k in each.value.keys : "resource.name == \"${local.object_prefix}/${k}\""])
  }
}

resource "google_storage_bucket_iam_member" "archive" {
  for_each = local.archive_members
  bucket   = google_storage_bucket.main.name
  role     = "roles/storage.objectUser"
  member   = each.value

  condition {
    title      = "${each.key} archive"
    expression = local.fleet
  }
}

# Each host's settings and the install script, fetched by the host's sync
# timer: a new bundle or setting is installed in place (sandboxes keep
# running), never by replacing the host.
resource "google_storage_bucket_object" "host_env" {
  count   = var.host_count
  bucket  = google_storage_bucket.main.name
  name    = "hosts/${local.host_names[count.index]}.env"
  content = "${templatefile("${local.bootstrap}/templates/sandbox-host.env.tftpl", merge(local.host_env[local.host_names[count.index]], { secret = google_secret_manager_secret.host[count.index].id }))}${local.host_extra}"
}

resource "google_storage_bucket_object" "sandbox_host_script" {
  bucket = google_storage_bucket.main.name
  name   = "bootstrap/sandbox-host.sh"
  source = "${local.bootstrap}/sandbox-host.sh"
}

# Every machine's runner and adapter; sync.sh replaces its own copies with
# these.
resource "google_storage_bucket_object" "runner" {
  for_each = toset(local.runner_keys)
  bucket   = google_storage_bucket.main.name
  name     = each.value
  source   = "${local.bootstrap}/${trimprefix(each.value, "bootstrap/")}"
}

resource "google_compute_disk" "host_state" {
  count = var.host_count
  name  = "${local.host_names[count.index]}-state"
  zone  = local.zone
  type  = "pd-balanced"
  size  = var.host_state_disk_gb
}

resource "google_compute_instance" "host" {
  count        = var.host_count
  name         = local.host_names[count.index]
  zone         = local.zone
  machine_type = var.host_instance_type
  tags         = [local.host_tag]

  # Firecracker needs KVM inside the instance.
  advanced_machine_features {
    enable_nested_virtualization = true
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  boot_disk {
    initialize_params {
      image = var.image
      size  = 30
      type  = "pd-balanced"
    }
  }

  attached_disk {
    source      = google_compute_disk.host_state[count.index].id
    device_name = "state"
  }

  network_interface {
    subnetwork = google_compute_subnetwork.main.id
    access_config {
      nat_ip = google_compute_address.host[count.index].address
    }
  }

  # Guests never get this account: compute-host drops guest traffic to
  # link-local addresses, the metadata server's among them.
  service_account {
    email  = google_service_account.host[count.index].email
    scopes = ["cloud-platform"]
  }

  # A small, stable bootstrap: it installs the sync timer, which fetches
  # this host's settings and sandbox-host.sh from the bucket and applies them.
  metadata = local.metadata[local.host_names[count.index]]

  allow_stopping_for_update = true

  lifecycle {
    # Upgrades reach the host through the bucket, in place. The login mode
    # stays as created (see ssh_public_key).
    ignore_changes = [boot_disk[0].initialize_params[0].image, metadata["user-data"], metadata["ssh-keys"], metadata["enable-oslogin"]]
  }

  # After the stack's internal address is reserved, so no host takes it.
  depends_on = [google_compute_address.stack_internal, google_storage_bucket_object.bundle, google_storage_bucket_object.host_env, google_storage_bucket_object.sandbox_host_script, google_storage_bucket_object.runner, google_storage_bucket_iam_member.reads, google_secret_manager_secret_iam_member.host]
}
