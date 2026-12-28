variable "name_prefix" {
  description = "Prefix used for AWS resources created by this root."
  type        = string
  default     = "opengeni"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.name_prefix))
    error_message = "name_prefix must start with a lowercase letter and contain 3-31 lowercase letters, numbers, or hyphens."
  }
}

variable "region" {
  description = "AWS region for the reference deployment."
  type        = string
  default     = "us-east-1"
}

variable "tags" {
  description = "Additional tags applied to created AWS resources."
  type        = map(string)
  default     = {}
}

variable "deployment_phase" {
  description = "bootstrap creates substrate without requiring runtime endpoints. complete requires external endpoints when selected."
  type        = string
  default     = "complete"

  validation {
    condition     = contains(["bootstrap", "complete"], var.deployment_phase)
    error_message = "deployment_phase must be bootstrap or complete."
  }
}

variable "network" {
  description = "VPC settings. Use create_vpc=false with existing private subnets for production networks."
  type = object({
    create_vpc = optional(bool, true)
    vpc_id     = optional(string)
    cidr_block = optional(string, "10.42.0.0/16")
    # Null: us-east-1a and us-east-1b in us-east-1, otherwise the region's
    # first zones, one per public subnet.
    availability_zones = optional(list(string))
    public_subnet_cidrs = optional(list(string), [
      "10.42.0.0/20",
      "10.42.16.0/20",
    ])
    subnet_ids = optional(list(string), [])
  })
  default = {}

  validation {
    condition     = !var.network.create_vpc || var.network.availability_zones == null || length(coalesce(var.network.availability_zones, [])) >= length(var.network.public_subnet_cidrs)
    error_message = "network.availability_zones must include at least one entry per public subnet CIDR when create_vpc=true."
  }
}

variable "eks" {
  description = "EKS cluster and node group settings."
  type = object({
    # A version in EKS standard support: older ones cost extra (extended
    # support) and are eventually removed.
    kubernetes_version     = optional(string, "1.36")
    endpoint_public_access = optional(bool, true)
    # Who may reach the public Kubernetes API endpoint (it still needs
    # IAM credentials). Narrow it to the operators' addresses.
    public_access_cidrs = optional(list(string), ["0.0.0.0/0"])
    node_instance_types = optional(list(string), [
      "m6i.large",
    ])
    node_desired_size = optional(number, 2)
    node_min_size     = optional(number, 1)
    node_max_size     = optional(number, 4)
  })
  default = {}

  validation {
    condition     = alltrue([for c in var.eks.public_access_cidrs : can(cidrhost(c, 0))]) && (!var.eks.endpoint_public_access || length(var.eks.public_access_cidrs) > 0)
    error_message = "eks.public_access_cidrs must be CIDR ranges, and not empty while endpoint_public_access is true."
  }
}

variable "ecr_force_delete" {
  description = "Whether to allow Terraform destroy to delete non-empty ECR repositories. Use true for short-lived evaluation environments."
  type        = bool
  default     = false
}

variable "kubernetes_workload_identity" {
  description = "Kubernetes service account allowed to assume the AWS runtime IAM role through IRSA: the chart's serviceAccount, which the api and workers use (<release>-opengeni, or opengeni when the release is named opengeni)."
  type = object({
    namespace       = optional(string, "opengeni")
    service_account = optional(string, "opengeni")
  })
  default = {}
}

variable "bedrock" {
  description = "Optional Claude on Amazon Bedrock through the runtime role (IRSA, no keys). Null: off. resources overrides which models the role may invoke (default: Anthropic Claude models and this account's inference profiles). Turn the provider on in the chart with config.OPENGENI_BEDROCK_REGION and the model settings (docs/amazon-bedrock.md)."
  type = object({
    resources = optional(list(string))
  })
  default = null
}

variable "compute_control" {
  description = "Optional IRSA role for the chart's compute-control, which has a service account of its own (computeControl.serviceAccount: <release>-opengeni-compute-control). policies are inline IAM policy documents (JSON, by name), such as deploy/terraform/aws-vm's control_archive_policy when the sandbox hosts come from aws-vm with existing_control. Null: no role."
  type = object({
    service_account = optional(string, "opengeni-compute-control")
    policies        = optional(map(string), {})
  })
  default = null

  validation {
    condition     = var.compute_control == null || alltrue([for name, doc in try(var.compute_control.policies, {}) : can(regex("^[A-Za-z0-9+=,.@_-]{1,100}$", name)) && can(jsondecode(doc))])
    error_message = "compute_control.policies names may only contain letters, digits and +=,.@_- (up to 100), and each value must be a JSON policy document."
  }
}

variable "agent_role_arns" {
  description = "IAM roles agents may work in through Opengeni's workspace AWS IAM role setting (docs/credentials.md#aws-iam-roles): the runtime role may assume exactly these (sts:AssumeRole). Each role's trust policy must allow runtime_role_arn with the workspace's external ID. Turn the setting on in the chart with config.OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for arn in var.agent_role_arns : can(regex("^arn:aws[a-z-]*:iam::[0-9]{12}:role/.+$", arn))])
    error_message = "agent_role_arns must be IAM role ARNs (arn:aws:iam::<account>:role/<name>)."
  }
}

variable "postgres" {
  description = "Postgres mode. Use managed for RDS PostgreSQL or external to connect an existing compatible server. Managed RDS admits the created VPC CIDR (network.create_vpc = true) or the EKS cluster security group (network.create_vpc = false); allowed_client_cidrs and allowed_security_group_ids add further explicit clients."
  type = object({
    mode          = string
    existing_host = optional(string)
    # A major version: RDS picks its current minor one (patch releases
    # are retired over time, so a pinned minor stops being creatable).
    engine_version             = optional(string, "16")
    instance_class             = optional(string, "db.t4g.medium")
    allocated_storage          = optional(number, 32)
    administrator_login        = optional(string, "opengeni")
    administrator_password     = optional(string)
    deletion_protection        = optional(bool, true)
    skip_final_snapshot        = optional(bool, false)
    allowed_client_cidrs       = optional(list(string), [])
    allowed_security_group_ids = optional(list(string), [])
  })
  default = {
    mode = "external"
  }

  validation {
    condition     = contains(["managed", "external"], var.postgres.mode)
    error_message = "postgres.mode must be managed or external."
  }

  validation {
    condition     = var.deployment_phase != "complete" || var.postgres.mode != "external" || try(length(var.postgres.existing_host) > 0, false)
    error_message = "postgres.existing_host is required when postgres.mode is external and deployment_phase is complete."
  }

  validation {
    condition     = var.deployment_phase != "complete" || var.postgres.mode != "managed" || try(length(var.postgres.administrator_password) >= 16, false)
    error_message = "postgres.administrator_password with at least 16 characters is required when postgres.mode is managed and deployment_phase is complete."
  }

  validation {
    condition = alltrue([
      for cidr in var.postgres.allowed_client_cidrs :
      can(regex("^([0-9]{1,3}\\.){3}[0-9]{1,3}/[0-9]{1,2}$", cidr)) &&
      try(cidrsubnet(cidr, 0, 0) == cidr && tonumber(split("/", cidr)[1]) >= 8, false)
    ])
    error_message = "postgres.allowed_client_cidrs entries must be IPv4 CIDR blocks in network form (for example 10.20.0.0/16, not 10.20.1.5/16) with a prefix of /8 or longer; 0.0.0.0/0 and other near-global ranges are rejected."
  }

  validation {
    condition     = alltrue([for sg in var.postgres.allowed_security_group_ids : can(regex("^sg-([0-9a-f]{8}|[0-9a-f]{17})$", sg))])
    error_message = "postgres.allowed_security_group_ids entries must be EC2 security group ids: sg- followed by exactly 8 or 17 lowercase hexadecimal characters."
  }
}

variable "temporal" {
  description = "Temporal endpoint settings. Use external for an existing endpoint or officialChart for the stack-wrapper managed upstream Temporal chart. Use none with orchestrator.backend = postgres for an install without Temporal."
  type = object({
    mode          = string
    existing_host = optional(string)
    namespace     = optional(string, "default")
    task_queue    = optional(string, "opengeni-runs-ts")
  })
  default = {
    mode = "external"
  }

  validation {
    condition     = contains(["external", "officialChart", "none"], var.temporal.mode)
    error_message = "temporal.mode must be external, officialChart, or none."
  }

  validation {
    condition     = var.temporal.mode != "none" || var.orchestrator.backend == "postgres"
    error_message = "temporal.mode none needs orchestrator.backend postgres; the default Temporal orchestrator needs a Temporal endpoint."
  }

  validation {
    condition     = var.deployment_phase != "complete" || var.temporal.mode != "external" || try(length(var.temporal.existing_host) > 0, false)
    error_message = "temporal.existing_host is required when temporal.mode is external and deployment_phase is complete."
  }
}

variable "orchestrator" {
  description = "Orchestration engine (docs/postgres-orchestrator.md). temporal keeps today's behaviour; postgres runs the Postgres-native orchestrator, which can run without Temporal (temporal.mode = none). drain is auto, true or false (OPENGENI_ORCHESTRATOR_DRAIN)."
  type = object({
    backend = optional(string, "temporal")
    drain   = optional(string, "auto")
  })
  default = {}

  validation {
    condition     = contains(["temporal", "postgres"], var.orchestrator.backend)
    error_message = "orchestrator.backend must be temporal or postgres."
  }

  validation {
    condition     = contains(["auto", "true", "false"], var.orchestrator.drain)
    error_message = "orchestrator.drain must be auto, true, or false."
  }
}

variable "object_storage" {
  description = "S3 object storage settings. Managed mode creates a bucket with a generated name; bucket is used only for external mode."
  type = object({
    mode               = string
    bucket             = optional(string, "opengeni-files")
    force_destroy      = optional(bool, false)
    versioning_enabled = optional(bool, true)
    # Days to keep the old version of a deleted or replaced file. null (the
    # default) keeps old versions until someone removes them. See the README
    # section "Old file versions" before setting this.
    old_version_retention_days = optional(number)
    # Never had an effect. Accepted so existing inputs still work.
    noncurrent_expiration_days = optional(number)
    cors_allowed_origins       = optional(list(string), [])
    cors_max_age_seconds       = optional(number, 3600)
  })
  default = {
    mode = "managed"
  }

  validation {
    condition     = contains(["managed", "external"], var.object_storage.mode)
    error_message = "object_storage.mode must be managed or external."
  }

  validation {
    condition     = var.object_storage.old_version_retention_days == null || try(var.object_storage.old_version_retention_days >= 7 && var.object_storage.old_version_retention_days <= 365 && floor(var.object_storage.old_version_retention_days) == var.object_storage.old_version_retention_days, false)
    error_message = "object_storage.old_version_retention_days must be a whole number from 7 to 365, or null to keep old versions."
  }

  validation {
    condition     = var.object_storage.old_version_retention_days == null || (var.object_storage.mode == "managed" && var.object_storage.versioning_enabled)
    error_message = "object_storage.old_version_retention_days needs managed object storage with versioning_enabled = true. For external storage, set a rule on the bucket itself (docs/backups.md)."
  }
}
