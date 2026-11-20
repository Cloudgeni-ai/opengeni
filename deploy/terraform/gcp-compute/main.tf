# GCP hosts for Opengeni compute: the hosts' managed instance group (nested
# virtualization or bare metal), the archive bucket, the hosts' authority
# the control service issues host certificates and its own with, two
# service accounts with only what each needs, and the firewall rules between
# hosts and the control service. The control service itself
# (compute-control) runs elsewhere, for example in the Opengeni Helm chart
# (computeControl); see compute/docs/operations.md.

locals {
  labels = merge(var.labels, {
    project    = "opengeni"
    component  = "compute"
    managed_by = "terraform"
  })
  hosts_tag = "${var.name_prefix}-host"
  store     = "gs://${google_storage_bucket.archive.name}/${var.archive_prefix}"
  # One zonal group, or a regional one over distribution_policy_zones.
  regional = length(var.distribution_policy_zones) > 0
  zones    = local.regional ? var.distribution_policy_zones : [var.zone]
  group    = local.regional ? "projects/${var.project_id}/regions/${var.region}/instanceGroupManagers/${var.name_prefix}-hosts" : "projects/${var.project_id}/zones/${var.zone}/instanceGroupManagers/${var.name_prefix}-hosts"
  # The control service reached from another cluster by federation.
  federation        = var.control_federated_identity
  federated         = local.federation != null
  federated_subject = local.federated ? "system:serviceaccount:${local.federation.namespace}:${local.federation.service_account}" : ""
  # The hosts' memory profile (ADR 5): nested on nested hosts and
  # bare-metal otherwise, unless chosen.
  memory_profile = var.memory_profile != "" ? var.memory_profile : (var.nested ? "nested" : "bare-metal")
  # The memory a new host offers sandboxes, which the control service grows
  # the group by, worked out as the agent does from the kernel's MemTotal,
  # here estimated as 95 % of the machine type's memory so the estimate
  # errs low, or from the sandboxes' declared share (memory_total_mib): on
  # the nested profile its huge pages, a share of that (host-startup.sh);
  # on the bare-metal profile that less a sixteenth, at least 1 GiB.
  mem_total_mib   = var.memory_total_mib > 0 ? var.memory_total_mib : one(data.google_compute_machine_types.host.machine_types).memory_mb * 95 / 100
  host_memory_mib = local.memory_profile == "nested" ? floor(local.mem_total_mib * var.huge_pages_percent / 100 / 2) * 2 : floor(local.mem_total_mib - max(local.mem_total_mib / 16, 1024))
}

data "google_compute_machine_types" "host" {
  project = var.project_id
  zone    = var.zone
  filter  = "name = \"${var.machine_type}\""
}

resource "google_project_service" "apis" {
  for_each = toset(concat(
    ["compute.googleapis.com", "storage.googleapis.com", "iam.googleapis.com"],
    length(var.host_readable_secrets) > 0 ? ["secretmanager.googleapis.com"] : [],
    # Federation exchanges the Kubernetes token at STS, and impersonating
    # the control service account mints its tokens through IAM Credentials.
    var.control_federated_identity != null ? ["sts.googleapis.com", "iamcredentials.googleapis.com"] : [],
  ))
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

# --- Identities -------------------------------------------------------------

resource "google_service_account" "host" {
  account_id   = "${var.name_prefix}-host"
  display_name = "Opengeni compute host"
  description  = "Compute hosts: the archive bucket's objects and the secrets in host_readable_secrets, nothing else."
}

resource "google_service_account" "control" {
  account_id   = "${var.name_prefix}-control"
  display_name = "Opengeni compute control service"
  description  = "The control service: reads and sweeps the archive bucket, sizes and fences the host group."
}

# What the control service does to the group (crates/compute-control/src/group.rs),
# with its identity's token from the metadata server: read and resize the
# group, list its instances, and read, reset, stop or start one to fence it.
# It also reads the boot a host wrote to its instance's guest attributes, to
# find a machine that restarted already fenced. A regional group's own
# operations (resizing, removing an instance) are the region's.
resource "google_project_iam_custom_role" "control" {
  role_id     = replace("${var.name_prefix}_control", "-", "_")
  title       = "Opengeni compute control service"
  description = "Size and fence the compute host group."
  permissions = concat(
    [
      "compute.instanceGroupManagers.get",
      "compute.instanceGroupManagers.update",
      "compute.instances.get",
      "compute.instances.getGuestAttributes",
      "compute.instances.reset",
      "compute.instances.start",
      "compute.instances.stop",
      "compute.zoneOperations.get",
    ],
    local.regional ? ["compute.regionOperations.get"] : [],
  )
}

# Granted on the project: a dedicated project for the fleet keeps it to the
# fleet's own instances.
resource "google_project_iam_member" "control_group" {
  project = var.project_id
  role    = google_project_iam_custom_role.control.id
  member  = "serviceAccount:${google_service_account.control.email}"
}

# Growing the group creates instances that run as the host account.
resource "google_service_account_iam_member" "control_acts_as_host" {
  service_account_id = google_service_account.host.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.control.email}"
}

resource "google_service_account_iam_member" "control_workload_identity" {
  count              = var.control_workload_identity == null ? 0 : 1
  service_account_id = google_service_account.control.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.project_id}.svc.id.goog[${var.control_workload_identity.namespace}/${var.control_workload_identity.service_account}]"
}

# --- Federation (control service outside Google Cloud, no key) --------------
#
# A cluster outside Google Cloud, such as AKS, signs its pods' service
# account tokens with its OIDC issuer. The provider trusts that issuer, and
# only the control service's Kubernetes service account: Google's STS
# exchanges such a token for a federated one, which acts as the control
# service account (impersonate) or holds its roles itself. Nothing here is a
# key, and the tokens live an hour.

resource "google_iam_workload_identity_pool" "control" {
  count                     = local.federated ? 1 : 0
  project                   = var.project_id
  workload_identity_pool_id = coalesce(local.federation.pool_id, "${var.name_prefix}-control")
  display_name              = "Opengeni compute control"
  description               = "The compute control service's Kubernetes service account, outside Google Cloud."

  depends_on = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "control" {
  count                              = local.federated ? 1 : 0
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.control[0].workload_identity_pool_id
  workload_identity_pool_provider_id = local.federation.provider_id
  display_name                       = "Kubernetes service account"
  description                        = "Tokens of ${local.federated_subject} from ${local.federation.issuer_uri}."
  attribute_mapping = {
    "google.subject" = "assertion.sub"
  }
  attribute_condition = "assertion.sub == '${local.federated_subject}'"
  oidc {
    issuer_uri = local.federation.issuer_uri
  }
}

locals {
  federated_principal = local.federated ? "principal://iam.googleapis.com/${google_iam_workload_identity_pool.control[0].name}/subject/${local.federated_subject}" : ""
  # The principals that hold the control service's roles: its account, and
  # the federated principal itself when it does not impersonate it.
  control_members = concat(
    ["serviceAccount:${google_service_account.control.email}"],
    local.federated && !try(local.federation.impersonate, true) ? [local.federated_principal] : [],
  )
}

resource "google_service_account_iam_member" "control_federated" {
  count              = local.federated && try(local.federation.impersonate, true) ? 1 : 0
  service_account_id = google_service_account.control.name
  role               = "roles/iam.workloadIdentityUser"
  member             = local.federated_principal
}

# The control service's roles, held by the federated principal itself.
resource "google_project_iam_member" "control_group_federated" {
  count   = local.federated && !try(local.federation.impersonate, true) ? 1 : 0
  project = var.project_id
  role    = google_project_iam_custom_role.control.id
  member  = local.federated_principal
}

resource "google_service_account_iam_member" "control_federated_acts_as_host" {
  count              = local.federated && !try(local.federation.impersonate, true) ? 1 : 0
  service_account_id = google_service_account.host.name
  role               = "roles/iam.serviceAccountUser"
  member             = local.federated_principal
}

# --- Archive ----------------------------------------------------------------

resource "google_storage_bucket" "archive" {
  name                        = var.archive_bucket
  location                    = var.region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = var.for_tests
  labels                      = local.labels

  # Deleted objects stay recoverable for a week, past the sweep's own
  # safety age, so an operator error is undone from the bucket.
  soft_delete_policy {
    retention_duration_seconds = 604800
  }

  depends_on = [google_project_service.apis]
}

resource "google_storage_bucket_iam_member" "host_objects" {
  count  = var.host_objects_by_prefix ? 0 : 1
  bucket = google_storage_bucket.archive.name
  role   = "roles/storage.objectUser"
  member = "serviceAccount:${google_service_account.host.email}"
}

moved {
  from = google_storage_bucket_iam_member.host_objects
  to   = google_storage_bucket_iam_member.host_objects[0]
}

# With host_objects_by_prefix, hosts change only the fleet's own objects
# (archive_prefix) and read only host_read_only_prefixes, such as the host
# bundles: nothing else an operator keeps in the bucket, such as database
# dumps, is theirs to read or replace. Hosts still list the whole bucket:
# Cloud Storage authorizes listing on the bucket, and IAM conditions cannot
# test the listed prefix (that attribute exists only in credential access
# boundaries). So a host sees the names of other objects, never their
# contents; keep anything whose name is itself sensitive in another bucket.
locals {
  archive_objects = "projects/_/buckets/${google_storage_bucket.archive.name}/objects/"
  # The prefix as the archive client uses it: its non-empty segments, so
  # "archive/", "/archive" and "archive" name the same objects, and
  # "archive//staging" those under "archive/staging".
  archive_path = join("/", compact(split("/", var.archive_prefix)))
  # The client also percent-encodes some characters in a segment (such as
  # "#" or "~", non-ASCII, "." and ".."), so its objects would not match a
  # condition naming the raw prefix. Scoping accepts only segments it keeps
  # as they are.
  archive_path_kept = alltrue([
    for segment in split("/", local.archive_path) :
    can(regex("^[A-Za-z0-9._=+,;:@!$&'()-]+$", segment)) && segment != "." && segment != ".."
  ])
}

resource "google_storage_bucket_iam_member" "host_archive_objects" {
  count  = var.host_objects_by_prefix ? 1 : 0
  bucket = google_storage_bucket.archive.name
  role   = "roles/storage.objectUser"
  member = "serviceAccount:${google_service_account.host.email}"
  condition {
    title       = "fleet-objects-only"
    description = "Only objects under ${local.archive_path}/, and listing the bucket."
    expression  = "(resource.type == \"storage.googleapis.com/Object\" && resource.name.startsWith(\"${local.archive_objects}${local.archive_path}/\")) || resource.type == \"storage.googleapis.com/Bucket\""
  }

  lifecycle {
    precondition {
      condition     = local.archive_path != ""
      error_message = "host_objects_by_prefix needs a non-empty archive_prefix: without one, hosts would reach every object."
    }
    precondition {
      condition     = local.archive_path == "" || local.archive_path_kept
      error_message = "host_objects_by_prefix needs an archive_prefix of letters, digits and ._=+,;:@!$&'()- only (and no \".\" or \"..\" segment): the archive client percent-encodes other characters, so the condition would not match its objects."
    }
  }
}

resource "google_storage_bucket_iam_member" "host_read_only_objects" {
  for_each = var.host_objects_by_prefix ? toset(var.host_read_only_prefixes) : toset([])
  bucket   = google_storage_bucket.archive.name
  role     = "roles/storage.objectViewer"
  member   = "serviceAccount:${google_service_account.host.email}"
  condition {
    title       = "read-only-${trimsuffix(replace(each.value, "/[^A-Za-z0-9_-]/", "-"), "-")}"
    description = "Read only objects under ${each.value}."
    expression  = "resource.type == \"storage.googleapis.com/Object\" && resource.name.startsWith(${jsonencode("${local.archive_objects}${each.value}")})"
  }

  lifecycle {
    precondition {
      condition     = trimspace(each.value) != ""
      error_message = "host_read_only_prefixes may not hold a blank prefix: it would let hosts read every object in the bucket. Leave the list empty to grant no read-only prefixes."
    }
  }
}

resource "google_storage_bucket_iam_member" "control_objects" {
  bucket = google_storage_bucket.archive.name
  role   = "roles/storage.objectUser"
  member = "serviceAccount:${google_service_account.control.email}"
}

resource "google_storage_bucket_iam_member" "control_objects_federated" {
  count  = local.federated && !try(local.federation.impersonate, true) ? 1 : 0
  bucket = google_storage_bucket.archive.name
  role   = "roles/storage.objectUser"
  member = local.federated_principal
}

# --- Certificates -----------------------------------------------------------
#
# The hosts' authority: a key and a self-signed certificate the control
# service holds (ca.key and ca.crt of computeControl.hostsTls.secretName).
# The service issues its own host-endpoint certificate from it, in memory
# for a week and anew every day, and each host's, for the instance name
# the host's identity token proves. Hosts trust the authority's certificate
# alone (and previous_host_authority_pem while one is replaced), from the
# instance template's metadata. By default Terraform makes the authority,
# so its key lives in this state and the service's Secret, never in the
# service's database. With host_authority_pem the authority is made outside
# Terraform (compute-control new-host-authority) and its key is never in
# this state: only the certificate is. Replace it as operations.md, Keys
# and certificates says.

locals {
  authority_in_state = var.host_authority_pem == ""
  host_authority_pem = local.authority_in_state ? tls_self_signed_cert.authority[0].cert_pem : var.host_authority_pem
  # What hosts trust: the current authority, and the one being retired while
  # it is replaced, each ending in a newline, so two certificates never run
  # together on one line (a PEM given without its last newline would).
  host_trust_pem = join("", [for pem in compact([local.host_authority_pem, var.previous_host_authority_pem]) : "${trimspace(pem)}\n"])
}

resource "tls_private_key" "authority" {
  count       = local.authority_in_state ? 1 : 0
  algorithm   = "ECDSA"
  ecdsa_curve = "P256"
}

moved {
  from = tls_private_key.authority
  to   = tls_private_key.authority[0]
}

resource "tls_self_signed_cert" "authority" {
  count                 = local.authority_in_state ? 1 : 0
  private_key_pem       = tls_private_key.authority[0].private_key_pem
  is_ca_certificate     = true
  validity_period_hours = 87600
  allowed_uses          = ["cert_signing", "crl_signing"]

  subject {
    organization = "Opengeni compute"
    common_name  = "${var.name_prefix} hosts"
  }
}

moved {
  from = tls_self_signed_cert.authority
  to   = tls_self_signed_cert.authority[0]
}

# The secrets the hosts' prelude may read (host_readable_secrets).
resource "google_secret_manager_secret_iam_member" "host_reads" {
  for_each  = toset(var.host_readable_secrets)
  project   = var.project_id
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.host.email}"

  depends_on = [google_project_service.apis]
}

# --- Network ----------------------------------------------------------------

resource "google_compute_firewall" "control_to_hosts" {
  name          = "${var.name_prefix}-control-to-hosts"
  network       = var.network.network
  direction     = "INGRESS"
  source_ranges = var.control_source_ranges
  target_tags   = [local.hosts_tag]
  allow {
    protocol = "tcp"
    ports    = ["7443"]
  }
}

resource "google_compute_firewall" "hosts_to_control" {
  count       = length(var.control_target_tags) > 0 ? 1 : 0
  name        = "${var.name_prefix}-hosts-to-control"
  network     = var.network.network
  direction   = "INGRESS"
  source_tags = [local.hosts_tag]
  target_tags = var.control_target_tags
  allow {
    protocol = "tcp"
    ports    = [tostring(var.control_hosts_port)]
  }
}

resource "google_compute_firewall" "ssh_to_hosts" {
  count         = length(var.ssh_source_ranges) > 0 ? 1 : 0
  name          = "${var.name_prefix}-ssh-to-hosts"
  network       = var.network.network
  direction     = "INGRESS"
  source_ranges = var.ssh_source_ranges
  target_tags   = [local.hosts_tag]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

# --- Hosts ------------------------------------------------------------------

resource "google_compute_instance_template" "host" {
  name_prefix      = "${var.name_prefix}-host-"
  machine_type     = var.machine_type
  min_cpu_platform = var.min_cpu_platform == "" ? null : var.min_cpu_platform
  tags             = [local.hosts_tag]
  labels           = local.labels

  # Only where hosts nest or set threads per core: bare-metal machine types
  # take no advanced machine features, and leaving the block out is the same
  # as turning nested virtualization off with the machine type's default
  # threads per core.
  dynamic "advanced_machine_features" {
    for_each = var.nested || var.threads_per_core != null ? [1] : []
    content {
      enable_nested_virtualization = var.nested
      threads_per_core             = var.threads_per_core
    }
  }

  disk {
    source_image = var.boot_image
    disk_size_gb = var.boot_disk_gb
    disk_type    = var.boot_disk_type
    boot         = true
    auto_delete  = true
  }

  dynamic "disk" {
    for_each = range(var.state_disk.local_ssd_count)
    content {
      type         = "SCRATCH"
      disk_type    = "local-ssd"
      interface    = "NVME"
      disk_size_gb = 375
    }
  }

  dynamic "disk" {
    for_each = var.state_disk.local_ssd_count == 0 ? [1] : []
    content {
      device_name  = "state"
      disk_type    = var.state_disk.pd_type
      disk_size_gb = var.state_disk.pd_size_gb
      auto_delete  = true
      boot         = false
    }
  }

  # The machine's other work's disks (extra_disks), which compute leaves
  # alone: the startup script takes only the local SSDs or the "state" disk.
  dynamic "disk" {
    for_each = var.extra_disks
    content {
      device_name  = disk.value.device_name
      disk_type    = disk.value.type
      disk_size_gb = disk.value.size_gb
      auto_delete  = true
      boot         = false
    }
  }

  network_interface {
    network    = var.network.network
    subnetwork = var.network.subnetwork
    nic_type   = var.nic_type == "" ? null : var.nic_type
    dynamic "access_config" {
      for_each = var.assign_external_ip ? [1] : []
      content {}
    }
  }

  service_account {
    email  = google_service_account.host.email
    scopes = ["cloud-platform"]
  }

  scheduling {
    # Bare-metal machines cannot live-migrate. A host that restarts comes
    # back as a fresh registration; the fleet fences what it ran (ADR 18),
    # or finds it fenced already by the new boot the host writes to its
    # guest attributes.
    on_host_maintenance = var.nested ? "MIGRATE" : "TERMINATE"
    automatic_restart   = true
  }

  dynamic "shielded_instance_config" {
    for_each = var.shielded_vm ? [1] : []
    content {
      enable_secure_boot          = true
      enable_vtpm                 = true
      enable_integrity_monitoring = true
    }
  }

  metadata = merge({
    # OS Login decides who may SSH; keys in the project's metadata never
    # reach a host.
    block-project-ssh-keys   = "true"
    enable-oslogin           = "TRUE"
    enable-guest-attributes  = "TRUE"
    compute-bundle-url       = var.host_bundle.url
    compute-bundle-sha256    = var.host_bundle.sha256
    compute-control          = var.control_url
    compute-store            = local.store
    compute-base-image       = var.base_image_ref
    compute-host-authority   = local.host_trust_pem
    compute-memory-profile   = local.memory_profile
    compute-huge-pages-pct   = tostring(var.huge_pages_percent)
    compute-machine          = var.machine
    compute-memory-total-mib = var.memory_total_mib > 0 ? tostring(var.memory_total_mib) : ""
    compute-host-args        = var.host_args
    compute-prelude          = var.host_startup_prelude
    compute-advertise        = var.advertise_interface
    compute-advertise-public = var.advertise_public_address ? "true" : "false"
    startup-script           = file("${path.module}/host-startup.sh")
    },
    # The journal reaches the serial console (the GCE image forwards it);
    # this sends the console to Cloud Logging, with nothing running on the
    # host. Off leaves the key out, so a project-wide setting still applies.
    var.journal_to_cloud_logging ? { serial-port-logging-enable = "TRUE" } : {},
  )

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = !var.advertise_public_address || (var.assign_external_ip && var.advertise_interface == "")
      error_message = "advertise_public_address needs assign_external_ip, and an empty advertise_interface."
    }

    precondition {
      condition     = var.machine != "shared" || var.memory_total_mib > 0
      error_message = "A shared machine needs memory_total_mib, the sandboxes' share of its memory (compute ADR 26)."
    }
  }
}

# One zonal group (the default), or a regional one spread over
# distribution_policy_zones: the control service sizes and fences either.
resource "google_compute_instance_group_manager" "hosts" {
  count              = local.regional ? 0 : 1
  name               = "${var.name_prefix}-hosts"
  zone               = var.zone
  base_instance_name = "${var.name_prefix}-host"
  target_size        = var.initial_hosts

  version {
    instance_template = google_compute_instance_template.host.self_link
  }

  # A new template reaches running hosts only as the operator replaces
  # them, each drained first, never all at once; or, when it changes only
  # their metadata (such as the bundle), as the operator refreshes each to
  # it and upgrades it in place (operations.md, Upgrades).
  update_policy {
    type                  = "OPPORTUNISTIC"
    minimal_action        = "REPLACE"
    max_surge_fixed       = 1
    max_unavailable_fixed = 0
  }

  # No auto-healing: the control service decides when a host is lost and
  # fences it; a group that recreated instances on its own would race it.

  lifecycle {
    # The control service sizes the group.
    ignore_changes = [target_size]
  }
}

# The zonal group was a single resource before regional groups existed.
moved {
  from = google_compute_instance_group_manager.hosts
  to   = google_compute_instance_group_manager.hosts[0]
}

resource "google_compute_region_instance_group_manager" "hosts" {
  count                     = local.regional ? 1 : 0
  name                      = "${var.name_prefix}-hosts"
  region                    = var.region
  distribution_policy_zones = var.distribution_policy_zones
  # As even as the zones allow, but a zone short of machines does not stop
  # the group growing in the others.
  distribution_policy_target_shape = "BALANCED"
  base_instance_name               = "${var.name_prefix}-host"
  target_size                      = var.initial_hosts

  version {
    instance_template = google_compute_instance_template.host.self_link
  }

  # As the zonal group's. A regional group surges or takes down a whole
  # number of instances per zone, so its surge is one per zone. It never
  # moves instances between zones by itself (redistribution NONE): that
  # would delete hosts holding sandboxes behind the control service's back.
  update_policy {
    type                         = "OPPORTUNISTIC"
    minimal_action               = "REPLACE"
    instance_redistribution_type = "NONE"
    max_surge_fixed              = length(var.distribution_policy_zones)
    max_unavailable_fixed        = 0
  }

  lifecycle {
    # The control service sizes the group.
    ignore_changes = [target_size]
  }
}
