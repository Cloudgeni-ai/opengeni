variable "project_id" {
  description = "GCP project the host fleet runs in."
  type        = string
}

variable "name_prefix" {
  description = "Prefix of every resource this root creates."
  type        = string
  default     = "opengeni-compute"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,24}$", var.name_prefix))
    error_message = "name_prefix must start with a lowercase letter and hold 3-25 lowercase letters, digits or hyphens."
  }
}

variable "region" {
  description = "Region of the archive bucket and the hosts."
  type        = string
  default     = "europe-west4"
}

variable "zone" {
  description = "Zone of the hosts' managed instance group when distribution_policy_zones is empty (one zonal group); otherwise only where the machine type is looked up, so one of those zones."
  type        = string
  default     = "europe-west4-a"
}

variable "distribution_policy_zones" {
  description = "Zones of var.region a regional host group spreads its hosts over, such as [\"europe-west4-a\", \"europe-west4-b\", \"europe-west4-c\"], so losing a zone loses only its hosts. Empty (the default): one zonal group in var.zone. Switching between the two replaces the group and so every host: drain a running fleet first (compute/docs/operations.md)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for zone in var.distribution_policy_zones : startswith(zone, "${var.region}-")])
    error_message = "distribution_policy_zones must be zones of var.region."
  }
}

variable "labels" {
  description = "Labels added to every labelled resource."
  type        = map(string)
  default     = {}
}

variable "network" {
  description = "Existing VPC network and subnetwork the hosts join (self links or names)."
  type = object({
    network    = string
    subnetwork = string
  })
  default = {
    network    = "default"
    subnetwork = "default"
  }
}

variable "assign_external_ip" {
  description = "Give hosts ephemeral public addresses, which then carry their traffic to the internet (registries, Firecracker downloads, sandboxes' traffic) instead of Cloud NAT. Needed for advertise_public_address. Sandboxes are never let reach a host through its public address."
  type        = bool
  default     = false
}

variable "advertise_public_address" {
  description = "Each host gives the control service its public address to dial (port 7443) instead of its VPC address: for a control service outside this network, such as in another cloud. Needs assign_external_ip and no advertise_interface; set control_source_ranges to the addresses the service connects from. Either way the service and hosts accept only each other's certificates of the hosts' authority."
  type        = bool
  default     = false
}

variable "machine_type" {
  description = "Host machine type. Nested virtualization needs an Intel family such as n2 or c3; bare-metal types (*-metal, such as c3-highmem-192-metal or c4d-highmem-384-metal) run the bare-metal memory profile, with nested = false, shielded_vm = false, nic_type = \"IDPF\" and a Hyperdisk boot_disk_type."
  type        = string
  default     = "n2-standard-16"
}

variable "min_cpu_platform" {
  description = "Minimum CPU platform, for consistent snapshot CPU features across the group. Empty: none, as for a machine type whose platform is fixed (bare metal, AMD families)."
  type        = string
  default     = "Intel Cascade Lake"
}

variable "nested" {
  description = "Hosts are VMs with nested virtualization. False for bare-metal machine types."
  type        = bool
  default     = true
}

variable "threads_per_core" {
  description = "Hardware threads per physical core: 1 turns simultaneous multithreading off, so no two sandboxes' processors ever share a core (closing the cross-thread side channels, TAA and MMIO Stale Data among them, that SMT leaves open), at the cost of half the machine type's vCPUs for the same price. Null keeps the machine type's default (2). Changing it replaces the instance template."
  type        = number
  default     = null
  validation {
    condition     = var.threads_per_core == null || contains([1, 2], var.threads_per_core)
    error_message = "threads_per_core is 1, 2 or null."
  }
}

variable "memory_profile" {
  description = "How hosts back guest memory (compute ADR 5): nested (2 MiB huge pages, which make memory faults under nesting far cheaper, but cannot be compressed or ballooned back, so every awake sandbox is booked at its full size) or bare-metal (4 KiB pages, ballooning and compression, so a sandbox is booked at its request and may use more up to its size). Empty: nested on nested hosts, bare-metal otherwise. bare-metal on a nested host gives sandboxes requests below their size and the Compressed level, at the cost of slower memory faults."
  type        = string
  default     = ""

  validation {
    condition     = contains(["", "nested", "bare-metal"], var.memory_profile)
    error_message = "memory_profile must be empty, nested or bare-metal."
  }
}

variable "huge_pages_percent" {
  description = "Share of a host's memory reserved as 2 MiB huge pages for guest memory on the nested memory profile; the rest is left to the agent, VMMs, pagers and the page cache."
  type        = number
  default     = 85

  validation {
    condition     = var.huge_pages_percent >= 10 && var.huge_pages_percent <= 92
    error_message = "huge_pages_percent must be between 10 and 92."
  }
}

variable "boot_image" {
  description = "Boot image of the hosts."
  type        = string
  default     = "projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64"
}

variable "boot_disk_gb" {
  description = "Boot disk size; Firecracker, the kernel, the agent's releases and logs live there."
  type        = number
  default     = 50
}

variable "boot_disk_type" {
  description = "Boot disk type. Machine families that take only Hyperdisk (C4, C4D, bare metal) need hyperdisk-balanced."
  type        = string
  default     = "pd-balanced"
}

variable "shielded_vm" {
  description = "Boot hosts as Shielded VMs (secure boot, vTPM, integrity monitoring). Bare-metal machine types do not support it: false there."
  type        = bool
  default     = true
}

variable "nic_type" {
  description = "Network interface type, such as IDPF, which bare-metal machine types need, or GVNIC. Empty: the machine type's default."
  type        = string
  default     = ""
}

variable "machine" {
  description = "dedicated: compute has the machine to itself. shared: the machine also runs other work, such as VMs the operator starts beside compute (compute ADR 26): the guard feeds its own service's watchdog instead of the machine's, so a fence kills compute's VMs and never resets the machine, and the sandboxes use only memory_total_mib of its memory."
  type        = string
  default     = "dedicated"

  validation {
    condition     = contains(["dedicated", "shared"], var.machine)
    error_message = "machine must be dedicated or shared."
  }
}

variable "memory_total_mib" {
  description = "The sandboxes' share of each host's memory in MiB (COMPUTE_MEMORY_TOTAL_MIB), leaving the rest to the machine's other work. Required when machine is shared; 0: all of it."
  type        = number
  default     = 0

  validation {
    condition     = var.memory_total_mib >= 0 && floor(var.memory_total_mib) == var.memory_total_mib
    error_message = "memory_total_mib must be a whole number of MiB, 0 for all of the host's memory."
  }
}

variable "extra_disks" {
  description = "Further persistent disks attached to each host by device name (/dev/disk/by-id/google-<device_name>), which compute leaves alone: for the machine's other work on a shared machine, such as another VM's disk. Deleted with the instance."
  type = list(object({
    device_name = string
    type        = optional(string, "hyperdisk-balanced")
    size_gb     = number
  }))
  default = []

  validation {
    condition     = alltrue([for disk in var.extra_disks : !contains(["state", "persistent-disk-0"], disk.device_name)])
    error_message = "extra_disks may not use the device names state or persistent-disk-0, which the host uses itself."
  }
}

variable "state_disk" {
  description = "The state volume at /var/lib/compute: local NVMe SSDs (count of 375 GB disks, striped), or a persistent disk (type and size). Sandboxes' working copies live there; archives go to the bucket."
  type = object({
    local_ssd_count = optional(number, 0)
    pd_type         = optional(string, "pd-ssd")
    pd_size_gb      = optional(number, 500)
  })
  default = {}
}

variable "initial_hosts" {
  description = "Hosts the group starts with. Afterwards the control service sizes the group (Terraform ignores its target size)."
  type        = number
  default     = 3
}

variable "host_bundle" {
  description = "The host agent bundle (compute-host-<version>-x86_64-linux.tar.gz from a compute release) as a gs:// or https:// URL, and its SHA-256."
  type = object({
    url    = string
    sha256 = string
  })

  validation {
    condition     = can(regex("^(gs|https)://", var.host_bundle.url)) && can(regex("^[0-9a-f]{64}$", var.host_bundle.sha256))
    error_message = "host_bundle.url must be gs:// or https://, and host_bundle.sha256 a lowercase SHA-256."
  }
}

variable "base_image_ref" {
  description = "OCI image, by digest, each host builds its base image from (sandboxes that name no image)."
  type        = string

  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.base_image_ref))
    error_message = "base_image_ref must name its image by digest."
  }
}

variable "control_url" {
  description = "The control service's host endpoint hosts dial, such as https://compute-control.example.com:8443: computeControl.hostUrl in the Helm chart, exactly. The service's certificate is for its host, and hosts' identity tokens are for it."
  type        = string
}

variable "previous_host_authority_pem" {
  description = "While the hosts' authority is replaced: the authority being retired (its certificate, PEM), which new hosts trust beside the current one. Empty otherwise. See operations.md, Keys and certificates."
  type        = string
  default     = ""
}

variable "host_authority_pem" {
  description = "The hosts' authority's certificate (PEM), made outside Terraform with compute-control new-host-authority, whose key goes only into the control service's Secret: the key then never enters Terraform state. Empty: Terraform makes the authority and keeps its key in state. See operations.md, Keys and certificates."
  type        = string
  default     = ""
  validation {
    condition     = var.host_authority_pem == "" || (startswith(trimspace(var.host_authority_pem), "-----BEGIN CERTIFICATE-----") && length(regexall("-----BEGIN ", var.host_authority_pem)) == length(regexall("-----BEGIN CERTIFICATE-----", var.host_authority_pem)))
    error_message = "host_authority_pem holds PEM certificates only, never a key."
  }
}

variable "control_source_ranges" {
  description = "Addresses the control service reaches hosts from (port 7443), such as the cluster's pod or node ranges, or with advertise_public_address the public addresses it connects from."
  type        = list(string)
}

variable "control_target_tags" {
  description = "Network tags of the machines serving the control service's host endpoint, when it runs on GCE or GKE nodes in this network: hosts are let in to control_hosts_port there. Empty: no rule."
  type        = list(string)
  default     = []
}

variable "control_hosts_port" {
  description = "Port of the control service's host endpoint on control_target_tags machines (8443, or the NodePort)."
  type        = number
  default     = 8443
}

variable "ssh_source_ranges" {
  description = "Addresses allowed to SSH to hosts. Empty: no SSH rule."
  type        = list(string)
  default     = []
}

variable "host_args" {
  description = "Further compute-host serve flags, space separated, such as --otlp-endpoint http://collector:4318 --canary-every 10m, or --reach api.internal:443 for each private destination sandboxes may open (compute/docs/operations.md, Security)."
  type        = string
  default     = ""
}

variable "host_startup_prelude" {
  description = "A shell script each host runs as root at every boot, before it installs or reaches the network for anything else: for example joining an overlay network that the control service and Opengeni are reached on. It runs again on every attempt, so it must be safe to repeat. Empty: none."
  type        = string
  default     = ""
}

variable "journal_to_cloud_logging" {
  description = "Ship each host's journal, which its serial console carries, to Cloud Logging (serial port logging), so the host agent's log outlives the host and can be read without its console: `gcloud logging read 'logName=\"projects/<project>/logs/serialconsole.googleapis.com%2Fserial_port_1_output\"'` (compute/docs/operations.md, Observing). It runs nothing on the host. Set false where an organization policy (compute.disableSerialPortLogging) forbids it."
  type        = bool
  default     = true
}

variable "advertise_interface" {
  description = "Network interface whose IPv4 address each host gives the control service to dial (port 7443), waiting up to two minutes for it: for example tailscale0 when the service reaches hosts over an overlay network. Empty: the host's VPC address."
  type        = string
  default     = ""
}

variable "host_readable_secrets" {
  description = "Secret Manager secret IDs in this project that the hosts' service account may read, so the prelude can fetch credentials (such as an overlay network's join key) instead of carrying them in instance metadata."
  type        = list(string)
  default     = []
}

variable "archive_bucket" {
  description = "Name of the archive bucket to create (globally unique)."
  type        = string
}

variable "archive_prefix" {
  description = "Prefix of the fleet's objects in the bucket."
  type        = string
  default     = "archive"
}

variable "host_objects_by_prefix" {
  description = "Let hosts change only objects under archive_prefix, and read only those under host_read_only_prefixes, instead of every object in the bucket. Hosts can still list every object name in the bucket (IAM conditions cannot limit listing by prefix). Needs everything hosts fetch from the bucket (such as the host bundle) under one of those prefixes."
  type        = bool
  default     = false
}

variable "host_read_only_prefixes" {
  description = "With host_objects_by_prefix: object prefixes in the bucket hosts may read but never change, such as where host bundles are kept."
  type        = list(string)
  default     = ["bundles/"]
}

variable "control_workload_identity" {
  description = "Kubernetes service account the control service runs as on GKE, bound to its Google service account through Workload Identity. Null when the service runs elsewhere (then run it as the control service account, for example as a VM's identity)."
  type = object({
    namespace       = string
    service_account = string
  })
  default = null
}

variable "control_federated_identity" {
  description = "Kubernetes service account the control service runs as in a cluster outside Google Cloud (such as AKS, with its OIDC issuer on), given the control service account's access through Workload Identity Federation, with no key: a pool and an OIDC provider trusting issuer_uri, taking tokens of that service account only. impersonate (the default) lets it act as the control service account; false grants the control service account's roles to the federated principal itself. Null (the default): no federation. The control_federation output configures the Helm chart's computeControl.gcpFederation."
  type = object({
    issuer_uri      = string
    namespace       = string
    service_account = string
    pool_id         = optional(string)
    provider_id     = optional(string, "kubernetes")
    impersonate     = optional(bool, true)
  })
  default = null
}

variable "for_tests" {
  description = "Let terraform destroy remove the bucket with its objects. Never in production."
  type        = bool
  default     = false
}
