# The Opengeni machine: k3s with the chart's single-node profile and
# compute-control. It makes the hosts' authority itself (its key never
# leaves this machine) and issues each host's first certificate with
# `compute-control issue-host-certificate`. With opengeni_vm_runs_sandboxes
# it is a compute host too: nested virtualization, a state disk and the
# sandbox-host role next to its own.

locals {
  # Every host's first-certificate secret, which the stack fills.
  host_secrets = merge(zipmap(local.host_names, google_secret_manager_secret.host[*].id), local.vm_host == null ? {} : { (local.vm_host) = google_secret_manager_secret.vm_host[0].id })
  domain       = var.domain != "" ? var.domain : "${replace(google_compute_address.stack.address, ".", "-")}.sslip.io"
  admin_cidrs  = concat(var.allowed_cidrs, [var.vpc_cidr, "${google_compute_address.stack.address}/32"], [for a in google_compute_address.host : "${a.address}/32"])
  # Secrets the stack reads and writes: the hosts' certificates and the
  # setup code.
  stack_secrets = merge(local.host_secrets, { setup_code = google_secret_manager_secret.setup_code.id })
}

resource "google_compute_address" "stack" {
  name   = "${var.name_prefix}-stack"
  region = var.region
}

# The stack's fixed private address (the hosts' control URL), reserved.
resource "google_compute_address" "stack_internal" {
  name         = "${var.name_prefix}-stack-internal"
  region       = var.region
  address_type = "INTERNAL"
  subnetwork   = google_compute_subnetwork.main.id
  address      = local.stack_ip
}

# Let's Encrypt's HTTP challenge; Caddy redirects everything else to HTTPS.
resource "google_compute_firewall" "stack_acme" {
  name          = "${var.name_prefix}-stack-acme"
  network       = google_compute_network.main.id
  source_ranges = ["0.0.0.0/0"]
  target_tags   = [local.stack_tag]

  allow {
    protocol = "tcp"
    ports    = ["80"]
  }
}

# HTTPS from allowed_cidrs and from the hosts' addresses (sandboxes reach
# the stack's public names, files and relay, from their host's address: the
# stack's own when it runs sandboxes), or from everyone with
# public_identity_documents (Caddy still refuses every other path from
# outside allowed_cidrs).
resource "google_compute_firewall" "stack_https" {
  name          = "${var.name_prefix}-stack-https"
  network       = google_compute_network.main.id
  source_ranges = var.public_identity_documents ? ["0.0.0.0/0"] : concat(var.allowed_cidrs, [for a in google_compute_address.host : "${a.address}/32"], local.vm_host == null ? [] : ["${google_compute_address.stack.address}/32"])
  target_tags   = [local.stack_tag]

  allow {
    protocol = "tcp"
    ports    = ["443"]
  }
}

# Hosts reach the agent link (443, by the stack's private address) and
# compute-control's hosts port; compute-control dials the host agent.
resource "google_compute_firewall" "stack_from_hosts" {
  name        = "${var.name_prefix}-stack-from-hosts"
  network     = google_compute_network.main.id
  source_tags = [local.host_tag]
  target_tags = [local.stack_tag]

  allow {
    protocol = "tcp"
    ports    = ["443", tostring(local.hosts_port)]
  }
}

resource "google_compute_firewall" "host_from_stack" {
  name        = "${var.name_prefix}-host-from-stack"
  network     = google_compute_network.main.id
  source_tags = [local.stack_tag]
  target_tags = [local.host_tag]

  allow {
    protocol = "tcp"
    ports    = ["7443"]
  }
}

resource "google_secret_manager_secret" "model" {
  count     = var.model != null ? 1 : 0
  secret_id = "${var.name_prefix}-model"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_version" "model" {
  count  = length(google_secret_manager_secret.model)
  secret = google_secret_manager_secret.model[0].id
  # Write-only: the key never lands in Terraform state.
  secret_data_wo         = var.model.api_key
  secret_data_wo_version = parseint(substr(sha256(var.model.api_key), 0, 8), 16)
}

resource "google_secret_manager_secret" "microsoft" {
  count     = var.microsoft_sign_in != null ? 1 : 0
  secret_id = "${var.name_prefix}-microsoft"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_version" "microsoft" {
  count  = length(google_secret_manager_secret.microsoft)
  secret = google_secret_manager_secret.microsoft[0].id
  # Write-only: the client secret never lands in Terraform state.
  secret_data_wo         = var.microsoft_sign_in.client_secret
  secret_data_wo_version = parseint(substr(sha256(var.microsoft_sign_in.client_secret), 0, 8), 16)
}

# The setup code that creating the first account (for admin_email) asks for:
# the stack generates it on first install and keeps it here, so the operator
# can read it and a re-run keeps it. Without it, code in a sandbox (whose
# traffic leaves from a host address the stack admits) could create the first
# account before the operator.
resource "google_secret_manager_secret" "setup_code" {
  secret_id = "${var.name_prefix}-setup-code"
  replication {
    auto {}
  }
}

resource "google_service_account" "stack" {
  account_id   = "${var.name_prefix}-stack"
  display_name = "Opengeni stack"
}

# The stack reads and replaces the hosts' certificates and the setup code
# (adding a version and destroying the ones before it), and reads the model
# key.
resource "google_secret_manager_secret_iam_member" "stack" {
  for_each  = { for pair in setproduct(keys(local.stack_secrets), ["roles/secretmanager.secretAccessor", "roles/secretmanager.secretVersionManager"]) : "${pair[0]} ${pair[1]}" => { secret = local.stack_secrets[pair[0]], role = pair[1] } }
  secret_id = each.value.secret
  role      = each.value.role
  member    = google_service_account.stack.member
}

resource "google_secret_manager_secret_iam_member" "stack_model" {
  count     = length(google_secret_manager_secret.model)
  secret_id = google_secret_manager_secret.model[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.stack.member
}

resource "google_secret_manager_secret_iam_member" "stack_microsoft" {
  count     = length(google_secret_manager_secret.microsoft)
  secret_id = google_secret_manager_secret.microsoft[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.stack.member
}

# The stack's configuration and install script, fetched by the stack's sync
# timer: changing them re-runs the install in place, never replacing the
# machine (its disk holds Postgres, Temporal, Garage and the hosts' authority).
resource "google_storage_bucket_object" "stack_env" {
  bucket = google_storage_bucket.main.name
  name   = "stack/opengeni-vm.env"
  content = templatefile("${local.bootstrap}/templates/opengeni-vm.env.tftpl", {
    archive           = local.archive
    domain            = local.domain
    stack_ip          = local.stack_ip
    hosts_port        = local.hosts_port
    admin_cidrs       = join(" ", local.admin_cidrs)
    opengeni_ref      = var.opengeni_ref
    images            = var.images
    host_secrets      = join(" ", [for name, id in local.host_secrets : "${name}=${id}"])
    setup_code_secret = google_secret_manager_secret.setup_code.id
    admin_email       = var.admin_email
    model_secret      = var.model == null ? "" : google_secret_manager_secret.model[0].id
    # A new key changes this file, so the stack applies it. The write-only
    # version number is known at plan time; the replaced version's own
    # number is not, which failed the first apply after a key change.
    model_version  = var.model == null ? "" : google_secret_manager_secret_version.model[0].secret_data_wo_version
    model_url      = nonsensitive(var.model == null ? "" : var.model.base_url)
    model_name     = nonsensitive(var.model == null ? "" : var.model.name)
    bedrock_region = ""
    bedrock_model  = ""
    bedrock_models = ""
    agent_roles    = ""
    # Sign-up by company domain and Sign in with Microsoft.
    allowed_email_domains = join(",", var.allowed_email_domains)
    microsoft_client_id   = nonsensitive(var.microsoft_sign_in == null ? "" : var.microsoft_sign_in.client_id)
    microsoft_tenant_id   = nonsensitive(var.microsoft_sign_in == null ? "" : var.microsoft_sign_in.tenant_id)
    microsoft_only        = nonsensitive(var.microsoft_sign_in == null ? "" : (var.microsoft_sign_in.only_microsoft_sign_up ? "true" : ""))
    microsoft_secret      = var.microsoft_sign_in == null ? "" : google_secret_manager_secret.microsoft[0].id
    microsoft_version     = var.microsoft_sign_in == null ? "" : google_secret_manager_secret_version.microsoft[0].secret_data_wo_version
    app_config            = ""
  })
}

resource "google_storage_bucket_object" "opengeni_vm_script" {
  bucket = google_storage_bucket.main.name
  name   = "bootstrap/opengeni-vm.sh"
  source = "${local.bootstrap}/opengeni-vm.sh"
}

# The stack machine's own host settings, when it runs sandboxes.
resource "google_storage_bucket_object" "vm_host_env" {
  count   = local.vm_host == null ? 0 : 1
  bucket  = google_storage_bucket.main.name
  name    = "hosts/${local.vm_host}.env"
  content = "${templatefile("${local.bootstrap}/templates/sandbox-host.env.tftpl", merge(local.host_env[local.vm_host], { secret = google_secret_manager_secret.vm_host[0].id }))}${local.host_extra}"
}

resource "google_compute_disk" "vm_host_state" {
  count = local.vm_host == null ? 0 : 1
  name  = "${local.vm_host}-state"
  zone  = local.zone
  type  = "pd-balanced"
  size  = var.host_state_disk_gb
}

resource "google_compute_instance" "stack" {
  name         = "${var.name_prefix}-stack"
  zone         = local.zone
  machine_type = var.stack_instance_type
  tags         = [local.stack_tag]

  boot_disk {
    initialize_params {
      image = var.image
      size  = var.stack_disk_gb
      type  = "pd-balanced"
    }
  }

  # Its own compute host: nested virtualization and a state disk.
  dynamic "advanced_machine_features" {
    for_each = local.vm_host == null ? [] : [1]
    content {
      enable_nested_virtualization = true
    }
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  dynamic "attached_disk" {
    for_each = google_compute_disk.vm_host_state
    content {
      source      = attached_disk.value.id
      device_name = "state"
    }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.main.id
    network_ip = google_compute_address.stack_internal.address
    access_config {
      nat_ip = google_compute_address.stack.address
    }
  }

  # The pods (compute-control's archive) reach this account through the
  # metadata server; its sandboxes never do: compute-host drops guest
  # traffic to link-local addresses.
  service_account {
    email  = google_service_account.stack.email
    scopes = ["cloud-platform"]
  }

  # A small, stable bootstrap: it installs the sync timer, which fetches the
  # stack's settings and opengeni-vm.sh (and its own host's, when it runs
  # sandboxes) from the bucket and applies them.
  metadata = local.metadata["stack"]

  allow_stopping_for_update = true

  lifecycle {
    # Never replace the stack (its disk holds the data): configuration
    # reaches it through the bucket. The login mode stays as created (see
    # ssh_public_key).
    ignore_changes = [boot_disk[0].initialize_params[0].image, metadata["user-data"], metadata["ssh-keys"], metadata["enable-oslogin"]]

    precondition {
      condition     = var.opengeni_vm_runs_sandboxes || var.host_count > 0
      error_message = "Sandboxes need somewhere to run: set host_count to at least 1, or opengeni_vm_runs_sandboxes = true for one machine."
    }
  }

  depends_on = [google_storage_bucket_object.stack_env, google_storage_bucket_object.opengeni_vm_script, google_storage_bucket_object.vm_host_env, google_storage_bucket_object.sandbox_host_script, google_storage_bucket_object.bundle, google_storage_bucket_object.runner, google_storage_bucket_iam_member.reads, google_secret_manager_secret_iam_member.stack, google_secret_manager_secret_iam_member.stack_model, google_secret_manager_secret_iam_member.stack_microsoft]
}
