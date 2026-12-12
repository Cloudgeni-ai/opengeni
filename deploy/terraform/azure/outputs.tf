output "resource_group_name" {
  description = "Resource group used by the Azure reference deployment."
  value       = local.resource_group_name
}

output "aks_name" {
  description = "AKS cluster name."
  value       = azurerm_kubernetes_cluster.this.name
}

output "aks_oidc_issuer_url" {
  description = "AKS OIDC issuer URL for workload identity."
  value       = azurerm_kubernetes_cluster.this.oidc_issuer_url
}

output "acr_login_server" {
  description = "ACR login server for Opengeni images."
  value       = azurerm_container_registry.this.login_server
}

output "acr_pull_role_assignment_enabled" {
  description = "Whether this Terraform run manages the AKS AcrPull role assignment."
  value       = var.create_acr_pull_role_assignment
}

output "aks_network_role_assignment_enabled" {
  description = "Whether this Terraform run manages the AKS Network Contributor role assignment on the static public IP."
  value       = var.create_aks_network_role_assignment
}

output "aks_admin_principal_ids" {
  description = "Azure AD principal IDs granted Azure Kubernetes Service Cluster Admin Role on the created AKS cluster."
  value       = sort(tolist(var.aks_admin_principal_ids))
}

output "dns_zone_contributor_assignments" {
  description = "Azure DNS zone contributor assignments managed for deployment automation."
  value = {
    for name, assignment in var.dns_zone_contributor_assignments : name => {
      resource_group_name = assignment.resource_group_name
      zone_name           = assignment.zone_name
      principal_ids       = sort(tolist(assignment.principal_ids))
    }
  }
}

output "aks_control_plane_principal_id" {
  description = "AKS control-plane identity principal id. Use this to grant public IP join permissions when Terraform cannot manage role assignments."
  value       = azurerm_kubernetes_cluster.this.identity[0].principal_id
}

output "aks_kubelet_object_id" {
  description = "AKS kubelet identity object id. Use this to grant AcrPull when Terraform cannot manage role assignments."
  value       = try(azurerm_kubernetes_cluster.this.kubelet_identity[0].object_id, null)
}

output "aks_egress_public_ip" {
  description = "Static outbound public IP used by AKS. It is allowed through the managed Postgres firewall while that server's public endpoint is enabled."
  value       = azurerm_public_ip.aks_egress.ip_address
}

output "sandbox_node_pool" {
  description = "Dedicated OpenSandbox AKS user-pool scheduling and capacity contract, or null when disabled."
  value = var.sandbox_node_pool.enabled ? {
    id         = azurerm_kubernetes_cluster_node_pool.sandbox[0].id
    name       = azurerm_kubernetes_cluster_node_pool.sandbox[0].name
    vm_size    = azurerm_kubernetes_cluster_node_pool.sandbox[0].vm_size
    min_count  = azurerm_kubernetes_cluster_node_pool.sandbox[0].min_count
    max_count  = azurerm_kubernetes_cluster_node_pool.sandbox[0].max_count
    max_pods   = azurerm_kubernetes_cluster_node_pool.sandbox[0].max_pods
    node_label = "opengeni.ai/sandbox-pool=opensandbox"
    node_taint = "opengeni.ai/sandbox=true:NoSchedule"
  } : null
}

output "private_networking" {
  description = "Private networking layout and the resulting exposure of each service, or null when private_networking.enabled is false."
  value = local.private_networking_enabled ? {
    virtual_network_id          = local.private_network_id
    aks_nodes_subnet_id         = local.aks_nodes_subnet_id
    private_endpoints_subnet_id = local.private_endpoints_subnet_id
    private_dns_zone_ids        = local.private_dns_zone_ids
    private_endpoint_ids        = { for key, endpoint in azurerm_private_endpoint.private_link : key => endpoint.id }
    public_network_access_enabled = {
      postgres       = local.postgres_managed ? local.postgres_public_network_access_enabled : null
      object_storage = local.object_storage_managed ? local.object_storage_public_network_access_enabled : null
      key_vault      = local.key_vault_public_network_access_enabled
      registry       = local.registry_public_network_access_enabled
    }
    registry_sku                = local.registry_sku
    aks_private_cluster_enabled = local.aks_private_cluster_enabled
    aks_private_fqdn            = local.aks_private_cluster_enabled ? azurerm_kubernetes_cluster.this.private_fqdn : null
  } : null
}

output "key_vault_name" {
  description = "Key Vault name for runtime secret storage."
  value       = azurerm_key_vault.this.name
}

output "observability" {
  description = "Azure Monitor resources created when observability.enabled is true."
  value = {
    enabled                       = try(var.observability.enabled, false)
    log_analytics_workspace_id    = try(azurerm_log_analytics_workspace.observability[0].id, null)
    application_insights_id       = try(azurerm_application_insights.observability[0].id, null)
    availability_web_test_id      = try(azurerm_application_insights_standard_web_test.availability[0].id, null)
    action_group_id               = try(azurerm_monitor_action_group.observability[0].id, null)
    availability_alert_id         = try(azurerm_monitor_metric_alert.availability[0].id, null)
    postgres_cpu_alert_id         = try(azurerm_monitor_metric_alert.postgres_cpu[0].id, null)
    postgres_connections_alert_id = try(azurerm_monitor_metric_alert.postgres_connections[0].id, null)
  }
}

output "aks_container_insights" {
  description = "Namespace-scoped AKS Container Insights collection created when aks_container_insights.enabled is true."
  value = {
    enabled                  = local.container_insights_enabled
    data_collection_rule_id  = try(azurerm_monitor_data_collection_rule.container_insights[0].id, null)
    daily_cap_alert_id       = try(azurerm_monitor_scheduled_query_rules_alert_v2.container_insights_daily_cap[0].id, null)
    no_data_alert_id         = try(azurerm_monitor_scheduled_query_rules_alert_v2.container_insights_no_data[0].id, null)
    namespaces               = local.container_insights_enabled ? var.aks_container_insights.namespaces : []
    streams                  = local.container_insights_enabled ? var.aks_container_insights.streams : []
    workspace_daily_quota_gb = local.container_insights_enabled ? var.aks_container_insights.workspace_daily_quota_gb : null
  }
}

output "postgres_host" {
  description = "Postgres host to use for OPENGENI_DATABASE_URL."
  value       = var.postgres.mode == "managed" ? azurerm_postgresql_flexible_server.this[0].fqdn : var.postgres.existing_host
}

output "temporal_host" {
  description = "Temporal host to use for OPENGENI_TEMPORAL_HOST."
  value       = var.temporal.mode == "none" ? null : (var.temporal.mode == "officialChart" ? "opengeni-temporal-frontend.opengeni-platform.svc.cluster.local:7233" : var.temporal.existing_host)
}

output "temporal_namespace" {
  description = "Temporal namespace to use for OPENGENI_TEMPORAL_NAMESPACE."
  value       = var.temporal.mode == "none" ? null : var.temporal.namespace
}

output "temporal_task_queue" {
  description = "Temporal task queue to use for OPENGENI_TEMPORAL_TASK_QUEUE."
  value       = var.temporal.mode == "none" ? null : var.temporal.task_queue
}

output "object_storage_endpoint" {
  description = "Object storage endpoint for S3-compatible external storage or Azure Blob managed storage."
  value       = var.object_storage.mode == "managed" && var.object_storage.api == "azure-blob" ? azurerm_storage_account.files[0].primary_blob_endpoint : var.object_storage.endpoint
}

output "object_storage_backend" {
  description = "Runtime object storage backend."
  value       = var.object_storage.api
}

output "object_storage_bucket" {
  description = "Runtime object storage bucket/container."
  value       = var.object_storage.bucket
}

output "object_storage_azure_account_name" {
  description = "Azure Storage account name when managed Azure Blob is enabled."
  value       = var.object_storage.mode == "managed" && var.object_storage.api == "azure-blob" ? azurerm_storage_account.files[0].name : null
}

output "object_storage_azure_connection_string" {
  description = "Sensitive Azure Blob connection string for OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING when managed Azure Blob is enabled."
  value       = var.object_storage.mode == "managed" && var.object_storage.api == "azure-blob" ? azurerm_storage_account.files[0].primary_connection_string : null
  sensitive   = true
}

output "helm_set_values" {
  description = "Non-secret Helm values that connect Opengeni workloads to this Azure substrate."
  value = merge(
    {
      "global.imageRegistry"                       = azurerm_container_registry.this.login_server
      "config.OPENGENI_OBJECT_STORAGE_BACKEND"     = var.object_storage.api
      "config.OPENGENI_OBJECT_STORAGE_BUCKET"      = var.object_storage.bucket
      "config.OPENGENI_OBJECT_STORAGE_REGION"      = var.object_storage.api == "s3-compatible" ? var.object_storage.region : null
      "config.OPENGENI_OBJECT_STORAGE_S3_PROVIDER" = var.object_storage.api == "s3-compatible" ? var.object_storage.provider : null
    },
    # Postgres-only installs (temporal.mode = none) carry no Temporal settings.
    { for key, value in {
      "config.OPENGENI_TEMPORAL_HOST"       = var.temporal.mode == "officialChart" ? "opengeni-temporal-frontend.opengeni-platform.svc.cluster.local:7233" : try(var.temporal.existing_host, null)
      "config.OPENGENI_TEMPORAL_NAMESPACE"  = var.temporal.namespace
      "config.OPENGENI_TEMPORAL_TASK_QUEUE" = var.temporal.task_queue
    } : key => value if var.temporal.mode != "none" },
    # Only non-default engine settings, so default plans are unchanged.
    { for key, value in {
      "orchestrator.backend" = var.orchestrator.backend
      "orchestrator.drain"   = var.orchestrator.drain
    } : key => value if value != (key == "orchestrator.backend" ? "temporal" : "auto") },
  )
}
