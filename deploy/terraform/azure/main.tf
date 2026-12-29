locals {
  tags = merge(var.tags, {
    project    = "opengeni"
    managed_by = "terraform"
    purpose    = "opengeni-deployment"
  })

  resource_group_name = var.create_resource_group ? azurerm_resource_group.this[0].name : var.resource_group_name
  acr_name            = replace("${var.name_prefix}acr", "-", "")
  aks_name            = "${var.name_prefix}-aks"
  key_vault_name      = substr(replace("${var.name_prefix}-kv", "-", ""), 0, 24)
  aks_egress_ip_name  = "${var.name_prefix}-aks-egress-ip"
  postgres_name       = coalesce(var.postgres.name, "${var.name_prefix}-postgres")
  storage_account_name = substr(
    coalesce(var.object_storage.account_name, replace("${var.name_prefix}files", "-", "")),
    0,
    24
  )
  observability_enabled                 = try(var.observability.enabled, false)
  container_insights_enabled            = local.observability_enabled && var.aks_container_insights.enabled
  container_insights_destination        = "ciworkspace"
  log_analytics_workspace_name          = coalesce(try(var.observability.log_analytics_workspace_name, null), "${var.name_prefix}-logs")
  application_insights_name             = coalesce(try(var.observability.application_insights_name, null), "${var.name_prefix}-appinsights")
  action_group_name                     = coalesce(try(var.observability.action_group_name, null), "${var.name_prefix}-alerts")
  availability_test_name                = coalesce(try(var.observability.availability_test_name, null), "${var.name_prefix}-healthz")
  availability_alert_name               = coalesce(try(var.observability.availability_alert_name, null), "${var.name_prefix}-availability")
  availability_test_geo_locations       = try(var.observability.availability_test_geo_locations, ["emea-nl-ams-azr"])
  availability_test_frequency           = try(var.observability.availability_test_frequency, 300)
  availability_test_timeout             = try(var.observability.availability_test_timeout, 30)
  availability_alert_severity           = try(var.observability.availability_alert_severity, 1)
  availability_failed_locations         = try(var.observability.availability_failed_locations, 1)
  availability_test_url                 = try(var.observability.availability_test_url, null)
  observability_action_group_short_name = try(var.observability.action_group_short_name, "opengenialrt")
  observability_alert_email_receivers   = try(var.observability.alert_email_receivers, {})
  postgres_high_availability            = try(var.managed_postgres_availability.high_availability, null)
  postgres_maintenance_window           = try(var.managed_postgres_availability.maintenance_window, null)
  postgres_update_timeout               = try(var.managed_postgres_availability.update_timeout, null)
  postgres_managed_max_connections      = try(var.managed_postgres_capacity.max_connections, null)
  postgres_alerts_enabled               = var.postgres.mode == "managed" && local.observability_enabled && var.managed_postgres_alerts != null
  postgres_alert_max_connections        = try(coalesce(var.managed_postgres_alerts.max_connections, local.postgres_managed_max_connections), null)
  aks_auto_scaling_enabled              = var.aks.auto_scaling_enabled
  aks_max_count                         = local.aks_auto_scaling_enabled ? var.aks.max_count : null
  aks_max_pods                          = var.aks.max_pods
  aks_min_count                         = local.aks_auto_scaling_enabled ? var.aks.min_count : null
  aks_node_count_for_pool               = local.aks_auto_scaling_enabled ? null : var.aks.node_count
  aks_os_disk_size_gb                   = var.aks.os_disk_size_gb
  aks_os_disk_type                      = var.aks.os_disk_type
  aks_temporary_name_for_rotation       = var.aks.temporary_name_for_rotation
  aks_vm_size                           = var.aks.vm_size
  aks_rotation_preflight                = try(var.aks_rollout.rotation_preflight, null)
  aks_existing_node_pool                = try(data.azurerm_kubernetes_cluster_node_pool.existing[0], null)
  aks_existing_auto_scaling_enabled     = coalesce(try(local.aks_existing_node_pool.auto_scaling_enabled, null), false)
  aks_existing_node_count               = try(local.aks_existing_node_pool.node_count, null)
  aks_rotation_count_matches_live = try(
    local.aks_rotation_preflight.observed_node_count == local.aks_existing_node_count,
    false
  )
  aks_rotation_count_within_bounds = try(
    local.aks_rotation_count_matches_live &&
    local.aks_existing_node_count >= local.aks_min_count &&
    local.aks_existing_node_count <= local.aks_max_count,
    false
  )
  aks_rotation_quota_within_limit = try(
    local.aks_rotation_preflight.regional_vcpu_used +
    local.aks_existing_node_count * local.aks_rotation_preflight.rotation_vcpu_per_node <=
    local.aks_rotation_preflight.regional_vcpu_limit,
    false
  )
  dns_zone_contributor_principals = {
    for item in flatten([
      for assignment_name, assignment in var.dns_zone_contributor_assignments : [
        for principal_id in assignment.principal_ids : {
          key                 = "${assignment_name}/${principal_id}"
          resource_group_name = assignment.resource_group_name
          zone_name           = assignment.zone_name
          principal_id        = principal_id
        }
      ]
    ]) : item.key => item
  }
}

data "azurerm_client_config" "current" {}

data "azurerm_kubernetes_cluster_node_pool" "existing" {
  count = var.aks_existing_pool ? 1 : 0

  name                    = "system"
  kubernetes_cluster_name = local.aks_name
  resource_group_name     = local.resource_group_name
}

resource "azurerm_resource_group" "this" {
  count    = var.create_resource_group ? 1 : 0
  name     = var.resource_group_name
  location = var.location
  tags     = local.tags
}

resource "azurerm_container_registry" "this" {
  name                = local.acr_name
  resource_group_name = local.resource_group_name
  location            = var.location
  sku                 = local.registry_sku
  admin_enabled       = false
  tags                = local.tags

  # null is the provider default (enabled), exactly what an absent argument
  # means, so nothing changes for a deployment that does not opt out.
  public_network_access_enabled = local.registry_public_network_access_enabled ? null : false
}

resource "azurerm_public_ip" "aks_egress" {
  name                = local.aks_egress_ip_name
  resource_group_name = local.resource_group_name
  location            = var.location
  allocation_method   = "Static"
  sku                 = "Standard"
  tags                = local.tags
}

resource "azurerm_kubernetes_cluster" "this" {
  name                      = local.aks_name
  resource_group_name       = local.resource_group_name
  location                  = var.location
  dns_prefix                = coalesce(var.aks.dns_prefix, "${var.name_prefix}-aks")
  kubernetes_version        = var.aks.kubernetes_version
  oidc_issuer_enabled       = true
  workload_identity_enabled = true
  tags                      = local.tags

  # Private networking. With the mode off every argument here is null, which
  # is the provider default: a public API server and nodes in the AKS-managed
  # virtual network. Changing private_cluster_enabled, private_dns_zone_id, or
  # the node subnet on an existing cluster replaces it. For an existing
  # cluster (aks_existing_pool = true) private_dns_zone_id is left out: the
  # live cluster lookup does not report it, and an absent value keeps the one
  # in state, so this argument can never plan a replacement there.
  private_cluster_enabled             = local.aks_private_cluster_enabled ? true : null
  private_dns_zone_id                 = local.aks_private_cluster_enabled && !var.aks_existing_pool ? var.private_networking.aks.private_dns_zone : null
  private_cluster_public_fqdn_enabled = local.aks_private_cluster_enabled && var.private_networking.aks.public_fqdn_enabled ? true : null

  default_node_pool {
    name                 = "system"
    auto_scaling_enabled = local.aks_auto_scaling_enabled
    max_count            = local.aks_max_count
    max_pods             = local.aks_max_pods
    min_count            = local.aks_min_count
    # AzureRM 4.72.0 rejects node_count updates on an existing autoscaled pool.
    # Keep the requested count for validation, but let Azure/autoscaling state
    # own the live count whenever autoscaling is enabled.
    node_count                  = local.aks_node_count_for_pool
    os_disk_size_gb             = local.aks_os_disk_size_gb
    os_disk_type                = local.aks_os_disk_type
    temporary_name_for_rotation = local.aks_temporary_name_for_rotation
    vm_size                     = local.aks_vm_size
    vnet_subnet_id              = local.aks_nodes_subnet_id

    upgrade_settings {
      drain_timeout_in_minutes      = var.aks.node_pool_upgrade_drain_timeout_minutes
      max_surge                     = var.aks.node_pool_upgrade_max_surge
      node_soak_duration_in_minutes = var.aks.node_pool_upgrade_node_soak_minutes
    }
  }

  identity {
    type = "SystemAssigned"
  }

  # Unset keeps Azure's autoscaler profile untouched. Setting it manages only
  # the scale-down threshold; every other field keeps Azure's default.
  dynamic "auto_scaler_profile" {
    for_each = var.aks.scale_down_utilization_threshold == null ? [] : [var.aks.scale_down_utilization_threshold]

    content {
      scale_down_utilization_threshold = tostring(auto_scaler_profile.value)
    }
  }

  # Unset means no node OS window: Terraform removes one created outside it.
  # Set it to keep a weekly window for node image upgrades.
  dynamic "maintenance_window_node_os" {
    for_each = var.aks.node_os_maintenance_window == null ? [] : [var.aks.node_os_maintenance_window]

    content {
      frequency   = "Weekly"
      interval    = maintenance_window_node_os.value.interval_weeks
      day_of_week = maintenance_window_node_os.value.day_of_week
      start_time  = maintenance_window_node_os.value.start_time
      duration    = maintenance_window_node_os.value.duration_hours
      utc_offset  = maintenance_window_node_os.value.utc_offset
      start_date  = maintenance_window_node_os.value.start_date
    }
  }

  network_profile {
    network_plugin    = "azure"
    load_balancer_sku = "standard"
    outbound_type     = "loadBalancer"
    # Unset keeps Azure's defaults (10.0.0.0/16 and 10.0.0.10). Both replace
    # an existing cluster when changed.
    service_cidr   = local.aks_requested_service_cidr
    dns_service_ip = local.aks_requested_dns_service_ip
    # Unset leaves the policy engine alone: none on a cluster this module
    # created, and whatever an operator installed outside Terraform. Without
    # an engine AKS ignores every NetworkPolicy, including the one that keeps
    # sandbox Pods off the instance metadata endpoint. Installing one on an
    # existing cluster reimages every node pool at once. Switching an
    # installed engine to the other one replaces the cluster; unsetting the
    # variable later leaves the installed engine in place.
    network_policy = var.aks.network_policy

    load_balancer_profile {
      outbound_ip_address_ids  = [azurerm_public_ip.aks_egress.id]
      outbound_ports_allocated = var.aks_outbound_ports_allocated
    }
  }

  dynamic "microsoft_defender" {
    for_each = var.aks.microsoft_defender_log_analytics_workspace_id == null ? [] : [var.aks.microsoft_defender_log_analytics_workspace_id]

    content {
      log_analytics_workspace_id = microsoft_defender.value
    }
  }

  # Container Insights uses managed-identity (AAD) ingestion. Its collection
  # scope comes only from the data collection rule association below; the
  # addon never falls back to legacy workspace-key collection.
  dynamic "oms_agent" {
    for_each = local.container_insights_enabled ? [azurerm_log_analytics_workspace.observability[0].id] : []

    content {
      log_analytics_workspace_id      = oms_agent.value
      msi_auth_for_monitoring_enabled = true
    }
  }

  lifecycle {
    ignore_changes = [
      microsoft_defender[0].log_analytics_workspace_id,
    ]

    precondition {
      condition = !local.aks_auto_scaling_enabled || (
        local.aks_min_count != null &&
        local.aks_max_count != null &&
        local.aks_min_count <= var.aks.node_count &&
        var.aks.node_count <= local.aks_max_count
      )
      error_message = "AKS autoscaling requires min_count <= node_count <= max_count."
    }

    precondition {
      condition     = !var.aks_existing_pool || contains(["bounds", "rotation"], var.aks_rollout.phase)
      error_message = "Existing AKS pools must explicitly select the bounds or rotation rollout phase; direct is reserved for new-cluster compatibility."
    }

    precondition {
      condition = var.aks_rollout.phase != "bounds" || (
        local.aks_auto_scaling_enabled &&
        local.aks_node_count_for_pool == null
      )
      error_message = "The AKS bounds rollout requires autoscaling and must omit an explicit fixed-pool node_count."
    }

    precondition {
      condition = var.aks_rollout.phase != "bounds" || (
        var.aks_rollout.expected_existing != null &&
        try(var.aks_rollout.expected_existing.auto_scaling_enabled, true) == local.aks_existing_auto_scaling_enabled &&
        try(var.aks_rollout.expected_existing.vm_size, null) == local.aks_existing_node_pool.vm_size &&
        try(var.aks_rollout.expected_existing.max_pods, null) == local.aks_existing_node_pool.max_pods &&
        try(var.aks_rollout.expected_existing.os_disk_size_gb, null) == local.aks_existing_node_pool.os_disk_size_gb &&
        try(var.aks_rollout.expected_existing.os_disk_type, null) == local.aks_existing_node_pool.os_disk_type &&
        var.aks.vm_size == local.aks_existing_node_pool.vm_size &&
        var.aks.max_pods == local.aks_existing_node_pool.max_pods &&
        var.aks.os_disk_size_gb == local.aks_existing_node_pool.os_disk_size_gb &&
        var.aks.os_disk_type == local.aks_existing_node_pool.os_disk_type &&
        try(var.aks_rollout.expected_existing.temporary_name_for_rotation, null) == null &&
        var.aks.temporary_name_for_rotation == null &&
        (
          try(var.aks_rollout.expected_existing.auto_scaling_enabled, true) ||
          (
            var.aks.node_count == local.aks_existing_node_count &&
            local.aks_existing_node_count >= local.aks_min_count &&
            local.aks_existing_node_count <= local.aks_max_count
          )
        )
      )
      error_message = "AKS bounds rollout must match the refreshed live system pool for SKU, pod density, disk, and autoscaling; a fixed-to-autoscaled transition must also bind the exact live count inside the requested bounds; rotation settings must remain null."
    }

    precondition {
      condition = var.aks_rollout.phase != "rotation" || (
        local.aks_rotation_count_within_bounds &&
        local.aks_rotation_quota_within_limit
      )
      error_message = "AKS rotation requires a refreshed provider count within the requested bounds and enough regional vCPU quota for the temporary pool."
    }

    precondition {
      condition     = !var.aks_existing_pool || local.aks_existing_network_matches
      error_message = "private_networking would move the existing AKS cluster to a different node subnet, change whether its API server is private, or change its service range or cluster DNS address, and each of those replaces the cluster. Turning private_networking off for a cluster built in a virtual network does the same. Keep private_networking.aks.nodes_in_virtual_network, the node subnet, private_cluster_enabled, service_cidr, and dns_service_ip equal to the live cluster (leave service_cidr and dns_service_ip unset to keep the live values), or build a new cluster and migrate to it."
    }

    precondition {
      condition     = !local.private_link_dns_existing_cluster_unconfirmed
      error_message = "Closing a public endpoint whose private DNS zone the module links to an existing network, on an existing AKS cluster: running nodes keep the DNS servers they had when they started until they restart, so the network's current DNS setting does not show whether they resolve the zone through that link. Check from a pod that each closed service resolves to a private address (restart or reimage the nodes first if the network's DNS servers changed since they started), then set private_networking.private_dns_zones.resolution_confirmed = true."
    }

    # The AKS private DNS zone mode is kept from state for an existing cluster
    # (see private_dns_zone_id above). When state holds a mode, a request for
    # the other one is refused rather than silently ignored.
    postcondition {
      condition = (
        !(var.aks_existing_pool && local.aks_private_cluster_enabled) ||
        !contains(["system", "none"], lower(coalesce(self.private_dns_zone_id, "-"))) ||
        lower(self.private_dns_zone_id) == lower(var.private_networking.aks.private_dns_zone)
      )
      error_message = "private_networking.aks.private_dns_zone differs from the AKS private DNS zone mode of the existing cluster. Changing it replaces the cluster, so the module keeps the live mode. Set aks.private_dns_zone to the cluster's current mode, or build a new cluster and migrate to it."
    }
  }
}

resource "azurerm_role_assignment" "aks_acr_pull" {
  count                = var.create_acr_pull_role_assignment ? 1 : 0
  principal_id         = azurerm_kubernetes_cluster.this.kubelet_identity[0].object_id
  role_definition_name = "AcrPull"
  scope                = azurerm_container_registry.this.id
}

resource "azurerm_role_assignment" "aks_network_public_ip" {
  count                = var.create_aks_network_role_assignment ? 1 : 0
  principal_id         = azurerm_kubernetes_cluster.this.identity[0].principal_id
  role_definition_name = "Network Contributor"
  scope                = azurerm_public_ip.aks_egress.id
}

resource "azurerm_role_assignment" "aks_admin_principals" {
  for_each             = var.aks_admin_principal_ids
  principal_id         = each.value
  role_definition_name = "Azure Kubernetes Service Cluster Admin Role"
  scope                = azurerm_kubernetes_cluster.this.id
}

resource "azurerm_role_assignment" "dns_zone_contributors" {
  for_each             = local.dns_zone_contributor_principals
  principal_id         = each.value.principal_id
  role_definition_name = "DNS Zone Contributor"
  scope                = "/subscriptions/${data.azurerm_client_config.current.subscription_id}/resourceGroups/${each.value.resource_group_name}/providers/Microsoft.Network/dnsZones/${each.value.zone_name}"
}

resource "azurerm_key_vault" "this" {
  name                       = local.key_vault_name
  resource_group_name        = local.resource_group_name
  location                   = var.location
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  purge_protection_enabled   = var.key_vault.purge_protection_enabled
  soft_delete_retention_days = 7
  tags                       = local.tags

  public_network_access_enabled = local.key_vault_public_network_access_enabled ? null : false
}

resource "azurerm_log_analytics_workspace" "observability" {
  count               = local.observability_enabled ? 1 : 0
  name                = local.log_analytics_workspace_name
  resource_group_name = local.resource_group_name
  location            = var.location
  sku                 = "PerGB2018"
  retention_in_days   = 30
  # -1 is the provider's "no cap" value and preserves workspaces that do not
  # collect container logs. Container Insights always installs a cap.
  daily_quota_gb = local.container_insights_enabled ? var.aks_container_insights.workspace_daily_quota_gb : -1
  tags           = local.tags
}

# A container log transform runs in its own data flow; every other stream
# keeps the untransformed default flow into its standard table.
locals {
  container_insights_transformed_streams = var.aks_container_insights.container_log_transform_kql == null ? [] : ["Microsoft-ContainerLogV2"]
  container_insights_default_streams = [
    for stream in var.aks_container_insights.streams : stream
    if !contains(local.container_insights_transformed_streams, stream)
  ]
}

resource "azurerm_monitor_data_collection_rule" "container_insights" {
  count               = local.container_insights_enabled ? 1 : 0
  name                = "MSCI-${var.location}-${local.aks_name}"
  resource_group_name = local.resource_group_name
  location            = azurerm_log_analytics_workspace.observability[0].location
  description         = "Namespace-scoped AKS Container Insights collection for Opengeni."
  tags                = local.tags

  destinations {
    log_analytics {
      name                  = local.container_insights_destination
      workspace_resource_id = azurerm_log_analytics_workspace.observability[0].id
    }
  }

  dynamic "data_flow" {
    for_each = length(local.container_insights_default_streams) > 0 ? [local.container_insights_default_streams] : []

    content {
      streams      = data_flow.value
      destinations = [local.container_insights_destination]
    }
  }

  # Ingestion-time transform for container stdout/stderr, for example to
  # redact request query strings before they are retained.
  dynamic "data_flow" {
    for_each = local.container_insights_transformed_streams

    content {
      streams       = [data_flow.value]
      destinations  = [local.container_insights_destination]
      transform_kql = var.aks_container_insights.container_log_transform_kql
      output_stream = data_flow.value
    }
  }

  data_sources {
    extension {
      name           = "ContainerInsightsExtension"
      extension_name = "ContainerInsights"
      streams        = var.aks_container_insights.streams
      extension_json = jsonencode({
        dataCollectionSettings = {
          interval               = var.aks_container_insights.data_collection_interval
          namespaceFilteringMode = "Include"
          namespaces             = var.aks_container_insights.namespaces
          enableContainerLogV2   = true
        }
      })
    }
  }
}

# Container Insights discovers its rule through this exact association name.
resource "azurerm_monitor_data_collection_rule_association" "container_insights" {
  count                   = local.container_insights_enabled ? 1 : 0
  name                    = "ContainerInsightsExtension"
  target_resource_id      = azurerm_kubernetes_cluster.this.id
  data_collection_rule_id = azurerm_monitor_data_collection_rule.container_insights[0].id
  description             = "Association of the Opengeni Container Insights data collection rule. Deleting it stops container log collection for this cluster."
}

# _LogOperation is not subject to the daily cap, so this fires after the
# workspace has stopped ingesting for the day.
resource "azurerm_monitor_scheduled_query_rules_alert_v2" "container_insights_daily_cap" {
  count                = local.container_insights_enabled ? 1 : 0
  name                 = "${var.name_prefix}-logs-daily-cap"
  resource_group_name  = local.resource_group_name
  location             = azurerm_log_analytics_workspace.observability[0].location
  scopes               = [azurerm_log_analytics_workspace.observability[0].id]
  description          = "The observability Log Analytics workspace reached its daily ingestion cap and stopped collecting container logs until the daily reset."
  severity             = 2
  evaluation_frequency = "PT15M"
  # Log search alerts evaluate on TimeGenerated without latency compensation.
  # The OverQuota record is usually a single row, so a window wider than the
  # evaluation frequency keeps a late-arriving record from falling between
  # evaluations. The rule is stateless; muting stops it re-notifying every
  # evaluation while that record stays inside the window.
  window_duration                   = "PT1H"
  mute_actions_after_alert_duration = "PT6H"
  tags                              = local.tags

  criteria {
    query                   = "_LogOperation | where Category =~ \"Ingestion\" | where Detail contains \"OverQuota\""
    time_aggregation_method = "Count"
    threshold               = 0
    operator                = "GreaterThan"

    failing_periods {
      minimum_failing_periods_to_trigger_alert = 1
      number_of_evaluation_periods             = 1
    }
  }

  action {
    action_groups = [azurerm_monitor_action_group.observability[0].id]
  }
}

# Collection can stop without the cap being reached: a deleted association,
# an agent that cannot authenticate, or the addon removed out of band. The
# listed namespaces always log, so an empty window means collection stopped.
resource "azurerm_monitor_scheduled_query_rules_alert_v2" "container_insights_no_data" {
  count                = local.container_insights_enabled ? 1 : 0
  name                 = "${var.name_prefix}-logs-collection-stopped"
  resource_group_name  = local.resource_group_name
  location             = azurerm_log_analytics_workspace.observability[0].location
  scopes               = [azurerm_log_analytics_workspace.observability[0].id]
  description          = "No container log lines from the collected namespaces reached the observability Log Analytics workspace in the last 30 minutes."
  severity             = 2
  evaluation_frequency = "PT15M"
  window_duration      = "PT30M"
  # Stateful: fires once when collection stops and resolves when it resumes.
  auto_mitigation_enabled = true
  tags                    = local.tags

  criteria {
    query                   = "ContainerLogV2 | where PodNamespace in (${join(", ", [for namespace in var.aks_container_insights.namespaces : "\"${namespace}\""])})"
    time_aggregation_method = "Count"
    threshold               = 1
    operator                = "LessThan"

    failing_periods {
      minimum_failing_periods_to_trigger_alert = 1
      number_of_evaluation_periods             = 1
    }
  }

  action {
    action_groups = [azurerm_monitor_action_group.observability[0].id]
  }
}

resource "azurerm_application_insights" "observability" {
  count               = local.observability_enabled ? 1 : 0
  name                = local.application_insights_name
  resource_group_name = local.resource_group_name
  location            = var.location
  application_type    = "web"
  workspace_id        = azurerm_log_analytics_workspace.observability[0].id
  retention_in_days   = 30
  tags                = local.tags
}

resource "azurerm_monitor_action_group" "observability" {
  count               = local.observability_enabled ? 1 : 0
  name                = local.action_group_name
  resource_group_name = local.resource_group_name
  short_name          = local.observability_action_group_short_name
  tags                = local.tags

  dynamic "email_receiver" {
    for_each = local.observability_alert_email_receivers

    content {
      name                    = email_receiver.key
      email_address           = email_receiver.value
      use_common_alert_schema = true
    }
  }
}

resource "azurerm_application_insights_standard_web_test" "availability" {
  count                   = local.observability_enabled ? 1 : 0
  name                    = local.availability_test_name
  resource_group_name     = local.resource_group_name
  location                = var.location
  application_insights_id = azurerm_application_insights.observability[0].id
  enabled                 = true
  frequency               = local.availability_test_frequency
  timeout                 = local.availability_test_timeout
  retry_enabled           = true
  geo_locations           = local.availability_test_geo_locations
  description             = "Opengeni production health check."
  tags                    = local.tags

  request {
    url                              = local.availability_test_url
    http_verb                        = "GET"
    follow_redirects_enabled         = true
    parse_dependent_requests_enabled = false
  }

  validation_rules {
    expected_status_code        = 200
    ssl_check_enabled           = true
    ssl_cert_remaining_lifetime = 7
  }
}

resource "azurerm_monitor_metric_alert" "availability" {
  count               = local.observability_enabled ? 1 : 0
  name                = local.availability_alert_name
  resource_group_name = local.resource_group_name
  scopes = [
    azurerm_application_insights_standard_web_test.availability[0].id,
    azurerm_application_insights.observability[0].id,
  ]
  description              = "Alerts when the Opengeni production availability test fails."
  severity                 = local.availability_alert_severity
  enabled                  = true
  auto_mitigate            = true
  frequency                = "PT1M"
  window_size              = "PT5M"
  target_resource_type     = "Microsoft.Insights/webtests"
  target_resource_location = var.location
  tags                     = local.tags

  application_insights_web_test_location_availability_criteria {
    web_test_id           = azurerm_application_insights_standard_web_test.availability[0].id
    component_id          = azurerm_application_insights.observability[0].id
    failed_location_count = local.availability_failed_locations
  }

  action {
    action_group_id = azurerm_monitor_action_group.observability[0].id
  }
}

resource "azurerm_postgresql_flexible_server" "this" {
  count                  = var.postgres.mode == "managed" ? 1 : 0
  name                   = local.postgres_name
  resource_group_name    = local.resource_group_name
  location               = coalesce(var.postgres.location, var.location)
  zone                   = var.postgres.zone
  version                = var.postgres.version
  administrator_login    = var.postgres.administrator_login
  administrator_password = var.postgres.administrator_password
  sku_name               = var.managed_postgres_capacity != null ? var.managed_postgres_capacity.sku_name : var.postgres.sku_name
  storage_mb             = var.managed_postgres_capacity != null ? var.managed_postgres_capacity.storage_mb : var.postgres.storage_mb
  storage_tier           = var.managed_postgres_capacity != null ? var.managed_postgres_capacity.storage_tier : null
  auto_grow_enabled      = var.managed_postgres_capacity != null ? var.managed_postgres_capacity.auto_grow_enabled : null
  tags                   = local.tags

  # The server always uses the public-access networking model, never a
  # delegated subnet: delegated_subnet_id can only be chosen at creation, so
  # adopting it would replace an existing server. Private access is a private
  # endpoint (network.tf), which can be added to and removed from a running
  # server, and the public endpoint is then switched off here in place. null
  # is the provider default (enabled).
  public_network_access_enabled = local.postgres_public_network_access_enabled ? null : false

  dynamic "high_availability" {
    for_each = local.postgres_high_availability == null ? [] : [local.postgres_high_availability]

    content {
      mode                      = high_availability.value.mode
      standby_availability_zone = high_availability.value.standby_availability_zone
    }
  }

  dynamic "maintenance_window" {
    for_each = local.postgres_maintenance_window == null ? [] : [local.postgres_maintenance_window]

    content {
      day_of_week  = maintenance_window.value.day_of_week
      start_hour   = maintenance_window.value.start_hour
      start_minute = maintenance_window.value.start_minute
    }
  }

  # Enabling HA provisions and seeds a standby, which can outlast the
  # provider's 60-minute update default while Azure is still working.
  dynamic "timeouts" {
    for_each = local.postgres_update_timeout == null ? [] : [local.postgres_update_timeout]

    content {
      update = timeouts.value
    }
  }

  lifecycle {
    # With high availability, planned maintenance and unplanned failover swap
    # the primary and standby zones. Terraform must not plan a failback (or
    # fail on a zone it cannot change) after Azure moved the primary; use a
    # planned failover to return the primary to a preferred zone instead.
    ignore_changes = [
      zone,
      high_availability[0].standby_availability_zone,
    ]

    postcondition {
      condition     = var.object_storage.old_version_retention_days == null || try(var.object_storage.old_version_retention_days >= self.backup_retention_days, true)
      error_message = "object_storage.old_version_retention_days is shorter than this database's backup retention. A database restored to its oldest point would name files that are already gone."
    }
  }
}

resource "azurerm_postgresql_flexible_server_database" "opengeni" {
  count     = var.postgres.mode == "managed" ? 1 : 0
  name      = "opengeni"
  server_id = azurerm_postgresql_flexible_server.this[0].id
  charset   = "UTF8"
  collation = "en_US.utf8"
}

resource "azurerm_postgresql_flexible_server_firewall_rule" "azure_services" {
  count            = var.postgres.mode == "managed" && local.postgres_public_network_access_enabled && var.postgres.allow_azure_services ? 1 : 0
  name             = "allow-azure-services"
  server_id        = azurerm_postgresql_flexible_server.this[0].id
  start_ip_address = "0.0.0.0"
  end_ip_address   = "0.0.0.0"
}

# Firewall rules govern the public endpoint only, so none are kept once it is
# disabled.
resource "azurerm_postgresql_flexible_server_firewall_rule" "aks_egress" {
  count            = var.postgres.mode == "managed" && local.postgres_public_network_access_enabled ? 1 : 0
  name             = "allow-aks-egress"
  server_id        = azurerm_postgresql_flexible_server.this[0].id
  start_ip_address = azurerm_public_ip.aks_egress.ip_address
  end_ip_address   = azurerm_public_ip.aks_egress.ip_address
}

resource "azurerm_postgresql_flexible_server_firewall_rule" "custom" {
  for_each         = var.postgres.mode == "managed" && local.postgres_public_network_access_enabled ? var.postgres.firewall_rules : {}
  name             = each.key
  server_id        = azurerm_postgresql_flexible_server.this[0].id
  start_ip_address = each.value.start_ip_address
  end_ip_address   = each.value.end_ip_address
}

resource "azurerm_postgresql_flexible_server_configuration" "pgvector" {
  count     = var.postgres.mode == "managed" ? 1 : 0
  name      = "azure.extensions"
  server_id = azurerm_postgresql_flexible_server.this[0].id
  # PG_STAT_STATEMENTS lets operators install query statistics; Azure already
  # preloads the library, so allowing it needs no restart.
  value = "PGCRYPTO,VECTOR,BTREE_GIN,PG_TRGM,PG_STAT_STATEMENTS"
}

# max_connections is a static parameter. The azurerm provider restarts the
# server after it first adopts or changes this value, so production automation
# changes it only inside a reviewed maintenance step.
resource "azurerm_postgresql_flexible_server_configuration" "max_connections" {
  count     = var.postgres.mode == "managed" && local.postgres_managed_max_connections != null ? 1 : 0
  name      = "max_connections"
  server_id = azurerm_postgresql_flexible_server.this[0].id
  value     = tostring(local.postgres_managed_max_connections)
}

resource "azurerm_monitor_metric_alert" "postgres_cpu" {
  count               = local.postgres_alerts_enabled ? 1 : 0
  name                = "${local.postgres_name}-cpu"
  resource_group_name = local.resource_group_name
  scopes              = [azurerm_postgresql_flexible_server.this[0].id]
  description         = "Alerts when managed PostgreSQL average CPU stays above ${var.managed_postgres_alerts.cpu_percent}% for 15 minutes."
  severity            = var.managed_postgres_alerts.severity
  enabled             = true
  auto_mitigate       = true
  frequency           = "PT5M"
  window_size         = "PT15M"
  tags                = local.tags

  criteria {
    metric_namespace = "Microsoft.DBforPostgreSQL/flexibleServers"
    metric_name      = "cpu_percent"
    aggregation      = "Average"
    operator         = "GreaterThan"
    threshold        = var.managed_postgres_alerts.cpu_percent
  }

  action {
    action_group_id = azurerm_monitor_action_group.observability[0].id
  }
}

resource "azurerm_monitor_metric_alert" "postgres_connections" {
  count               = local.postgres_alerts_enabled ? 1 : 0
  name                = "${local.postgres_name}-connections"
  resource_group_name = local.resource_group_name
  scopes              = [azurerm_postgresql_flexible_server.this[0].id]
  description         = "Alerts when managed PostgreSQL active connections exceed ${var.managed_postgres_alerts.connections_percent}% of max_connections (${local.postgres_alert_max_connections})."
  severity            = var.managed_postgres_alerts.severity
  enabled             = true
  auto_mitigate       = true
  frequency           = "PT1M"
  window_size         = "PT5M"
  tags                = local.tags

  criteria {
    metric_namespace = "Microsoft.DBforPostgreSQL/flexibleServers"
    metric_name      = "active_connections"
    aggregation      = "Maximum"
    operator         = "GreaterThan"
    threshold        = floor(local.postgres_alert_max_connections * var.managed_postgres_alerts.connections_percent / 100)
  }

  action {
    action_group_id = azurerm_monitor_action_group.observability[0].id
  }
}

resource "azurerm_storage_account" "files" {
  count                           = var.object_storage.mode == "managed" && var.object_storage.api == "azure-blob" ? 1 : 0
  name                            = local.storage_account_name
  resource_group_name             = local.resource_group_name
  location                        = var.location
  account_tier                    = var.object_storage.account_tier
  account_replication_type        = var.object_storage.replication_type
  allow_nested_items_to_be_public = false
  min_tls_version                 = "TLS1_2"
  public_network_access_enabled   = local.object_storage_public_network_access_enabled ? null : false
  tags                            = local.tags

  blob_properties {
    versioning_enabled = var.object_storage.versioning_enabled

    # With old_version_retention_days, the policy below moves old versions into
    # soft delete, and this keeps them recoverable for the whole window.
    delete_retention_policy {
      days = coalesce(var.object_storage.old_version_retention_days, var.object_storage.delete_retention_days)
    }

    container_delete_retention_policy {
      days = var.object_storage.delete_retention_days
    }

    dynamic "cors_rule" {
      for_each = length(var.object_storage.cors_allowed_origins) > 0 ? [1] : []
      content {
        allowed_headers    = ["*"]
        allowed_methods    = ["GET", "HEAD", "OPTIONS", "PUT"]
        allowed_origins    = var.object_storage.cors_allowed_origins
        exposed_headers    = ["*"]
        max_age_in_seconds = var.object_storage.cors_max_age_seconds
      }
    }
  }
}

resource "azurerm_storage_container" "files" {
  count                 = var.object_storage.mode == "managed" && var.object_storage.api == "azure-blob" ? 1 : 0
  name                  = var.object_storage.bucket
  storage_account_id    = azurerm_storage_account.files[0].id
  container_access_type = "private"
}

# Opt-in. Azure counts a version's age from when it was written, not from when
# it was replaced or deleted, so a rule set to the whole window could remove an
# old file's version the day after its deletion. The rule therefore only moves
# versions into soft delete, and soft delete provides the window. Current blobs
# are never matched. A storage account holds a single management policy.
resource "azurerm_storage_management_policy" "old_versions" {
  count              = var.object_storage.old_version_retention_days == null ? 0 : 1
  storage_account_id = azurerm_storage_account.files[0].id

  rule {
    name    = "expire-old-versions"
    enabled = true

    filters {
      prefix_match = ["${azurerm_storage_container.files[0].name}/"]
      blob_types   = ["blockBlob"]
    }

    actions {
      version {
        delete_after_days_since_creation = 1
      }
    }
  }
}

# OpenSandbox was removed, so this module no longer manages its dedicated node
# pool. Forget it without deleting it: another release on the cluster may still
# run sandboxes there. Delete the pool in Azure once nothing uses it (see the
# release notes).
removed {
  from = azurerm_kubernetes_cluster_node_pool.sandbox

  lifecycle {
    destroy = false
  }
}
