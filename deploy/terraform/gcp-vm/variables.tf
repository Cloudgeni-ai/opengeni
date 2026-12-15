variable "project" {
  description = "Google Cloud project to deploy into. It needs the Compute Engine, Cloud Storage, Secret Manager and IAM APIs enabled."
  type        = string
}

variable "name_prefix" {
  description = "Prefix of every resource name; also the stack's label."
  type        = string
  default     = "opengeni"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,20}$", var.name_prefix))
    error_message = "name_prefix must be 2-21 lowercase letters, digits or dashes, starting with a letter."
  }
}

variable "region" {
  description = "Compute Engine region, for example europe-west4."
  type        = string
}

variable "zone" {
  description = "Zone of every machine, in region (for example europe-west4-a). It must offer the machine types (an Intel series with nested virtualization, such as N2 or C3)."
  type        = string

  validation {
    condition     = startswith(var.zone, "${var.region}-")
    error_message = "zone must be a zone of region, for example ${var.region}-a."
  }
}

variable "labels" {
  description = "Extra labels on every resource."
  type        = map(string)
  default     = {}
}

variable "allowed_cidrs" {
  description = "Addresses that may open Opengeni (HTTPS) and SSH."
  type        = list(string)

  validation {
    condition     = length(var.allowed_cidrs) > 0 && !contains(var.allowed_cidrs, "0.0.0.0/0")
    error_message = "allowed_cidrs must list your own addresses; 0.0.0.0/0 is refused."
  }
}

variable "admin_email" {
  description = "Your email address: the one account that may sign up, created with the setup code (setup_code_command). It is also the only address that can sign in, so changing it later locks out the existing account."
  type        = string

  validation {
    # The app's own email check (a stricter subset: no quotes), so an address
    # accepted here can't stop the app from starting.
    condition     = can(regex("^[A-Za-z0-9_+-]([A-Za-z0-9_+.-]*[A-Za-z0-9_+-])?@([A-Za-z0-9][A-Za-z0-9-]*\\.)+[A-Za-z]{2,}$", var.admin_email)) && !strcontains(var.admin_email, "..")
    error_message = "admin_email must be one plain ASCII email address, for example you@example.com."
  }
}

variable "allowed_email_domains" {
  description = "Company domains, such as example.com (an exact match, no subdomains), whose people may also sign up with Sign in with Microsoft. Needs microsoft_sign_in: the stack sends no email, so Microsoft is what proves the address. Empty: only admin_email."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for d in var.allowed_email_domains : can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", d))])
    error_message = "allowed_email_domains lists lowercase domains such as example.com (no @ and no wildcards)."
  }

  validation {
    condition     = length(var.allowed_email_domains) == 0 || nonsensitive(var.microsoft_sign_in != null)
    error_message = "allowed_email_domains needs microsoft_sign_in: the stack sends no email, so only Microsoft can prove an address at the domain."
  }
}

variable "microsoft_sign_in" {
  description = "Optional Sign in with Microsoft: an Entra app registration's Application (client) ID and client secret, its Directory (tenant) ID for an app in your tenant only (empty: any tenant), and only_microsoft_sign_up to create new accounts only with Microsoft. Register the redirect URI https://opengeni.<domain>/v1/auth/callback/microsoft (docs/self-hosting.md#sign-in-with-microsoft--entra-id)."
  type = object({
    client_id              = string
    client_secret          = string
    tenant_id              = optional(string, "")
    only_microsoft_sign_up = optional(bool, false)
  })
  default   = null
  sensitive = true

  validation {
    condition     = var.microsoft_sign_in == null || (can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.microsoft_sign_in.client_id)) && (var.microsoft_sign_in.tenant_id == "" || can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.microsoft_sign_in.tenant_id))) && var.microsoft_sign_in.client_secret != "")
    error_message = "microsoft_sign_in needs the Application (client) ID and Directory (tenant) ID as GUIDs, and a client secret."
  }
}

variable "public_identity_documents" {
  description = "Open HTTPS to everyone for the organization identity documents only (OpenID configuration and keys), so clouds can trust workspace identities Opengeni issues (docs/credentials.md, Cloud identities). Every other path still answers only allowed_cidrs."
  type        = bool
  default     = false
}

variable "image" {
  description = "Ubuntu 24.04 image for all machines (a family or an image). Later applies keep the machines on the image they started with."
  type        = string
  default     = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
}

variable "ssh_public_key" {
  description = "Optional OpenSSH public key for the ubuntu user on all machines, with SSH open to allowed_cidrs (so it needs at least one). Without it, output shell_commands opens a shell through Identity-Aware Proxy."
  type        = string
  default     = ""

  validation {
    condition     = var.ssh_public_key == "" || length(var.allowed_cidrs) > 0
    error_message = "ssh_public_key opens SSH only to allowed_cidrs; add your address there."
  }
}

variable "domain" {
  description = "DNS name suffix the stack serves under (opengeni.<domain>, relay.<domain>, files.<domain>, nats.<domain>), each pointing at the stack's address. Empty: <address>.sslip.io. Certificates come from Let's Encrypt over port 80."
  type        = string
  default     = ""
}

variable "vpc_cidr" {
  description = "Range of the network this module creates; its subnet is the first /24."
  type        = string
  default     = "10.80.0.0/16"
}

variable "stack_instance_type" {
  description = "The Opengeni machine: k3s with the chart's single-node profile and compute-control (and the compute host with opengeni_vm_runs_sandboxes; then an Intel type with nested virtualization, n2-standard-8 for 3 awake sandboxes, n2-standard-4 at least for 1)."
  type        = string
  default     = "n2-standard-4"
}

variable "stack_disk_gb" {
  description = "Boot disk of the Opengeni machine (images, Postgres, Garage, Temporal)."
  type        = number
  default     = 80
}

variable "host_count" {
  description = "Separate compute sandbox hosts. Each is a fixed instance with its own name and first certificate. 0 with opengeni_vm_runs_sandboxes for one machine."
  type        = number
  default     = 1

  validation {
    condition     = var.host_count >= 0 && floor(var.host_count) == var.host_count
    error_message = "host_count must be a whole number, 0 or more."
  }
}

variable "opengeni_vm_runs_sandboxes" {
  description = "One machine for everything: the stack machine also runs the compute host, with nested virtualization and its own state disk (host_state_disk_gb). Fixed after the first apply."
  type        = bool
  default     = false
}

variable "opengeni_vm_huge_pages_percent" {
  description = "With opengeni_vm_runs_sandboxes: share of the stack machine's memory reserved as huge pages for sandboxes; the rest stays with Opengeni (k3s, Postgres, Temporal, the app)."
  type        = number
  default     = 45

  validation {
    condition     = var.opengeni_vm_huge_pages_percent >= 10 && var.opengeni_vm_huge_pages_percent <= 70
    error_message = "opengeni_vm_huge_pages_percent must be between 10 and 70: Opengeni needs the rest."
  }
}

variable "host_instance_type" {
  description = "Compute sandbox host type: an Intel series with nested virtualization (N2, N1, C2, C3; n2-standard-2 is the smallest that holds one awake 4 GiB sandbox)."
  type        = string
  default     = "n2-standard-2"
}

variable "host_state_disk_gb" {
  description = "Each host's state disk (sandbox disks, images, snapshots), a pd-balanced disk. Fixed after the first apply."
  type        = number
  default     = 100
}

variable "huge_pages_percent" {
  description = "Share of a host's memory reserved as 2 MiB huge pages for guests (nested memory profile)."
  type        = number
  default     = 85
}

variable "host_args" {
  description = "Further compute-host serve flags for every host, including the stack machine's own with opengeni_vm_runs_sandboxes, space separated: --reach, --offer, --block and --dns, such as --reach api.internal.example.com:443 for each private destination sandboxes may open, like a Private Service Connect endpoint or an internal load balancer (compute/docs/operations.md, Network). A host resolves a --reach name with its own resolver when its agent starts, so Cloud DNS private zones visible to the VPC work. Flags the install already sets (--memory-profile, --network, --root, --store, --fleet-*, ...) are refused, since a repeated one stops the agent."
  type        = string
  default     = ""

  validation {
    condition     = can(regex("^[A-Za-z0-9 ._:,=/@+-]*$", var.host_args))
    error_message = "host_args may only contain letters, digits, spaces and ._:,=/@+- (no quotes or shell characters)."
  }

  validation {
    condition     = !can(regex("(^|\\s)--(socket|root|firecracker|jailer|kernel|base-image|guest|store|restore-notice-port|template-ready-port|network|memory-profile|fleet-[a-z-]+)(\\s|=|$)", var.host_args))
    error_message = "host_args may not repeat a flag the install already sets (--memory-profile, --network, --root, --store, --fleet-* and the like); the agent would not start."
  }
}

variable "host_bundle" {
  description = "The compute host bundle (compute-host-<version>-x86_64-linux.tar.gz from the compute release workflow): a local file uploaded to the bucket, and its SHA-256."
  type = object({
    path   = string
    sha256 = string
  })
}

variable "opengeni_ref" {
  description = "Commit of Cloudgeni-ai/opengeni whose Helm chart and k3s bootstrap the stack installs. Match it to the images."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{40}$", var.opengeni_ref))
    error_message = "opengeni_ref must be a full commit SHA."
  }
}

variable "images" {
  description = "Images: the Opengeni tag (api, worker, web, relay), the compute-control tag, the sandbox and desktop images by digest, and the host's base image by digest."
  type = object({
    opengeni_tag        = string
    compute_control_tag = string
    sandbox             = string
    desktop             = string
    host_base           = string
  })
}

variable "model" {
  description = "Optional OpenAI-compatible model endpoint set at install (base URL, model name, API key). Null: connect a model in Settings after install."
  type = object({
    base_url = string
    name     = string
    api_key  = string
  })
  default   = null
  sensitive = true
}
