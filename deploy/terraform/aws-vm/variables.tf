variable "name_prefix" {
  description = "Prefix of every resource name; also the stack's tag."
  type        = string
  default     = "opengeni"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,20}$", var.name_prefix))
    error_message = "name_prefix must be 2-21 lowercase letters, digits or dashes, starting with a letter."
  }
}

variable "region" {
  description = "AWS region. It must offer the host instance type with nested virtualization (C8i, M8i, R8i)."
  type        = string
}

variable "tags" {
  description = "Extra tags on every resource."
  type        = map(string)
  default     = {}
}

variable "allowed_cidrs" {
  description = "Addresses that may open Opengeni (HTTPS) and SSH. Opengeni runs in local access mode here: anyone who reaches it acts as its one built-in person, so keep this to your own network."
  type        = list(string)

  validation {
    condition     = length(var.allowed_cidrs) > 0 && !contains(var.allowed_cidrs, "0.0.0.0/0")
    error_message = "allowed_cidrs must list your own addresses; 0.0.0.0/0 is refused."
  }
}

variable "ami_id" {
  description = "Ubuntu 24.04 image for both machines. Empty: the newest Canonical image. Pin it so a re-apply does not replace the machines."
  type        = string
  default     = ""
}

variable "ssh_public_key" {
  description = "Optional OpenSSH public key for the ubuntu user on both machines. Empty: no key pair (use EC2 Instance Connect or SSM)."
  type        = string
  default     = ""
}

variable "domain" {
  description = "DNS name suffix the stack serves under (opengeni.<domain>, relay.<domain>, files.<domain>, nats.<domain>), each pointing at the stack's address. Empty: <address>.sslip.io. Certificates come from Let's Encrypt over port 80."
  type        = string
  default     = ""
}

variable "vpc_cidr" {
  description = "CIDR of the VPC this module creates."
  type        = string
  default     = "10.80.0.0/16"
}

variable "stack_instance_type" {
  description = "The Opengeni machine: k3s with the chart's single-node profile and compute-control."
  type        = string
  default     = "m7i.xlarge"
}

variable "stack_disk_gb" {
  description = "Root disk of the Opengeni machine (images, Postgres, Garage, Temporal)."
  type        = number
  default     = 80
}

variable "host_count" {
  description = "Compute sandbox hosts. Each is a fixed instance with its own name and first certificate; compute-control cannot grow an AWS group yet."
  type        = number
  default     = 1
}

variable "host_instance_type" {
  description = "Compute sandbox host type, launched with nested virtualization: C8i, M8i or R8i (m8i.large is the smallest that holds one awake 4 GiB sandbox)."
  type        = string
  default     = "m8i.large"

  validation {
    condition     = can(regex("^(c8i|m8i|r8i)(-flex)?\\.", var.host_instance_type)) || can(regex("\\.metal", var.host_instance_type))
    error_message = "host_instance_type must be a C8i, M8i or R8i type (nested virtualization) or a .metal type."
  }
}

variable "host_state_disk_gb" {
  description = "The host's state volume (sandbox disks, images, snapshots), a gp3 EBS volume."
  type        = number
  default     = 100
}

variable "huge_pages_percent" {
  description = "Share of a host's memory reserved as 2 MiB huge pages for guests (nested memory profile)."
  type        = number
  default     = 85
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
