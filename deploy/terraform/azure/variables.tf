variable "name_prefix" {
  description = "Prefix used for Azure resources created by this module."
  type        = string
  default     = "opengeni"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.name_prefix))
    error_message = "name_prefix must start with a lowercase letter and contain 3-31 lowercase letters, numbers, or hyphens."
  }
}

variable "location" {
  description = "Azure region for resources created by this module."
  type        = string
  default     = "westeurope"
}

variable "create_resource_group" {
  description = "Whether to create the resource group."
  type        = bool
  default     = true
}

variable "resource_group_name" {
  description = "Resource group name to create or use."
  type        = string
  default     = "rg-opengeni"
}

variable "tags" {
  description = "Additional tags applied to created Azure resources."
  type        = map(string)
  default     = {}
}

variable "deployment_phase" {
  description = "bootstrap creates Azure substrate that does not need runtime endpoints yet. complete requires all runtime dependency endpoints."
  type        = string
  default     = "complete"

  validation {
    condition     = contains(["bootstrap", "complete"], var.deployment_phase)
    error_message = "deployment_phase must be bootstrap or complete."
  }
}

variable "aks_outbound_ports_allocated" {
  description = "Outbound SNAT ports per node, or 0 for Azure automatic allocation. Explicit allocations must fit all node-pool ceilings plus upgrade surge within 64000 ports on the existing egress IP."
  type        = number
  default     = 0

  validation {
    condition = (
      var.aks_outbound_ports_allocated >= 0 &&
      var.aks_outbound_ports_allocated <= 64000 &&
      var.aks_outbound_ports_allocated % 8 == 0
    )
    error_message = "aks_outbound_ports_allocated must be 0 or a multiple of 8 no greater than 64000."
  }
}

variable "aks_existing_pool" {
  description = "Whether this composition manages an already-existing AKS system pool. Existing pools must explicitly select a staged aks_rollout phase; new clusters retain the direct default."
  type        = bool
  default     = false
}

variable "aks" {
  description = "AKS cluster settings."
  type = object({
    kubernetes_version                            = optional(string)
    node_count                                    = optional(number, 2)
    vm_size                                       = optional(string, "Standard_D4ds_v5")
    auto_scaling_enabled                          = optional(bool, false)
    min_count                                     = optional(number)
    max_count                                     = optional(number)
    max_pods                                      = optional(number)
    os_disk_size_gb                               = optional(number)
    os_disk_type                                  = optional(string)
    temporary_name_for_rotation                   = optional(string)
    dns_prefix                                    = optional(string)
    node_pool_upgrade_max_surge                   = optional(string, "10%")
    node_pool_upgrade_drain_timeout_minutes       = optional(number, 0)
    node_pool_upgrade_node_soak_minutes           = optional(number, 0)
    microsoft_defender_log_analytics_workspace_id = optional(string)
    scale_down_utilization_threshold              = optional(number)
    network_policy                                = optional(string)
    node_os_maintenance_window = optional(object({
      day_of_week    = string
      start_time     = string
      duration_hours = number
      interval_weeks = optional(number, 1)
      utc_offset     = optional(string, "+00:00")
      start_date     = optional(string)
    }))
  })
  default = {}

  validation {
    condition = var.aks.node_os_maintenance_window == null ? true : (
      contains(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"], var.aks.node_os_maintenance_window.day_of_week) &&
      can(regex("^([01][0-9]|2[0-3]):[0-5][0-9]$", var.aks.node_os_maintenance_window.start_time)) &&
      var.aks.node_os_maintenance_window.duration_hours >= 4 &&
      var.aks.node_os_maintenance_window.duration_hours <= 24 &&
      var.aks.node_os_maintenance_window.interval_weeks >= 1 &&
      floor(var.aks.node_os_maintenance_window.interval_weeks) == var.aks.node_os_maintenance_window.interval_weeks &&
      var.aks.node_os_maintenance_window.interval_weeks <= 4 &&
      can(regex("^[+-][0-9]{2}:[0-9]{2}$", var.aks.node_os_maintenance_window.utc_offset))
    )
    error_message = "aks.node_os_maintenance_window needs a weekday name, start_time as HH:MM, duration_hours from 4 to 24, interval_weeks from 1 to 4 and utc_offset like +00:00."
  }

  validation {
    condition     = var.aks.network_policy == null ? true : contains(["calico", "azure"], var.aks.network_policy)
    error_message = "aks.network_policy must be calico or azure, the two engines AKS offers for the Azure CNI node-subnet networking this module creates. Leave it unset to keep whatever the cluster has."
  }

  validation {
    condition = var.aks.scale_down_utilization_threshold == null ? true : (
      var.aks.auto_scaling_enabled &&
      var.aks.scale_down_utilization_threshold > 0 &&
      var.aks.scale_down_utilization_threshold <= 1
    )
    error_message = "aks.scale_down_utilization_threshold must be greater than 0 and at most 1, and needs auto_scaling_enabled."
  }

  validation {
    condition = (
      var.aks.node_count >= 1 &&
      var.aks.node_count <= 1000 &&
      floor(var.aks.node_count) == var.aks.node_count
    )
    error_message = "aks.node_count must be a whole number between 1 and 1000."
  }

  validation {
    condition = var.aks.auto_scaling_enabled ? (
      var.aks.min_count != null &&
      var.aks.max_count != null &&
      var.aks.min_count >= 1 &&
      var.aks.min_count <= var.aks.node_count &&
      var.aks.node_count <= var.aks.max_count &&
      var.aks.max_count <= 1000 &&
      floor(var.aks.min_count) == var.aks.min_count &&
      floor(var.aks.max_count) == var.aks.max_count
      ) : (
      var.aks.min_count == null && var.aks.max_count == null
    )
    error_message = "aks autoscaling requires whole-number min_count <= node_count <= max_count; fixed pools must omit min_count and max_count."
  }

  validation {
    condition = var.aks.max_pods == null ? true : (
      var.aks.max_pods >= 10 &&
      var.aks.max_pods <= 250 &&
      floor(var.aks.max_pods) == var.aks.max_pods
    )
    error_message = "aks.max_pods must be a whole number between 10 and 250."
  }

  validation {
    condition = var.aks.os_disk_size_gb == null ? true : (
      var.aks.os_disk_size_gb >= 30 &&
      var.aks.os_disk_size_gb <= 2048 &&
      floor(var.aks.os_disk_size_gb) == var.aks.os_disk_size_gb
    )
    error_message = "aks.os_disk_size_gb must be a whole number between 30 and 2048."
  }

  validation {
    condition     = var.aks.os_disk_type == null ? true : contains(["Ephemeral", "Managed"], var.aks.os_disk_type)
    error_message = "aks.os_disk_type must be Ephemeral or Managed."
  }

  validation {
    condition = var.aks.temporary_name_for_rotation == null ? true : (
      can(regex("^[a-z][a-z0-9]{0,11}$", var.aks.temporary_name_for_rotation)) &&
      var.aks.temporary_name_for_rotation != "system"
    )
    error_message = "aks.temporary_name_for_rotation must be a different 1-12 character lowercase alphanumeric pool name."
  }
}

variable "aks_rollout" {
  description = "Optional explicit guardrails for staged AKS changes. Existing-pool bounds compare expected_existing and desired rotation-sensitive settings with a refreshed live system-pool data source, including an explicit fixed-to-autoscaled transition, then rotation compares observed count and quota evidence with that same live count."
  type = object({
    phase = optional(string, "direct")
    expected_existing = optional(object({
      auto_scaling_enabled        = optional(bool, true)
      vm_size                     = optional(string)
      max_pods                    = optional(number)
      os_disk_size_gb             = optional(number)
      os_disk_type                = optional(string)
      temporary_name_for_rotation = optional(string)
    }))
    rotation_preflight = optional(object({
      observed_node_count    = number
      regional_vcpu_used     = number
      regional_vcpu_limit    = number
      rotation_vcpu_per_node = number
    }))
  })
  default = {}

  validation {
    condition     = contains(["direct", "bounds", "rotation"], var.aks_rollout.phase)
    error_message = "aks_rollout.phase must be direct, bounds, or rotation."
  }

  validation {
    condition     = var.aks_rollout.phase != "bounds" || var.aks_rollout.expected_existing != null
    error_message = "aks_rollout.expected_existing is required for a bounds-only rollout."
  }

  validation {
    condition     = var.aks_rollout.phase != "rotation" || var.aks_rollout.rotation_preflight != null
    error_message = "aks_rollout.rotation_preflight is required before a rotation rollout."
  }

  validation {
    condition = var.aks_rollout.phase != "rotation" || try(
      var.aks_rollout.rotation_preflight.observed_node_count > 0 &&
      floor(var.aks_rollout.rotation_preflight.observed_node_count) == var.aks_rollout.rotation_preflight.observed_node_count &&
      var.aks_rollout.rotation_preflight.regional_vcpu_used > 0 &&
      floor(var.aks_rollout.rotation_preflight.regional_vcpu_used) == var.aks_rollout.rotation_preflight.regional_vcpu_used &&
      var.aks_rollout.rotation_preflight.regional_vcpu_limit > 0 &&
      floor(var.aks_rollout.rotation_preflight.regional_vcpu_limit) == var.aks_rollout.rotation_preflight.regional_vcpu_limit &&
      var.aks_rollout.rotation_preflight.rotation_vcpu_per_node > 0 &&
      floor(var.aks_rollout.rotation_preflight.rotation_vcpu_per_node) == var.aks_rollout.rotation_preflight.rotation_vcpu_per_node &&
      var.aks_rollout.rotation_preflight.regional_vcpu_used <= var.aks_rollout.rotation_preflight.regional_vcpu_limit &&
      var.aks_rollout.rotation_preflight.regional_vcpu_used +
      var.aks_rollout.rotation_preflight.observed_node_count * var.aks_rollout.rotation_preflight.rotation_vcpu_per_node <=
      var.aks_rollout.rotation_preflight.regional_vcpu_limit,
      false
    )
    error_message = "aks rotation preflight values must be positive whole numbers, use a limit at least as large as current usage, and fit the temporary-pool vCPU peak."
  }
}

variable "sandbox_node_pool" {
  description = "Optional dedicated autoscaling AKS user pool for OpenSandbox workload Pods. Disabled by default; fixed scheduling labels and taint match deploy/stacks/opensandbox-batchsandbox-template.yaml."
  type = object({
    enabled                         = optional(bool, false)
    name                            = optional(string, "sandbox")
    vm_size                         = optional(string, "Standard_D4ds_v5")
    min_count                       = optional(number, 0)
    max_count                       = optional(number, 20)
    max_pods                        = optional(number, 110)
    zones                           = optional(set(string), [])
    os_disk_size_gb                 = optional(number, 128)
    os_disk_type                    = optional(string, "Ephemeral")
    temporary_name_for_rotation     = optional(string)
    node_pool_upgrade_max_surge     = optional(string, "10%")
    node_pool_upgrade_drain_minutes = optional(number, 0)
    node_pool_upgrade_soak_minutes  = optional(number, 0)
  })
  default = {}

  validation {
    condition = (
      can(regex("^[a-z][a-z0-9]{0,11}$", var.sandbox_node_pool.name)) &&
      var.sandbox_node_pool.name != "system"
    )
    error_message = "sandbox_node_pool.name must be a non-system 1-12 character lowercase alphanumeric AKS pool name."
  }

  validation {
    condition = (
      var.sandbox_node_pool.min_count >= 0 &&
      var.sandbox_node_pool.max_count >= 1 &&
      var.sandbox_node_pool.min_count <= var.sandbox_node_pool.max_count &&
      var.sandbox_node_pool.max_count <= 1000 &&
      floor(var.sandbox_node_pool.min_count) == var.sandbox_node_pool.min_count &&
      floor(var.sandbox_node_pool.max_count) == var.sandbox_node_pool.max_count
    )
    error_message = "sandbox_node_pool autoscaling bounds must be whole numbers with 0 <= min_count <= max_count <= 1000."
  }

  validation {
    condition = (
      var.sandbox_node_pool.max_pods >= 10 &&
      var.sandbox_node_pool.max_pods <= 250 &&
      floor(var.sandbox_node_pool.max_pods) == var.sandbox_node_pool.max_pods
    )
    error_message = "sandbox_node_pool.max_pods must be a whole number between 10 and 250."
  }

  validation {
    condition = (
      var.sandbox_node_pool.os_disk_size_gb >= 30 &&
      var.sandbox_node_pool.os_disk_size_gb <= 2048 &&
      floor(var.sandbox_node_pool.os_disk_size_gb) == var.sandbox_node_pool.os_disk_size_gb
    )
    error_message = "sandbox_node_pool.os_disk_size_gb must be a whole number between 30 and 2048."
  }

  validation {
    condition     = contains(["Ephemeral", "Managed"], var.sandbox_node_pool.os_disk_type)
    error_message = "sandbox_node_pool.os_disk_type must be Ephemeral or Managed."
  }

  validation {
    condition = alltrue([
      for zone in var.sandbox_node_pool.zones : contains(["1", "2", "3"], zone)
    ])
    error_message = "sandbox_node_pool.zones may contain only Azure availability zones 1, 2, and 3."
  }

  validation {
    condition = var.sandbox_node_pool.temporary_name_for_rotation == null ? true : (
      can(regex("^[a-z][a-z0-9]{0,11}$", var.sandbox_node_pool.temporary_name_for_rotation)) &&
      var.sandbox_node_pool.temporary_name_for_rotation != "system" &&
      var.sandbox_node_pool.temporary_name_for_rotation != var.sandbox_node_pool.name
    )
    error_message = "sandbox_node_pool.temporary_name_for_rotation must be a different non-system 1-12 character lowercase alphanumeric pool name."
  }
}

variable "key_vault" {
  description = "Key Vault settings."
  type = object({
    purge_protection_enabled = optional(bool, true)
  })
  default = {}
}

variable "create_acr_pull_role_assignment" {
  description = "Whether Terraform should grant AKS kubelet identity AcrPull on the created ACR. Disable when the current Azure identity cannot write role assignments."
  type        = bool
  default     = true
}

variable "create_aks_network_role_assignment" {
  description = "Whether Terraform should grant the AKS control-plane identity Network Contributor on the static AKS public IP. Required for Kubernetes load balancers to attach the configured outbound IP."
  type        = bool
  default     = true
}

variable "aks_admin_principal_ids" {
  description = "Azure AD principal IDs that Terraform should grant Azure Kubernetes Service Cluster Admin Role on the created AKS cluster. Use this for deployment automation identities that run kubectl/Helm through az aks get-credentials --admin."
  type        = set(string)
  default     = []
}

variable "dns_zone_contributor_assignments" {
  description = "Azure DNS zones where deployment automation principals should receive DNS Zone Contributor. Use this when workflows manage app host records as part of reproducible environment bootstrap."
  type = map(object({
    resource_group_name = string
    zone_name           = string
    principal_ids       = set(string)
  }))
  default = {}
}

variable "observability" {
  description = "Optional Azure Monitor resources for production availability probes, alerts, and workspace-backed Application Insights."
  type = object({
    enabled                         = optional(bool, false)
    log_analytics_workspace_name    = optional(string)
    application_insights_name       = optional(string)
    action_group_name               = optional(string)
    action_group_short_name         = optional(string, "opengenialrt")
    alert_email_receivers           = optional(map(string), {})
    availability_test_name          = optional(string)
    availability_test_url           = optional(string)
    availability_test_frequency     = optional(number, 300)
    availability_test_timeout       = optional(number, 30)
    availability_test_geo_locations = optional(list(string), ["emea-nl-ams-azr"])
    availability_alert_name         = optional(string)
    availability_alert_severity     = optional(number, 1)
    availability_failed_locations   = optional(number, 1)
  })
  default = {}

  validation {
    condition     = !try(var.observability.enabled, false) || try(length(var.observability.availability_test_url) > 0, false)
    error_message = "observability.availability_test_url is required when observability.enabled is true."
  }

  validation {
    condition     = !try(var.observability.enabled, false) || try(length(var.observability.alert_email_receivers) > 0, false)
    error_message = "observability.alert_email_receivers must include at least one receiver when observability.enabled is true."
  }
}

variable "aks_container_insights" {
  description = "Optional AKS Container Insights collection of container stdout/stderr (ContainerLogV2) and Kubernetes events/pod inventory into the observability Log Analytics workspace. Collection is limited to the listed namespaces and the workspace receives a mandatory daily ingestion cap. container_log_transform_kql optionally applies an ingestion-time KQL transformation to ContainerLogV2 only, for example to redact request query strings."
  type = object({
    enabled                     = optional(bool, false)
    namespaces                  = optional(list(string), [])
    streams                     = optional(list(string), ["Microsoft-ContainerLogV2", "Microsoft-KubeEvents", "Microsoft-KubePodInventory"])
    data_collection_interval    = optional(string, "5m")
    workspace_daily_quota_gb    = optional(number)
    container_log_transform_kql = optional(string)
  })
  default = {}

  validation {
    condition     = !var.aks_container_insights.enabled || try(var.observability.enabled, false)
    error_message = "aks_container_insights.enabled requires observability.enabled so the Log Analytics workspace exists."
  }

  validation {
    condition = !var.aks_container_insights.enabled || (
      length(var.aks_container_insights.namespaces) > 0 &&
      length(var.aks_container_insights.namespaces) == length(distinct(var.aks_container_insights.namespaces)) &&
      alltrue([
        for namespace in var.aks_container_insights.namespaces :
        can(regex("^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$", namespace))
      ])
    )
    error_message = "aks_container_insights.namespaces must list at least one distinct Kubernetes namespace when enabled; collection is namespace-scoped by design."
  }

  validation {
    condition = (
      length(var.aks_container_insights.streams) > 0 &&
      contains(var.aks_container_insights.streams, "Microsoft-ContainerLogV2") &&
      length(var.aks_container_insights.streams) == length(distinct(var.aks_container_insights.streams)) &&
      alltrue([
        for stream in var.aks_container_insights.streams : contains([
          "Microsoft-ContainerLogV2",
          "Microsoft-KubeEvents",
          "Microsoft-KubePodInventory",
          "Microsoft-KubeNodeInventory",
          "Microsoft-KubeServices",
          "Microsoft-KubePVInventory",
          "Microsoft-KubeMonAgentEvents",
          "Microsoft-ContainerInventory",
          "Microsoft-ContainerNodeInventory",
          "Microsoft-InsightsMetrics",
          "Microsoft-Perf",
        ], stream)
      ])
    )
    error_message = "aks_container_insights.streams must include Microsoft-ContainerLogV2 and contain only distinct Container Insights streams; the legacy ContainerLog stream is not supported."
  }

  validation {
    condition     = can(regex("^([1-9]|[12][0-9]|30)m$", var.aks_container_insights.data_collection_interval))
    error_message = "aks_container_insights.data_collection_interval must be a whole number of minutes between 1m and 30m."
  }

  validation {
    condition = !var.aks_container_insights.enabled || try(
      var.aks_container_insights.workspace_daily_quota_gb >= 0.1 &&
      var.aks_container_insights.workspace_daily_quota_gb <= 100,
      false
    )
    error_message = "aks_container_insights.workspace_daily_quota_gb is required when enabled and must be between 0.1 and 100 GB so container log cost stays bounded."
  }

  validation {
    condition = (
      var.aks_container_insights.container_log_transform_kql == null ||
      can(regex("^source(\\s|$)", trimspace(var.aks_container_insights.container_log_transform_kql)))
    )
    error_message = "aks_container_insights.container_log_transform_kql must be null or a KQL transformation that starts with `source`."
  }
}

variable "postgres" {
  description = "Postgres mode. Use managed to create Azure Database for PostgreSQL Flexible Server or external to connect an existing compatible server."
  type = object({
    mode                   = string
    name                   = optional(string)
    location               = optional(string)
    zone                   = optional(string)
    existing_host          = optional(string)
    administrator_login    = optional(string, "opengeni")
    administrator_password = optional(string)
    sku_name               = optional(string, "B_Standard_B2s")
    storage_mb             = optional(number, 32768)
    version                = optional(string, "16")
    allow_azure_services   = optional(bool, false)
    firewall_rules = optional(map(object({
      start_ip_address = string
      end_ip_address   = string
    })), {})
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
}

variable "managed_postgres_capacity" {
  description = "Optional non-secret capacity policy for managed PostgreSQL. Keep this separate from the credential-bearing postgres object so production automation can pin compute and storage without duplicating secrets. max_connections is optional: when set, Terraform manages the static max_connections server parameter, and the provider restarts the server whenever that value is first adopted or changed."
  type = object({
    sku_name          = string
    storage_mb        = number
    storage_tier      = string
    auto_grow_enabled = bool
    max_connections   = optional(number)
  })
  default  = null
  nullable = true

  validation {
    condition = var.managed_postgres_capacity == null ? true : (
      can(regex("^(B|GP|MO)_Standard_", var.managed_postgres_capacity.sku_name)) &&
      contains([32768, 65536, 131072, 262144, 524288, 1048576, 2097152, 4193280, 4194304, 8388608, 16777216, 33553408], var.managed_postgres_capacity.storage_mb) &&
      contains(["P4", "P6", "P10", "P15", "P20", "P30", "P40", "P50", "P60", "P70", "P80"], var.managed_postgres_capacity.storage_tier)
    )
    error_message = "managed_postgres_capacity must use a valid Azure PostgreSQL SKU, supported storage size, and supported storage tier."
  }

  validation {
    condition = try(var.managed_postgres_capacity.max_connections, null) == null ? true : (
      var.managed_postgres_capacity.max_connections >= 25 &&
      var.managed_postgres_capacity.max_connections <= 5000 &&
      floor(var.managed_postgres_capacity.max_connections) == var.managed_postgres_capacity.max_connections
    )
    error_message = "managed_postgres_capacity.max_connections must be a whole number between 25 and 5000."
  }
}

variable "managed_postgres_availability" {
  description = "Optional non-secret availability policy for managed PostgreSQL: a high-availability standby, a custom planned-maintenance window, and the Terraform update timeout for the server. Null (the default) keeps high availability disabled, lets Azure choose the maintenance window, and keeps the provider's 60-minute update timeout. Maintenance window times are UTC and day_of_week counts from 0 = Sunday. high_availability.standby_availability_zone is used only when HA is first enabled: Terraform ignores later edits because failover swaps the zones, so move the standby with a planned failover or by disabling and re-enabling HA. update_timeout is a Go duration such as \"120m\" or \"2h\"; enabling HA provisions and seeds a standby, which can outlast the provider default."
  type = object({
    high_availability = optional(object({
      mode                      = string
      standby_availability_zone = optional(string)
    }))
    maintenance_window = optional(object({
      day_of_week  = number
      start_hour   = number
      start_minute = optional(number, 0)
    }))
    update_timeout = optional(string)
  })
  default  = null
  nullable = true

  validation {
    condition = try(var.managed_postgres_availability.high_availability, null) == null ? true : (
      contains(["ZoneRedundant", "SameZone"], var.managed_postgres_availability.high_availability.mode) &&
      (
        var.managed_postgres_availability.high_availability.standby_availability_zone == null ||
        contains(["1", "2", "3"], coalesce(var.managed_postgres_availability.high_availability.standby_availability_zone, "none"))
      )
    )
    error_message = "managed_postgres_availability.high_availability.mode must be ZoneRedundant or SameZone, and standby_availability_zone may only be Azure availability zone 1, 2, or 3."
  }

  validation {
    condition = try(var.managed_postgres_availability.maintenance_window, null) == null ? true : (
      contains([0, 1, 2, 3, 4, 5, 6], var.managed_postgres_availability.maintenance_window.day_of_week) &&
      var.managed_postgres_availability.maintenance_window.start_hour >= 0 &&
      var.managed_postgres_availability.maintenance_window.start_hour <= 23 &&
      floor(var.managed_postgres_availability.maintenance_window.start_hour) == var.managed_postgres_availability.maintenance_window.start_hour &&
      var.managed_postgres_availability.maintenance_window.start_minute >= 0 &&
      var.managed_postgres_availability.maintenance_window.start_minute <= 59 &&
      floor(var.managed_postgres_availability.maintenance_window.start_minute) == var.managed_postgres_availability.maintenance_window.start_minute
    )
    error_message = "managed_postgres_availability.maintenance_window needs day_of_week 0-6 (0 = Sunday), start_hour 0-23, and start_minute 0-59 as whole numbers (UTC)."
  }

  validation {
    condition = try(var.managed_postgres_availability.update_timeout, null) == null ? true : (
      can(regex("^[1-9][0-9]*[mh]$", var.managed_postgres_availability.update_timeout))
    )
    error_message = "managed_postgres_availability.update_timeout must be a whole number of minutes or hours, such as \"120m\" or \"2h\"."
  }
}

variable "managed_postgres_alerts" {
  description = "Optional Azure Monitor metric alerts for managed PostgreSQL saturation, routed to the observability action group. Requires postgres.mode = managed and observability.enabled. Azure reports connections only as an absolute count, so the connection alert threshold is connections_percent of max_connections; max_connections defaults to managed_postgres_capacity.max_connections and must match the server's effective max_connections parameter."
  type = object({
    max_connections     = optional(number)
    cpu_percent         = optional(number, 80)
    connections_percent = optional(number, 80)
    severity            = optional(number, 2)
  })
  default  = null
  nullable = true

  validation {
    condition = var.managed_postgres_alerts == null ? true : (
      var.postgres.mode == "managed" &&
      try(var.observability.enabled, false)
    )
    error_message = "managed_postgres_alerts requires postgres.mode = managed and observability.enabled = true, because the alerts use the observability action group."
  }

  validation {
    condition = var.managed_postgres_alerts == null ? true : try(
      coalesce(var.managed_postgres_alerts.max_connections, try(var.managed_postgres_capacity.max_connections, null)) >= 25 &&
      coalesce(var.managed_postgres_alerts.max_connections, try(var.managed_postgres_capacity.max_connections, null)) <= 5000 &&
      floor(coalesce(var.managed_postgres_alerts.max_connections, try(var.managed_postgres_capacity.max_connections, null))) == coalesce(var.managed_postgres_alerts.max_connections, try(var.managed_postgres_capacity.max_connections, null)),
      false
    )
    error_message = "managed_postgres_alerts needs max_connections (or managed_postgres_capacity.max_connections) as a whole number between 25 and 5000."
  }

  validation {
    condition = var.managed_postgres_alerts == null ? true : (
      var.managed_postgres_alerts.cpu_percent > 0 &&
      var.managed_postgres_alerts.cpu_percent <= 100 &&
      var.managed_postgres_alerts.connections_percent > 0 &&
      var.managed_postgres_alerts.connections_percent <= 100 &&
      contains([0, 1, 2, 3, 4], var.managed_postgres_alerts.severity)
    )
    error_message = "managed_postgres_alerts percentages must be within (0, 100] and severity must be 0-4."
  }
}

variable "temporal" {
  description = "Temporal mode. Use external for an existing endpoint or officialChart for the stack-wrapper managed upstream Temporal chart. Use none with orchestrator.backend = postgres for an install without Temporal."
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
  description = "Object storage mode. Use managed azure-blob for Azure Blob or external for customer-provided Azure Blob/S3-compatible storage."
  type = object({
    mode                  = string
    api                   = optional(string, "azure-blob")
    endpoint              = optional(string)
    bucket                = optional(string, "opengeni-files")
    region                = optional(string, "us-east-1")
    provider              = optional(string, "S3Compatible")
    account_name          = optional(string)
    account_tier          = optional(string, "Standard")
    replication_type      = optional(string, "LRS")
    versioning_enabled    = optional(bool, true)
    delete_retention_days = optional(number, 7)
    cors_allowed_origins  = optional(list(string), [])
    cors_max_age_seconds  = optional(number, 3600)
  })
  default = {
    mode = "managed"
    api  = "azure-blob"
  }

  validation {
    condition     = contains(["managed", "external"], var.object_storage.mode)
    error_message = "object_storage.mode must be managed or external."
  }

  validation {
    condition     = contains(["azure-blob", "s3-compatible"], var.object_storage.api)
    error_message = "object_storage.api must be azure-blob or s3-compatible."
  }

  validation {
    condition     = var.object_storage.mode != "managed" || var.object_storage.api == "azure-blob"
    error_message = "managed object storage currently supports azure-blob."
  }

  validation {
    condition     = var.deployment_phase != "complete" || var.object_storage.mode != "external" || var.object_storage.api != "s3-compatible" || try(length(var.object_storage.endpoint) > 0, false)
    error_message = "object_storage.endpoint is required when using external S3-compatible storage and deployment_phase is complete."
  }
}

variable "private_networking" {
  description = "Opt-in private networking. Disabled (the default) leaves every resource exactly as before. Enabled, the module uses or creates a virtual network, can place AKS nodes in it, and adds private endpoints with private DNS zones for managed PostgreSQL, the storage account, Key Vault, and the container registry. Each service keeps its public endpoint until its public_network_access_enabled is set to false. See the README section \"Private networking\" before enabling this on an existing deployment."
  type = object({
    enabled = optional(bool, false)

    virtual_network = optional(object({
      create        = optional(bool, true)
      existing_id   = optional(string)
      name          = optional(string)
      address_space = optional(list(string), ["10.60.0.0/16"])
    }), {})

    subnets = optional(object({
      aks_nodes = optional(object({
        existing_id    = optional(string)
        name           = optional(string)
        address_prefix = optional(string, "10.60.0.0/20")
      }), {})
      private_endpoints = optional(object({
        existing_id    = optional(string)
        name           = optional(string)
        address_prefix = optional(string, "10.60.16.0/24")
      }), {})
    }), {})

    private_dns_zones = optional(object({
      create                           = optional(bool, true)
      link_existing_to_virtual_network = optional(bool, false)
      # Operator statement, needed to close a public endpoint whose existing
      # zone the module does not link, or whose zone the module links to an
      # existing network with custom DNS servers or with an existing cluster:
      # the AKS nodes already resolve that zone (a hub link and resolver the
      # virtual network uses, for example).
      resolution_confirmed = optional(bool, false)
      existing_ids = optional(object({
        postgres  = optional(string)
        blob      = optional(string)
        key_vault = optional(string)
        registry  = optional(string)
      }), {})
    }), {})

    aks = optional(object({
      nodes_in_virtual_network = optional(bool)
      # Operator statement, only with nodes outside the virtual network and an
      # existing network: the cluster already routes to the existing network
      # (peering or a shared hub) and resolves its private DNS zones.
      cluster_reaches_existing_network = optional(bool, false)
      private_cluster_enabled          = optional(bool, false)
      private_dns_zone                 = optional(string, "System")
      public_fqdn_enabled              = optional(bool, false)
      service_cidr                     = optional(string)
      dns_service_ip                   = optional(string)
    }), {})

    postgres = optional(object({
      private_endpoint              = optional(bool, true)
      public_network_access_enabled = optional(bool, true)
    }), {})

    object_storage = optional(object({
      private_endpoint              = optional(bool, true)
      public_network_access_enabled = optional(bool, true)
    }), {})

    key_vault = optional(object({
      private_endpoint              = optional(bool, true)
      public_network_access_enabled = optional(bool, true)
    }), {})

    registry = optional(object({
      private_endpoint              = optional(bool, true)
      public_network_access_enabled = optional(bool, true)
    }), {})
  })
  default = {}

  # --- The mode switch -------------------------------------------------------

  validation {
    condition = var.private_networking.enabled || (
      var.private_networking.virtual_network.existing_id == null &&
      var.private_networking.subnets.aks_nodes.existing_id == null &&
      var.private_networking.subnets.private_endpoints.existing_id == null &&
      var.private_networking.private_dns_zones.existing_ids.postgres == null &&
      var.private_networking.private_dns_zones.existing_ids.blob == null &&
      var.private_networking.private_dns_zones.existing_ids.key_vault == null &&
      var.private_networking.private_dns_zones.existing_ids.registry == null &&
      !var.private_networking.private_dns_zones.resolution_confirmed &&
      !var.private_networking.aks.private_cluster_enabled &&
      var.private_networking.aks.service_cidr == null &&
      var.private_networking.aks.dns_service_ip == null &&
      var.private_networking.postgres.public_network_access_enabled &&
      var.private_networking.object_storage.public_network_access_enabled &&
      var.private_networking.key_vault.public_network_access_enabled &&
      var.private_networking.registry.public_network_access_enabled
    )
    error_message = "private_networking.enabled is false, but existing network IDs, a private AKS API server, AKS service addresses, or a disabled public endpoint were set. Set private_networking.enabled = true or remove those settings; nothing private is created while the mode is off."
  }

  # --- Virtual network and subnets -------------------------------------------

  validation {
    condition = !var.private_networking.enabled || (
      var.private_networking.virtual_network.create
      ? var.private_networking.virtual_network.existing_id == null
      : var.private_networking.virtual_network.existing_id != null
    )
    error_message = "private_networking.virtual_network needs exactly one source: create = true without existing_id, or create = false with existing_id."
  }

  validation {
    condition = var.private_networking.virtual_network.existing_id == null || can(regex(
      "^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft\\.Network/virtualNetworks/[^/]+$",
      var.private_networking.virtual_network.existing_id
    ))
    error_message = "private_networking.virtual_network.existing_id must be a virtual network resource ID: /subscriptions/<id>/resourceGroups/<name>/providers/Microsoft.Network/virtualNetworks/<name>."
  }

  validation {
    condition = !var.private_networking.enabled || !var.private_networking.virtual_network.create || (
      var.private_networking.subnets.aks_nodes.existing_id == null &&
      var.private_networking.subnets.private_endpoints.existing_id == null
    )
    error_message = "private_networking.subnets.*.existing_id cannot be combined with virtual_network.create = true. Either the module creates the virtual network and its subnets, or both the network and the subnets are existing."
  }

  validation {
    condition = alltrue([
      for subnet_id in [
        var.private_networking.subnets.aks_nodes.existing_id,
        var.private_networking.subnets.private_endpoints.existing_id,
        ] : subnet_id == null || can(regex(
          "^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft\\.Network/virtualNetworks/[^/]+/subnets/[^/]+$",
          subnet_id
      ))
    ])
    error_message = "private_networking.subnets.*.existing_id must be a subnet resource ID: /subscriptions/<id>/resourceGroups/<name>/providers/Microsoft.Network/virtualNetworks/<name>/subnets/<name>."
  }

  validation {
    condition = var.private_networking.virtual_network.existing_id == null || alltrue([
      for subnet_id in [
        var.private_networking.subnets.aks_nodes.existing_id,
        var.private_networking.subnets.private_endpoints.existing_id,
      ] : subnet_id == null || startswith(lower(subnet_id), "${lower(var.private_networking.virtual_network.existing_id)}/subnets/")
    ])
    error_message = "private_networking.subnets.*.existing_id must be subnets of private_networking.virtual_network.existing_id."
  }

  validation {
    condition = !var.private_networking.enabled || var.private_networking.virtual_network.create || !coalesce(var.private_networking.aks.nodes_in_virtual_network, false) || (
      var.private_networking.subnets.aks_nodes.existing_id != null
    )
    error_message = "private_networking.subnets.aks_nodes.existing_id is required when the virtual network is existing and aks.nodes_in_virtual_network is true."
  }

  validation {
    condition = !var.private_networking.enabled || coalesce(var.private_networking.aks.nodes_in_virtual_network, false) || (
      var.private_networking.subnets.aks_nodes.existing_id == null
    )
    error_message = "private_networking.subnets.aks_nodes.existing_id is set but aks.nodes_in_virtual_network is false, so the subnet would be ignored. Remove the subnet or place the nodes in it."
  }

  validation {
    condition = !var.private_networking.enabled || var.private_networking.virtual_network.create || var.private_networking.subnets.private_endpoints.existing_id != null || !(
      (var.postgres.mode == "managed" && var.private_networking.postgres.private_endpoint) ||
      (var.object_storage.mode == "managed" && var.object_storage.api == "azure-blob" && var.private_networking.object_storage.private_endpoint) ||
      var.private_networking.key_vault.private_endpoint ||
      var.private_networking.registry.private_endpoint
    )
    error_message = "private_networking.subnets.private_endpoints.existing_id is required when the virtual network is existing and at least one private endpoint is enabled."
  }

  validation {
    condition = (
      var.private_networking.subnets.aks_nodes.existing_id == null ||
      var.private_networking.subnets.private_endpoints.existing_id == null ||
      lower(var.private_networking.subnets.aks_nodes.existing_id) != lower(var.private_networking.subnets.private_endpoints.existing_id) ||
      !coalesce(var.private_networking.aks.nodes_in_virtual_network, false)
    )
    error_message = "private_networking.subnets.aks_nodes and private_endpoints must be different subnets when AKS nodes are placed in the virtual network. Azure CNI reserves node-subnet addresses per pod, so sharing it with private endpoints makes address exhaustion hard to see."
  }

  validation {
    condition = (
      length(var.private_networking.virtual_network.address_space) > 0 &&
      alltrue([for cidr in var.private_networking.virtual_network.address_space : can(cidrhost(cidr, 0))]) &&
      can(cidrhost(var.private_networking.subnets.aks_nodes.address_prefix, 0)) &&
      can(cidrhost(var.private_networking.subnets.private_endpoints.address_prefix, 0))
    )
    error_message = "private_networking.virtual_network.address_space and subnets.*.address_prefix must be valid CIDR ranges, with at least one virtual network range."
  }

  validation {
    condition = alltrue([
      for name in [
        var.private_networking.virtual_network.name,
        var.private_networking.subnets.aks_nodes.name,
        var.private_networking.subnets.private_endpoints.name,
      ] : name == null || can(regex("^[A-Za-z0-9]([A-Za-z0-9._-]{0,62}[A-Za-z0-9_])?$", name))
    ])
    error_message = "private_networking virtual network and subnet names must be 1-64 characters of letters, numbers, periods, underscores, or hyphens, starting with a letter or number and ending with a letter, number, or underscore."
  }

  # --- Private DNS zones ------------------------------------------------------

  validation {
    condition = alltrue([
      for zone in [
        { id = var.private_networking.private_dns_zones.existing_ids.postgres, prefix = "privatelink.postgres.database." },
        { id = var.private_networking.private_dns_zones.existing_ids.blob, prefix = "privatelink.blob." },
        { id = var.private_networking.private_dns_zones.existing_ids.key_vault, prefix = "privatelink.vaultcore." },
        { id = var.private_networking.private_dns_zones.existing_ids.registry, prefix = "privatelink.azurecr." },
        ] : zone.id == null || can(regex(
          "^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft\\.Network/privateDnsZones/${replace(zone.prefix, ".", "\\.")}[A-Za-z0-9.-]+$",
          zone.id
      ))
    ])
    error_message = "private_networking.private_dns_zones.existing_ids must be private DNS zone resource IDs for the matching service: privatelink.postgres.database.*, privatelink.blob.*, privatelink.vaultcore.*, and privatelink.azurecr.*."
  }

  validation {
    condition = !var.private_networking.enabled || var.private_networking.private_dns_zones.create || (
      (!(var.postgres.mode == "managed" && var.private_networking.postgres.private_endpoint) || var.private_networking.private_dns_zones.existing_ids.postgres != null) &&
      (!(var.object_storage.mode == "managed" && var.object_storage.api == "azure-blob" && var.private_networking.object_storage.private_endpoint) || var.private_networking.private_dns_zones.existing_ids.blob != null) &&
      (!var.private_networking.key_vault.private_endpoint || var.private_networking.private_dns_zones.existing_ids.key_vault != null) &&
      (!var.private_networking.registry.private_endpoint || var.private_networking.private_dns_zones.existing_ids.registry != null)
    )
    error_message = "private_networking.private_dns_zones.create is false, so every enabled private endpoint needs its zone in private_dns_zones.existing_ids (postgres, blob, key_vault, registry)."
  }

  # --- AKS --------------------------------------------------------------------

  validation {
    condition     = !var.private_networking.enabled || var.private_networking.aks.nodes_in_virtual_network != null
    error_message = "private_networking.aks.nodes_in_virtual_network must be set explicitly when the mode is on. true places the AKS nodes in the virtual network, which is right for a new cluster and replaces an existing one. false leaves the cluster's network alone and only adds the private endpoints."
  }

  validation {
    condition = (
      !var.private_networking.aks.cluster_reaches_existing_network || (
        var.private_networking.enabled &&
        !var.private_networking.virtual_network.create &&
        var.private_networking.aks.nodes_in_virtual_network == false
      )
    )
    error_message = "private_networking.aks.cluster_reaches_existing_network only applies with aks.nodes_in_virtual_network = false and an existing network (virtual_network.create = false). With nodes in the virtual network the cluster reaches the endpoints by construction; a network the module creates has no route from the cluster."
  }

  validation {
    condition = (
      (
        var.private_networking.postgres.public_network_access_enabled &&
        var.private_networking.object_storage.public_network_access_enabled &&
        var.private_networking.key_vault.public_network_access_enabled &&
        var.private_networking.registry.public_network_access_enabled
        ) || coalesce(var.private_networking.aks.nodes_in_virtual_network, false) || (
        !var.private_networking.virtual_network.create &&
        var.private_networking.aks.cluster_reaches_existing_network
      )
    )
    error_message = "Closing a public endpoint (postgres, object_storage, key_vault, or registry public_network_access_enabled = false) needs a cluster that reaches the private endpoints. Set aks.nodes_in_virtual_network = true, or use an existing network (virtual_network.create = false) that the cluster already routes to and resolves the private DNS zones from, and confirm that with aks.cluster_reaches_existing_network = true. With aks.nodes_in_virtual_network = false and a network the module creates, nothing connects the cluster to it: PostgreSQL would drop its firewall rules and the API and workers would lose the database, and AKS could no longer pull images."
  }

  # With the nodes outside the network, aks.cluster_reaches_existing_network
  # above already states that the cluster resolves the zones. With the nodes
  # inside, a closed service needs a zone the module links to the network, or
  # the operator's statement that the nodes resolve the existing zone. A link
  # on an existing network counts only when that network uses Azure DNS and
  # the cluster is new; the module checks that at plan time
  # (data.azurerm_virtual_network.existing_for_private_link_dns in network.tf
  # and a precondition on the cluster in main.tf).
  validation {
    condition = (
      !coalesce(var.private_networking.aks.nodes_in_virtual_network, false) ||
      var.private_networking.private_dns_zones.link_existing_to_virtual_network ||
      var.private_networking.private_dns_zones.resolution_confirmed ||
      alltrue([
        for service in [
          { open = var.private_networking.postgres.public_network_access_enabled, zone = var.private_networking.private_dns_zones.existing_ids.postgres },
          { open = var.private_networking.object_storage.public_network_access_enabled, zone = var.private_networking.private_dns_zones.existing_ids.blob },
          { open = var.private_networking.key_vault.public_network_access_enabled, zone = var.private_networking.private_dns_zones.existing_ids.key_vault },
          { open = var.private_networking.registry.public_network_access_enabled, zone = var.private_networking.private_dns_zones.existing_ids.registry },
        ] : service.open || service.zone == null
      ])
    )
    error_message = "Closing a public endpoint whose private DNS zone is an existing one the module does not link would leave the cluster resolving the service to its closed public address. For each closed service, either let the module create and link the zone (leave its existing_ids entry unset), set private_dns_zones.link_existing_to_virtual_network = true, or confirm that the AKS nodes already resolve the existing zones (a hub link and resolver the virtual network uses) with private_dns_zones.resolution_confirmed = true. On an existing network with custom DNS servers, or with an existing cluster, a module link is not enough either, and closing needs resolution_confirmed."
  }

  validation {
    condition     = !var.private_networking.aks.private_cluster_enabled || coalesce(var.private_networking.aks.nodes_in_virtual_network, false)
    error_message = "private_networking.aks.private_cluster_enabled requires aks.nodes_in_virtual_network = true, so the private API server address is reachable from the virtual network this module manages or was given."
  }

  validation {
    condition     = contains(["System", "None"], var.private_networking.aks.private_dns_zone)
    error_message = "private_networking.aks.private_dns_zone must be System (AKS manages the zone) or None (bring your own DNS). A custom zone ID is not supported because the cluster uses a system-assigned identity."
  }

  validation {
    condition     = var.private_networking.aks.private_cluster_enabled || (var.private_networking.aks.private_dns_zone == "System" && !var.private_networking.aks.public_fqdn_enabled)
    error_message = "private_networking.aks.private_dns_zone and public_fqdn_enabled only apply to a private cluster. Set aks.private_cluster_enabled = true or leave them at their defaults."
  }

  validation {
    condition     = var.private_networking.aks.private_dns_zone != "None" || var.private_networking.aks.public_fqdn_enabled
    error_message = "private_networking.aks.private_dns_zone = \"None\" requires aks.public_fqdn_enabled = true. Without a private zone the public FQDN is the only name that resolves to the private API server address."
  }

  validation {
    condition = (
      (var.private_networking.aks.service_cidr == null) == (var.private_networking.aks.dns_service_ip == null)
    )
    error_message = "private_networking.aks.service_cidr and dns_service_ip must be set together or both left unset."
  }

  validation {
    condition = var.private_networking.aks.service_cidr == null || var.private_networking.aks.dns_service_ip == null || try(
      tonumber(split("/", var.private_networking.aks.service_cidr)[1]) >= 12 &&
      cidrhost("${var.private_networking.aks.dns_service_ip}/${split("/", var.private_networking.aks.service_cidr)[1]}", 0) == cidrhost(var.private_networking.aks.service_cidr, 0) &&
      var.private_networking.aks.dns_service_ip != cidrhost(var.private_networking.aks.service_cidr, 0) &&
      var.private_networking.aks.dns_service_ip != cidrhost(var.private_networking.aks.service_cidr, 1),
      false
    )
    error_message = "private_networking.aks.service_cidr must be a CIDR no larger than /12, and dns_service_ip must be an address inside it other than the first two (the network address and the Kubernetes API service)."
  }

  validation {
    condition     = var.private_networking.aks.service_cidr == null || coalesce(var.private_networking.aks.nodes_in_virtual_network, false)
    error_message = "private_networking.aks.service_cidr only applies when aks.nodes_in_virtual_network is true."
  }

  # --- Services ---------------------------------------------------------------

  validation {
    condition = var.private_networking.postgres.public_network_access_enabled || (
      var.postgres.mode == "managed" &&
      var.private_networking.postgres.private_endpoint
    )
    error_message = "private_networking.postgres.public_network_access_enabled = false needs postgres.mode = managed and postgres.private_endpoint = true. The module does not manage an external server, and a managed server without a private endpoint would be unreachable."
  }

  validation {
    condition = var.private_networking.postgres.public_network_access_enabled || (
      !var.postgres.allow_azure_services &&
      length(var.postgres.firewall_rules) == 0
    )
    error_message = "private_networking.postgres.public_network_access_enabled = false conflicts with postgres.allow_azure_services and postgres.firewall_rules. Firewall rules only apply to the public endpoint; remove them when disabling it."
  }

  validation {
    condition = var.private_networking.object_storage.public_network_access_enabled || (
      var.object_storage.mode == "managed" &&
      var.object_storage.api == "azure-blob" &&
      var.private_networking.object_storage.private_endpoint
    )
    error_message = "private_networking.object_storage.public_network_access_enabled = false needs managed azure-blob object storage and object_storage.private_endpoint = true."
  }

  validation {
    condition     = var.private_networking.key_vault.public_network_access_enabled || var.private_networking.key_vault.private_endpoint
    error_message = "private_networking.key_vault.public_network_access_enabled = false needs key_vault.private_endpoint = true, otherwise the vault would be unreachable."
  }

  validation {
    condition     = var.private_networking.registry.public_network_access_enabled || var.private_networking.registry.private_endpoint
    error_message = "private_networking.registry.public_network_access_enabled = false needs registry.private_endpoint = true, otherwise AKS could not pull images."
  }
}

variable "storage_data_plane_available" {
  description = "Whether the machine running Terraform can reach the storage account's data endpoints. The AzureRM provider reads queue and static-website settings over them by default. Set this to false when private_networking.object_storage.public_network_access_enabled is false and Terraform runs outside the virtual network, otherwise refreshing the storage account fails."
  type        = bool
  default     = true
}
