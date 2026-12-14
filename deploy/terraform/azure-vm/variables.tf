variable "subscription_id" {
  description = "Azure subscription to deploy into (az account show --query id -o tsv)."
  type        = string
}

variable "name_prefix" {
  description = "Prefix of every resource name; also the deployment's tag."
  type        = string
  default     = "opengeni"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,20}$", var.name_prefix))
    error_message = "name_prefix must be 2-21 lowercase letters, digits or dashes, starting with a letter."
  }
}

variable "region" {
  description = "Azure region (location), for example norwayeast or swedencentral. It must offer the VM sizes with nested virtualization (Dsv6, Dsv5, Esv5 and similar)."
  type        = string
}

variable "zone" {
  description = "Availability zone for the machines and their disks (\"1\", \"2\" or \"3\"). Empty: no zone (regions without zones, or when the size has no capacity in zones)."
  type        = string
  default     = ""

  validation {
    condition     = contains(["", "1", "2", "3"], var.zone)
    error_message = "zone must be \"\", \"1\", \"2\" or \"3\"."
  }
}

variable "resource_group_name" {
  description = "An existing resource group to deploy into. Empty: create <name_prefix>-rg."
  type        = string
  default     = ""
}

variable "tags" {
  description = "Extra tags on every resource."
  type        = map(string)
  default     = {}
}

variable "allowed_cidrs" {
  description = "Addresses that may open Opengeni (HTTPS) and SSH. May be empty with existing_control (then it only opens SSH; with host_subnet_id these are private addresses, such as a bastion's or a VPN's)."
  type        = list(string)
  default     = []

  validation {
    condition     = (length(var.allowed_cidrs) > 0 || var.existing_control != null) && alltrue([for c in var.allowed_cidrs : can(cidrhost(c, 0)) && !endswith(c, "/0")])
    error_message = "allowed_cidrs must list your own addresses as CIDRs; /0 ranges and service tags are refused."
  }
}

variable "admin_email" {
  description = "Your email address: the one account that may sign up with email and a password, created with the setup code (setup_code_command). It is also the only listed address that can sign in, so changing it later locks out the existing account. Not used with existing_control."
  type        = string
  default     = ""

  validation {
    # The app's own email check (a stricter subset: no quotes), so an address
    # accepted here can't stop the app from starting.
    condition     = (var.admin_email == "" && var.existing_control != null) || (can(regex("^[A-Za-z0-9_+-]([A-Za-z0-9_+.-]*[A-Za-z0-9_+-])?@([A-Za-z0-9][A-Za-z0-9-]*\\.)+[A-Za-z]{2,}$", var.admin_email)) && !strcontains(var.admin_email, ".."))
    error_message = "admin_email must be one plain ASCII email address, for example you@example.com: your own, for the first account."
  }
}

variable "allowed_email_domains" {
  description = "Company domains, such as example.com (an exact match, no subdomains), whose people may also sign up with Sign in with Microsoft. Needs microsoft_sign_in: the Opengeni VM sends no email, so Microsoft is what proves the address. Empty: only admin_email."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for d in var.allowed_email_domains : can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", d))])
    error_message = "allowed_email_domains lists lowercase domains such as example.com (no @ and no wildcards)."
  }

  validation {
    condition     = length(var.allowed_email_domains) == 0 || nonsensitive(var.microsoft_sign_in != null)
    error_message = "allowed_email_domains needs microsoft_sign_in: the Opengeni VM sends no email, so only Microsoft can prove an address at the domain."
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
  validation {
    condition     = var.microsoft_sign_in == null || var.existing_control == null
    error_message = "microsoft_sign_in configures the Opengeni VM, which existing_control does not create."
  }
}

variable "operator_principal_ids" {
  description = "Object ids of everyone who plans or applies this root (people, a CI identity): each gets Storage Blob Data Contributor and Key Vault Secrets Officer on the deployment's storage and vault, which planning needs. Empty: whoever applies."
  type        = list(string)
  default     = []
}

variable "public_identity_documents" {
  description = "Open HTTPS to everyone for the organization identity documents (OpenID configuration and keys), so Microsoft Entra ID and AWS can trust workspace identities Opengeni issues (docs/credentials.md, Cloud identities). Outsiders also reach the hosts' agent link, which needs a host certificate; every other path and hostname still answers only allowed_cidrs (and the hosts)."
  type        = bool
  default     = false
}

variable "existing_control" {
  description = "Hosts only: join the hosts to a compute-control that already runs elsewhere (for example in AKS through the Helm chart) and create no Opengeni VM. url is compute-control's hosts endpoint exactly as computeControl.hostUrl says, reached over TCP pass-through (no TLS-terminating proxy). dial_cidrs are the addresses compute-control connects from to each host's port 7443 (for example the cluster's outbound IP; with host_subnet_id, the private range its pods or nodes connect from, such as the AKS node subnet)."
  type = object({
    url        = string
    dial_cidrs = list(string)
  })
  default = null

  validation {
    condition     = var.existing_control == null || (startswith(try(var.existing_control.url, ""), "https://") && length(try(var.existing_control.dial_cidrs, [])) > 0 && alltrue([for c in try(var.existing_control.dial_cidrs, []) : can(cidrhost(c, 0)) && !endswith(c, "/0")]))
    error_message = "existing_control needs an https:// url and the exact dial_cidrs (CIDRs) compute-control connects from; /0 ranges and service tags are refused."
  }
}

variable "host_subnet_id" {
  description = "Private hosts, only with existing_control: the resource id of an existing subnet the hosts join, in the control plane's virtual network or one peered with it, in region and subscription_id. The hosts then get no public IP and register their private address for compute-control to dial, and this module creates no virtual network. The subnet must already have a way out to the internet (a NAT gateway, or a route to a firewall) and a resolver that knows the names in existing_control.url and host_args (README, Private hosts). Fixed after the first apply."
  type        = string
  default     = ""

  validation {
    condition     = var.host_subnet_id == "" || can(regex("(?i)^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft\\.Network/virtualNetworks/[^/]+/subnets/[^/]+$", var.host_subnet_id))
    error_message = "host_subnet_id must be a subnet's resource id: /subscriptions/<subscription id>/resourceGroups/<group>/providers/Microsoft.Network/virtualNetworks/<network>/subnets/<subnet>."
  }

  validation {
    condition     = var.host_subnet_id == "" || startswith(lower(var.host_subnet_id), "/subscriptions/${lower(var.subscription_id)}/")
    error_message = "host_subnet_id must be a subnet of subscription_id: Azure creates a machine's network interface in the subscription of its virtual network."
  }

  validation {
    condition     = var.host_subnet_id == "" || var.existing_control != null
    error_message = "host_subnet_id is for hosts that join a control plane running elsewhere: set existing_control too. With an Opengeni VM, the machines use the network this module creates."
  }
}

variable "ssh_public_key" {
  description = "Optional OpenSSH public key for the azureuser account on all machines, with SSH open to allowed_cidrs. Empty: no SSH port; use the shell_commands output (Azure Run Command), which needs no open port or key."
  type        = string
  default     = ""

  validation {
    condition     = var.ssh_public_key == "" || length(var.allowed_cidrs) > 0
    error_message = "ssh_public_key opens SSH only to allowed_cidrs; add your address there."
  }
}

variable "domain" {
  description = "DNS name suffix Opengeni serves under (opengeni.<domain>, relay.<domain>, files.<domain>, nats.<domain>), each pointing at the Opengeni VM's address (output stack_public_ip). Empty: <address>.sslip.io. Certificates come from Let's Encrypt over port 80."
  type        = string
  default     = ""
}

variable "vnet_cidr" {
  description = "Address space of the virtual network this module creates. Not used with host_subnet_id."
  type        = string
  default     = "10.80.0.0/16"
}

variable "stack_vm_size" {
  description = "The Opengeni VM: k3s with the chart's single-node profile and compute-control (and the sandbox host with opengeni_vm_runs_sandboxes, so then a size with nested virtualization)."
  type        = string
  default     = "Standard_D4s_v6"
}

variable "stack_disk_gb" {
  description = "OS disk of the Opengeni VM (images, Postgres, Garage, Temporal), Premium SSD."
  type        = number
  default     = 128
}

variable "host_count" {
  description = "Separate sandbox host VMs. Each is a VM with its own name, identity and first certificate; compute-control cannot grow an Azure group yet. 0 with opengeni_vm_runs_sandboxes for one machine."
  type        = number
  default     = 1

  validation {
    condition     = var.host_count >= 0 && floor(var.host_count) == var.host_count
    error_message = "host_count must be a whole number, 0 or more."
  }
}

variable "opengeni_vm_runs_sandboxes" {
  description = "One machine for everything: the Opengeni VM also runs the sandbox host, with its own state disk (host_state_disk_gb). stack_vm_size must then offer nested virtualization (Standard_D8s_v6: 8 vCPU, 32 GiB). Fixed after the first apply."
  type        = bool
  default     = false

  validation {
    condition     = !var.opengeni_vm_runs_sandboxes || var.existing_control == null
    error_message = "opengeni_vm_runs_sandboxes needs the Opengeni VM, which existing_control does not create."
  }
}

variable "opengeni_vm_huge_pages_percent" {
  description = "With opengeni_vm_runs_sandboxes: share of the Opengeni VM's memory reserved as huge pages for sandboxes; the rest stays with Opengeni (k3s, Postgres, Temporal, the app)."
  type        = number
  default     = 45

  validation {
    condition     = var.opengeni_vm_huge_pages_percent >= 10 && var.opengeni_vm_huge_pages_percent <= 70
    error_message = "opengeni_vm_huge_pages_percent must be between 10 and 70: Opengeni needs the rest."
  }
}

variable "host_vm_size" {
  description = "Sandbox host VM size, one with nested virtualization (Dsv6, Ddsv6, Dasv6, Dsv5, Esv5 and similar, never Trusted Launch; Standard_D4s_v6 holds three awake sandboxes of the default 2 vCPU / 4 GiB)."
  type        = string
  default     = "Standard_D4s_v6"
}

variable "host_state_disk_gb" {
  description = "The host's state disk (sandbox disks, images, snapshots): a Premium SSD managed disk, so sandboxes survive a stop, deallocation or reboot (the VM's temporary disk does not). Fixed after the first apply."
  type        = number
  default     = 128
}

variable "huge_pages_percent" {
  description = "Share of a sandbox host VM's memory reserved as 2 MiB huge pages for guests (nested memory profile)."
  type        = number
  default     = 85
}

variable "host_args" {
  description = "Further compute-host serve flags for every host, including the Opengeni VM's own with opengeni_vm_runs_sandboxes, space separated: --reach, --offer, --block and --dns, such as --reach llm.internal.example.com:443 for each private destination sandboxes may open, like a private endpoint or a private LiteLLM gateway (compute/docs/operations.md, Network). A host resolves a --reach name with its own resolver (Azure DNS) when its agent starts, so private DNS zones linked to the virtual network work. Flags the install already sets (--memory-profile, --network, --root, --store, --fleet-*, ...) are refused, since a repeated one stops the agent."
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
  description = "The compute host bundle (compute-host-<version>-x86_64-linux.tar.gz from the compute release workflow): a local file uploaded to the deployment container, and its SHA-256."
  type = object({
    path   = string
    sha256 = string
  })
}

variable "opengeni_ref" {
  description = "Commit of Cloudgeni-ai/opengeni whose Helm chart and k3s bootstrap the Opengeni VM installs. Match it to the images. Not used with existing_control."
  type        = string
  default     = ""

  validation {
    condition     = var.opengeni_ref == "" || can(regex("^[0-9a-f]{40}$", var.opengeni_ref))
    error_message = "opengeni_ref must be a full commit SHA."
  }
}

variable "images" {
  description = "Images: the Opengeni tag (api, worker, web, relay), the compute-control tag, the sandbox and desktop images by digest, and the host's base image by digest. With existing_control only host_base is used."
  type = object({
    opengeni_tag        = optional(string, "")
    compute_control_tag = optional(string, "")
    sandbox             = optional(string, "")
    desktop             = optional(string, "")
    host_base           = string
  })
}

variable "model" {
  description = "Optional OpenAI-compatible model endpoint set at install (base URL, model name, API key; the key goes to Key Vault, never to Terraform state). Null: connect a model in Settings after install."
  type = object({
    base_url = string
    name     = string
    api_key  = string
  })
  default   = null
  sensitive = true

  validation {
    condition     = var.model == null || var.existing_control == null
    error_message = "model configures the Opengeni VM, which existing_control does not create."
  }
}

variable "azure_openai" {
  description = "Optional, instead of model: Opengeni calls this Azure OpenAI deployment as the Opengeni VM's managed identity, with no key. account_id is the Azure OpenAI (or Foundry) account's resource id: the identity gets Cognitive Services OpenAI User on it, so whoever applies needs to assign roles there. endpoint is the account's endpoint (https://<account>.openai.azure.com/). Use a deployment of gpt-5.4-mini or newer; Azure's gpt-5-mini refuses the agent's apply_patch tool."
  type = object({
    account_id = string
    endpoint   = string
    deployment = string
  })
  default = null

  validation {
    condition     = var.azure_openai == null || (can(regex("^https://[A-Za-z0-9.-]+/?$", var.azure_openai.endpoint)) && can(regex("^[A-Za-z0-9._-]+$", var.azure_openai.deployment)) && can(regex("(?i)/providers/Microsoft.CognitiveServices/accounts/[^/]+$", var.azure_openai.account_id)))
    error_message = "azure_openai needs the account's resource id, its endpoint (https://<account>.openai.azure.com/) and a deployment name."
  }
  validation {
    condition     = var.azure_openai == null || (var.model == null && var.existing_control == null)
    error_message = "azure_openai configures the Opengeni VM's model: set it or model, and not with existing_control."
  }
}
