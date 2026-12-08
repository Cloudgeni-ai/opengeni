mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = {
      client_id       = "00000000-0000-0000-0000-000000000001"
      object_id       = "00000000-0000-0000-0000-000000000002"
      subscription_id = "00000000-0000-0000-0000-000000000003"
      tenant_id       = "00000000-0000-0000-0000-000000000004"
    }
  }

  mock_resource "azurerm_kubernetes_cluster" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.ContainerService/managedClusters/opengeni-test-aks"
    }
  }

  mock_resource "azurerm_resource_group" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test"
    }
  }

  mock_resource "azurerm_container_registry" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.ContainerRegistry/registries/opengenitestacr"
    }
  }

  mock_resource "azurerm_public_ip" {
    defaults = {
      id         = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Network/publicIPAddresses/opengeni-test-aks-egress-ip"
      ip_address = "203.0.113.10"
    }
  }

  mock_resource "azurerm_key_vault" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.KeyVault/vaults/opengenitestkv"
    }
  }

  mock_resource "azurerm_storage_account" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Storage/storageAccounts/opengenitestfiles"
    }
  }

  mock_resource "azurerm_storage_container" {
    defaults = {
      id = "https://opengenitestfiles.blob.core.windows.net/opengeni-files"
    }
  }

  mock_resource "azurerm_postgresql_flexible_server" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.DBforPostgreSQL/flexibleServers/opengeni-test-postgres"
    }
  }

  mock_resource "azurerm_virtual_network" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Network/virtualNetworks/opengeni-test-vnet"
    }
  }

  mock_resource "azurerm_private_endpoint" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Network/privateEndpoints/opengeni-test-pe"
    }
  }

  mock_resource "azurerm_private_dns_zone" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Network/privateDnsZones/privatelink.example.test"
    }
  }

  # A live cluster created by this module without private networking: nodes in
  # the AKS-managed virtual network and a public API server.
  mock_data "azurerm_kubernetes_cluster_node_pool" {
    defaults = {
      auto_scaling_enabled = true
      max_count            = 8
      max_pods             = 30
      min_count            = 4
      name                 = "system"
      node_count           = 4
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
      vm_size              = "Standard_D4ds_v4"
      vnet_subnet_id       = ""
    }
  }

  mock_data "azurerm_kubernetes_cluster" {
    defaults = {
      private_cluster_enabled = false
    }
  }
}

# A live cluster that already runs in the given subnet with a private API
# server. Azure does not preserve resource ID casing, so the subnet ID differs
# in case from the one the configuration passes.
mock_provider "azurerm" {
  alias = "private_cluster"

  mock_data "azurerm_client_config" {
    defaults = {
      client_id       = "00000000-0000-0000-0000-000000000001"
      object_id       = "00000000-0000-0000-0000-000000000002"
      subscription_id = "00000000-0000-0000-0000-000000000003"
      tenant_id       = "00000000-0000-0000-0000-000000000004"
    }
  }

  mock_resource "azurerm_kubernetes_cluster" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.ContainerService/managedClusters/opengeni-test-aks"
    }
  }

  mock_resource "azurerm_container_registry" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.ContainerRegistry/registries/opengenitestacr"
    }
  }

  mock_resource "azurerm_key_vault" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.KeyVault/vaults/opengenitestkv"
    }
  }

  mock_resource "azurerm_storage_account" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Storage/storageAccounts/opengenitestfiles"
    }
  }

  mock_resource "azurerm_storage_container" {
    defaults = {
      id = "https://opengenitestfiles.blob.core.windows.net/opengeni-files"
    }
  }

  mock_data "azurerm_kubernetes_cluster_node_pool" {
    defaults = {
      auto_scaling_enabled = true
      max_count            = 8
      max_pods             = 30
      min_count            = 4
      name                 = "system"
      node_count           = 4
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
      vm_size              = "Standard_D4ds_v4"
      vnet_subnet_id       = "/subscriptions/TEST/resourcegroups/RG-NETWORK-TEST/providers/Microsoft.Network/virtualNetworks/HUB-SPOKE-TEST/subnets/AKS-NODES"
    }
  }

  mock_data "azurerm_kubernetes_cluster" {
    defaults = {
      private_cluster_enabled = true
      network_profile = [{
        service_cidr   = "172.20.0.0/16"
        dns_service_ip = "172.20.0.10"
      }]
    }
  }
}

override_resource {
  target = azurerm_subnet.aks_nodes
  values = {
    id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Network/virtualNetworks/opengeni-test-vnet/subnets/opengeni-test-aks-nodes"
  }
}

override_resource {
  target = azurerm_subnet.private_endpoints
  values = {
    id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Network/virtualNetworks/opengeni-test-vnet/subnets/opengeni-test-private-endpoints"
  }
}

variables {
  create_acr_pull_role_assignment = false
  deployment_phase                = "bootstrap"
  name_prefix                     = "opengeni-test"
  resource_group_name             = "rg-opengeni-test"
  postgres = {
    mode = "managed"
  }
}

# --- Mode off: nothing about an existing deployment may move ----------------

run "disabled_by_default_adds_nothing_and_leaves_every_argument_unset" {
  command = plan

  assert {
    condition = (
      length(azurerm_virtual_network.private) == 0 &&
      length(azurerm_subnet.aks_nodes) == 0 &&
      length(azurerm_subnet.private_endpoints) == 0 &&
      length(azurerm_private_dns_zone.private_link) == 0 &&
      length(azurerm_private_dns_zone_virtual_network_link.private_link) == 0 &&
      length(azurerm_private_endpoint.private_link) == 0 &&
      length(azurerm_role_assignment.aks_network_nodes_subnet) == 0 &&
      length(data.azurerm_kubernetes_cluster.existing) == 0
    )
    error_message = "With private networking off the module must not plan any network resource or extra lookup."
  }

  # null means the argument is absent from the configuration, so an existing
  # resource plans exactly as it did before the mode existed.
  assert {
    condition = (
      azurerm_kubernetes_cluster.this.private_cluster_enabled == null &&
      azurerm_kubernetes_cluster.this.private_cluster_public_fqdn_enabled == null &&
      azurerm_kubernetes_cluster.this.default_node_pool[0].vnet_subnet_id == null
    )
    error_message = "With private networking off the AKS cluster must keep its public API server and AKS-managed node network arguments unset; changing either replaces the cluster."
  }

  assert {
    condition = (
      azurerm_postgresql_flexible_server.this[0].public_network_access_enabled == null &&
      azurerm_postgresql_flexible_server.this[0].delegated_subnet_id == null &&
      azurerm_storage_account.files[0].public_network_access_enabled == null &&
      azurerm_key_vault.this.public_network_access_enabled == null &&
      azurerm_container_registry.this.public_network_access_enabled == null &&
      azurerm_container_registry.this.sku == "Standard"
    )
    error_message = "With private networking off no service may get a public-access argument, a delegated subnet, or a different registry SKU."
  }

  assert {
    condition     = length(azurerm_postgresql_flexible_server_firewall_rule.aks_egress) == 1
    error_message = "With private networking off the AKS egress firewall rule on managed PostgreSQL must remain."
  }

  assert {
    condition     = output.private_networking == null
    error_message = "The private_networking output must be null while the mode is off so existing deployments see no output change."
  }
}

run "disabled_mode_does_not_place_the_sandbox_pool_in_a_subnet" {
  command = plan

  variables {
    sandbox_node_pool = {
      enabled = true
    }
  }

  assert {
    condition     = azurerm_kubernetes_cluster_node_pool.sandbox[0].vnet_subnet_id == null
    error_message = "With private networking off the sandbox pool must keep an unset subnet; changing it cycles the pool."
  }
}

# --- Mode on, network created by the module ---------------------------------

run "created_network_adds_endpoints_and_keeps_public_access_until_asked" {
  command = apply

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
    }
    sandbox_node_pool = {
      enabled = true
    }
  }

  assert {
    condition = (
      azurerm_virtual_network.private[0].name == "opengeni-test-vnet" &&
      azurerm_virtual_network.private[0].location == "westeurope" &&
      contains(azurerm_virtual_network.private[0].address_space, "10.60.0.0/16") &&
      azurerm_subnet.aks_nodes[0].name == "opengeni-test-aks-nodes" &&
      azurerm_subnet.aks_nodes[0].address_prefixes[0] == "10.60.0.0/20" &&
      azurerm_subnet.aks_nodes[0].default_outbound_access_enabled == false &&
      azurerm_subnet.private_endpoints[0].name == "opengeni-test-private-endpoints" &&
      azurerm_subnet.private_endpoints[0].address_prefixes[0] == "10.60.16.0/24" &&
      azurerm_subnet.private_endpoints[0].default_outbound_access_enabled == false
    )
    error_message = "The created virtual network must hold a node subnet and a private endpoint subnet without implicit default outbound access."
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster.this.default_node_pool[0].vnet_subnet_id == azurerm_subnet.aks_nodes[0].id &&
      azurerm_kubernetes_cluster_node_pool.sandbox[0].vnet_subnet_id == azurerm_subnet.aks_nodes[0].id &&
      azurerm_kubernetes_cluster.this.private_cluster_enabled == null &&
      azurerm_role_assignment.aks_network_nodes_subnet[0].scope == azurerm_subnet.aks_nodes[0].id &&
      azurerm_role_assignment.aks_network_nodes_subnet[0].role_definition_name == "Network Contributor"
    )
    error_message = "Every node pool must join the node subnet, the cluster identity needs Network Contributor on it, and the API server stays public unless a private cluster is requested."
  }

  assert {
    condition = (
      join(",", sort(keys(azurerm_private_endpoint.private_link))) == "blob,key_vault,postgres,registry" &&
      alltrue([for endpoint in azurerm_private_endpoint.private_link : endpoint.subnet_id == azurerm_subnet.private_endpoints[0].id]) &&
      azurerm_private_endpoint.private_link["postgres"].private_service_connection[0].subresource_names[0] == "postgresqlServer" &&
      azurerm_private_endpoint.private_link["postgres"].private_service_connection[0].private_connection_resource_id == azurerm_postgresql_flexible_server.this[0].id &&
      azurerm_private_endpoint.private_link["blob"].private_service_connection[0].subresource_names[0] == "blob" &&
      azurerm_private_endpoint.private_link["blob"].private_service_connection[0].private_connection_resource_id == azurerm_storage_account.files[0].id &&
      azurerm_private_endpoint.private_link["key_vault"].private_service_connection[0].subresource_names[0] == "vault" &&
      azurerm_private_endpoint.private_link["key_vault"].private_service_connection[0].private_connection_resource_id == azurerm_key_vault.this.id &&
      azurerm_private_endpoint.private_link["registry"].private_service_connection[0].subresource_names[0] == "registry" &&
      azurerm_private_endpoint.private_link["registry"].private_service_connection[0].private_connection_resource_id == azurerm_container_registry.this.id &&
      alltrue([for endpoint in azurerm_private_endpoint.private_link : endpoint.private_service_connection[0].is_manual_connection == false])
    )
    error_message = "Each service needs one auto-approved private endpoint in the endpoint subnet, connected to its own resource and subresource."
  }

  assert {
    condition = (
      azurerm_private_dns_zone.private_link["postgres"].name == "privatelink.postgres.database.azure.com" &&
      azurerm_private_dns_zone.private_link["blob"].name == "privatelink.blob.core.windows.net" &&
      azurerm_private_dns_zone.private_link["key_vault"].name == "privatelink.vaultcore.azure.net" &&
      azurerm_private_dns_zone.private_link["registry"].name == "privatelink.azurecr.io" &&
      join(",", sort(keys(azurerm_private_dns_zone_virtual_network_link.private_link))) == "blob,key_vault,postgres,registry" &&
      alltrue([
        for link in azurerm_private_dns_zone_virtual_network_link.private_link :
        link.virtual_network_id == azurerm_virtual_network.private[0].id &&
        link.resource_group_name == "rg-opengeni-test" &&
        link.registration_enabled == false
      ])
    )
    error_message = "Created private DNS zones must use the Azure private link names and be linked to the created virtual network."
  }

  # Private endpoints are added next to the public endpoints. Closing the
  # public side is a separate, explicit step.
  assert {
    condition = (
      azurerm_postgresql_flexible_server.this[0].public_network_access_enabled == null &&
      azurerm_postgresql_flexible_server.this[0].delegated_subnet_id == null &&
      azurerm_storage_account.files[0].public_network_access_enabled == null &&
      azurerm_key_vault.this.public_network_access_enabled == null &&
      azurerm_container_registry.this.public_network_access_enabled == null &&
      length(azurerm_postgresql_flexible_server_firewall_rule.aks_egress) == 1
    )
    error_message = "Enabling the mode must not disable any public endpoint or remove the PostgreSQL firewall rule by itself."
  }

  assert {
    condition     = azurerm_container_registry.this.sku == "Premium"
    error_message = "A registry private endpoint requires the Premium SKU."
  }

  assert {
    condition = (
      output.private_networking.virtual_network_id == azurerm_virtual_network.private[0].id &&
      output.private_networking.aks_nodes_subnet_id == azurerm_subnet.aks_nodes[0].id &&
      output.private_networking.private_endpoints_subnet_id == azurerm_subnet.private_endpoints[0].id &&
      output.private_networking.registry_sku == "Premium" &&
      output.private_networking.aks_private_cluster_enabled == false &&
      output.private_networking.aks_private_fqdn == null &&
      output.private_networking.public_network_access_enabled.postgres == true &&
      output.private_networking.public_network_access_enabled.object_storage == true &&
      output.private_networking.public_network_access_enabled.key_vault == true &&
      output.private_networking.public_network_access_enabled.registry == true
    )
    error_message = "The private_networking output must report the layout and that every public endpoint is still open."
  }
}

run "public_access_is_disabled_per_service_and_firewall_rules_are_dropped" {
  command = apply

  variables {
    private_networking = {
      enabled        = true
      aks            = { nodes_in_virtual_network = true }
      postgres       = { public_network_access_enabled = false }
      object_storage = { public_network_access_enabled = false }
      key_vault      = { public_network_access_enabled = false }
      registry       = { public_network_access_enabled = false }
    }
  }

  assert {
    condition = (
      azurerm_postgresql_flexible_server.this[0].public_network_access_enabled == false &&
      azurerm_storage_account.files[0].public_network_access_enabled == false &&
      azurerm_key_vault.this.public_network_access_enabled == false &&
      azurerm_container_registry.this.public_network_access_enabled == false &&
      azurerm_container_registry.this.sku == "Premium"
    )
    error_message = "Each service must have its public endpoint disabled when asked."
  }

  # Still the public-access networking model: only the endpoint is closed.
  assert {
    condition     = azurerm_postgresql_flexible_server.this[0].delegated_subnet_id == null
    error_message = "The module must never move PostgreSQL to a delegated subnet; that replaces the server."
  }

  assert {
    condition = (
      length(azurerm_postgresql_flexible_server_firewall_rule.aks_egress) == 0 &&
      length(azurerm_postgresql_flexible_server_firewall_rule.azure_services) == 0 &&
      length(azurerm_postgresql_flexible_server_firewall_rule.custom) == 0
    )
    error_message = "Firewall rules only govern the public endpoint and must not be kept once it is disabled."
  }

  assert {
    condition = (
      output.private_networking.public_network_access_enabled.postgres == false &&
      output.private_networking.public_network_access_enabled.object_storage == false &&
      output.private_networking.public_network_access_enabled.key_vault == false &&
      output.private_networking.public_network_access_enabled.registry == false
    )
    error_message = "The private_networking output must report the closed public endpoints."
  }
}

run "one_service_can_stay_public_without_a_private_endpoint" {
  command = apply

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      registry = { private_endpoint = false }
      postgres = { public_network_access_enabled = false }
    }
  }

  assert {
    condition = (
      join(",", sort(keys(azurerm_private_endpoint.private_link))) == "blob,key_vault,postgres" &&
      join(",", sort(keys(azurerm_private_dns_zone.private_link))) == "blob,key_vault,postgres" &&
      azurerm_container_registry.this.sku == "Standard" &&
      azurerm_container_registry.this.public_network_access_enabled == null &&
      azurerm_postgresql_flexible_server.this[0].public_network_access_enabled == false &&
      azurerm_storage_account.files[0].public_network_access_enabled == null
    )
    error_message = "Private endpoints and public access are chosen per service; a registry without a private endpoint keeps the Standard SKU."
  }
}

run "external_postgres_and_storage_get_no_endpoint" {
  command = apply

  variables {
    postgres = {
      mode = "external"
    }
    object_storage = {
      mode = "external"
      api  = "azure-blob"
    }
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
    }
  }

  assert {
    condition = (
      join(",", sort(keys(azurerm_private_endpoint.private_link))) == "key_vault,registry" &&
      output.private_networking.public_network_access_enabled.postgres == null &&
      output.private_networking.public_network_access_enabled.object_storage == null
    )
    error_message = "The module only adds private endpoints for the services it creates."
  }
}

run "private_api_server_uses_the_aks_managed_zone_by_default" {
  command = apply

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
        service_cidr             = "172.20.0.0/16"
        dns_service_ip           = "172.20.0.10"
      }
    }
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster.this.private_cluster_enabled == true &&
      azurerm_kubernetes_cluster.this.private_dns_zone_id == "System" &&
      azurerm_kubernetes_cluster.this.private_cluster_public_fqdn_enabled == null &&
      azurerm_kubernetes_cluster.this.network_profile[0].service_cidr == "172.20.0.0/16" &&
      azurerm_kubernetes_cluster.this.network_profile[0].dns_service_ip == "172.20.0.10" &&
      output.private_networking.aks_private_cluster_enabled == true
    )
    error_message = "A private cluster must use the AKS-managed private DNS zone and the requested service addresses."
  }
}

run "private_api_server_without_a_zone_publishes_the_public_fqdn" {
  command = apply

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
        private_dns_zone         = "None"
        public_fqdn_enabled      = true
      }
    }
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster.this.private_cluster_enabled == true &&
      azurerm_kubernetes_cluster.this.private_dns_zone_id == "None" &&
      azurerm_kubernetes_cluster.this.private_cluster_public_fqdn_enabled == true
    )
    error_message = "A private cluster without a private DNS zone must publish the public FQDN that resolves to the private address."
  }
}

# --- Mode on, existing network ----------------------------------------------

run "existing_network_and_zones_are_used_by_id_and_nothing_is_created" {
  command = apply

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      private_dns_zones = {
        create = false
        existing_ids = {
          postgres  = "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
          blob      = "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.blob.core.windows.net"
          key_vault = "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.vaultcore.azure.net"
          registry  = "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.azurecr.io"
        }
      }
    }
  }

  assert {
    condition = (
      length(azurerm_virtual_network.private) == 0 &&
      length(azurerm_subnet.aks_nodes) == 0 &&
      length(azurerm_subnet.private_endpoints) == 0 &&
      length(azurerm_private_dns_zone.private_link) == 0 &&
      length(azurerm_private_dns_zone_virtual_network_link.private_link) == 0
    )
    error_message = "With an existing network and existing zones the module must create no network, subnet, zone, or link."
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster.this.default_node_pool[0].vnet_subnet_id == "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes" &&
      azurerm_role_assignment.aks_network_nodes_subnet[0].scope == "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes" &&
      alltrue([
        for endpoint in azurerm_private_endpoint.private_link :
        endpoint.subnet_id == "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
      ]) &&
      azurerm_private_endpoint.private_link["postgres"].private_dns_zone_group[0].private_dns_zone_ids[0] == "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com" &&
      azurerm_private_endpoint.private_link["blob"].private_dns_zone_group[0].private_dns_zone_ids[0] == "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.blob.core.windows.net" &&
      azurerm_private_endpoint.private_link["key_vault"].private_dns_zone_group[0].private_dns_zone_ids[0] == "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.vaultcore.azure.net" &&
      azurerm_private_endpoint.private_link["registry"].private_dns_zone_group[0].private_dns_zone_ids[0] == "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.azurecr.io"
    )
    error_message = "Existing subnets and zones must be wired through unchanged."
  }

  assert {
    condition     = output.private_networking.virtual_network_id == "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
    error_message = "The output must report the existing virtual network."
  }
}

run "existing_zones_are_linked_in_their_own_resource_group_on_request" {
  command = apply

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      private_dns_zones = {
        link_existing_to_virtual_network = true
        existing_ids = {
          postgres = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
        }
      }
    }
  }

  assert {
    condition = (
      join(",", sort(keys(azurerm_private_dns_zone.private_link))) == "blob,key_vault,registry" &&
      azurerm_private_dns_zone_virtual_network_link.private_link["postgres"].resource_group_name == "rg-dns-test" &&
      azurerm_private_dns_zone_virtual_network_link.private_link["postgres"].private_dns_zone_name == "privatelink.postgres.database.azure.com" &&
      azurerm_private_dns_zone_virtual_network_link.private_link["blob"].resource_group_name == "rg-opengeni-test" &&
      azurerm_private_endpoint.private_link["postgres"].private_dns_zone_group[0].private_dns_zone_ids[0] == "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
    )
    error_message = "Existing and created zones can be mixed; a requested link to an existing zone is created in that zone's resource group."
  }
}

run "existing_zone_in_another_subscription_cannot_be_linked_from_here" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      private_dns_zones = {
        link_existing_to_virtual_network = true
        existing_ids = {
          postgres = "/subscriptions/00000000-0000-0000-0000-00000000aaaa/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
        }
      }
    }
  }

  expect_failures = [
    azurerm_private_dns_zone_virtual_network_link.private_link["postgres"],
  ]
}

# Endpoints only: the cluster stays where it is. This is the shape an existing
# deployment uses, because its cluster cannot move to another network.
run "endpoints_can_be_added_without_moving_the_cluster" {
  command = apply

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = false
      }
    }
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster.this.default_node_pool[0].vnet_subnet_id == null &&
      azurerm_kubernetes_cluster.this.private_cluster_enabled == null &&
      length(azurerm_subnet.aks_nodes) == 0 &&
      length(azurerm_role_assignment.aks_network_nodes_subnet) == 0 &&
      length(azurerm_private_endpoint.private_link) == 4 &&
      output.private_networking.aks_nodes_subnet_id == null
    )
    error_message = "With aks.nodes_in_virtual_network = false the cluster's network arguments must stay unset while the endpoints are still created."
  }
}

# --- Existing clusters -------------------------------------------------------

run "existing_cluster_refuses_a_move_into_the_virtual_network" {
  command = plan

  variables {
    aks_existing_pool = true
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
    }
  }

  expect_failures = [
    azurerm_kubernetes_cluster.this,
  ]
}

run "existing_cluster_accepts_endpoints_when_its_network_is_untouched" {
  command = plan

  variables {
    aks_existing_pool = true
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = false
      }
    }
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster.this.default_node_pool[0].vnet_subnet_id == null &&
      azurerm_kubernetes_cluster.this.private_cluster_enabled == null &&
      length(azurerm_private_endpoint.private_link) == 4
    )
    error_message = "An existing cluster in the AKS-managed network must be able to add private endpoints without any cluster network change."
  }
}

run "existing_private_cluster_keeps_planning_against_its_own_subnet" {
  command = plan
  # Earlier runs apply clusters into the shared state; an existing cluster
  # plans against its own.
  state_key = "existing_private_cluster"
  providers = {
    azurerm = azurerm.private_cluster
  }

  variables {
    aks_existing_pool = true
    postgres = {
      mode = "external"
    }
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled = true
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
      }
    }
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster.this.private_cluster_enabled == true &&
      azurerm_kubernetes_cluster.this.default_node_pool[0].vnet_subnet_id == "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
    )
    error_message = "A cluster that was created private must keep passing the existing-cluster guard, whatever casing Azure reports for its subnet ID."
  }
}

run "existing_private_cluster_refuses_a_public_api_server" {
  command = plan
  # Earlier runs apply clusters into the shared state; an existing cluster
  # plans against its own.
  state_key = "existing_private_cluster"
  providers = {
    azurerm = azurerm.private_cluster
  }

  variables {
    aks_existing_pool = true
    postgres = {
      mode = "external"
    }
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
    }
  }

  expect_failures = [
    azurerm_kubernetes_cluster.this,
  ]
}

# Turning the mode off sets every network argument back to null, which
# replaces a cluster built in a virtual network. The guard runs whenever the
# cluster exists, not only while the mode is on.
run "existing_private_cluster_refuses_turning_the_mode_off" {
  command = plan
  # Earlier runs apply clusters into the shared state; an existing cluster
  # plans against its own.
  state_key = "existing_private_cluster"
  providers = {
    azurerm = azurerm.private_cluster
  }

  variables {
    aks_existing_pool = true
    postgres = {
      mode = "external"
    }
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
  }

  expect_failures = [
    azurerm_kubernetes_cluster.this,
  ]
}

run "existing_private_cluster_accepts_its_own_service_range" {
  command = plan
  # Earlier runs apply clusters into the shared state; an existing cluster
  # plans against its own.
  state_key = "existing_private_cluster"
  providers = {
    azurerm = azurerm.private_cluster
  }

  variables {
    aks_existing_pool = true
    postgres = {
      mode = "external"
    }
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled = true
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
        service_cidr             = "172.20.0.0/16"
        dns_service_ip           = "172.20.0.10"
      }
    }
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster.this.network_profile[0].service_cidr == "172.20.0.0/16" &&
      azurerm_kubernetes_cluster.this.network_profile[0].dns_service_ip == "172.20.0.10"
    )
    error_message = "Service addresses equal to the live cluster's must pass the existing-cluster guard."
  }
}

run "existing_private_cluster_refuses_another_service_range" {
  command = plan
  # Earlier runs apply clusters into the shared state; an existing cluster
  # plans against its own.
  state_key = "existing_private_cluster"
  providers = {
    azurerm = azurerm.private_cluster
  }

  variables {
    aks_existing_pool = true
    postgres = {
      mode = "external"
    }
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled = true
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
        service_cidr             = "172.21.0.0/16"
        dns_service_ip           = "172.21.0.10"
      }
    }
  }

  expect_failures = [
    azurerm_kubernetes_cluster.this,
  ]
}

run "existing_private_cluster_refuses_another_cluster_dns_address" {
  command = plan
  # Earlier runs apply clusters into the shared state; an existing cluster
  # plans against its own.
  state_key = "existing_private_cluster"
  providers = {
    azurerm = azurerm.private_cluster
  }

  variables {
    aks_existing_pool = true
    postgres = {
      mode = "external"
    }
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled = true
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
        service_cidr             = "172.20.0.0/16"
        dns_service_ip           = "172.20.0.11"
      }
    }
  }

  expect_failures = [
    azurerm_kubernetes_cluster.this,
  ]
}

run "existing_private_cluster_keeps_its_private_dns_zone_mode" {
  command = plan
  # Earlier runs apply clusters into the shared state; an existing cluster
  # plans against its own.
  state_key = "existing_private_cluster"
  providers = {
    azurerm = azurerm.private_cluster
  }

  # What state holds for a cluster created with the AKS-managed zone. The
  # module sends no private_dns_zone_id for an existing cluster, so the planned
  # value is this one.
  override_resource {
    target          = azurerm_kubernetes_cluster.this
    override_during = plan
    values = {
      id                  = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.ContainerService/managedClusters/opengeni-test-aks"
      private_dns_zone_id = "System"
    }
  }

  variables {
    aks_existing_pool = true
    postgres = {
      mode = "external"
    }
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled = true
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
      }
    }
  }

  assert {
    condition     = azurerm_kubernetes_cluster.this.private_dns_zone_id == "System"
    error_message = "An existing cluster must keep the private DNS zone mode it has; the module must not send one."
  }
}

run "existing_private_cluster_refuses_another_private_dns_zone_mode" {
  command = plan
  # Earlier runs apply clusters into the shared state; an existing cluster
  # plans against its own.
  state_key = "existing_private_cluster"
  providers = {
    azurerm = azurerm.private_cluster
  }

  # What state holds for a cluster created with the AKS-managed zone. The
  # module sends no private_dns_zone_id for an existing cluster, so the planned
  # value is this one.
  override_resource {
    target          = azurerm_kubernetes_cluster.this
    override_during = plan
    values = {
      id                  = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.ContainerService/managedClusters/opengeni-test-aks"
      private_dns_zone_id = "System"
    }
  }

  variables {
    aks_existing_pool = true
    postgres = {
      mode = "external"
    }
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled = true
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
        private_dns_zone         = "None"
        public_fqdn_enabled      = true
      }
    }
  }

  expect_failures = [
    azurerm_kubernetes_cluster.this,
  ]
}

# --- Validation: inconsistent input fails before any provider call -----------

run "rejects_private_settings_while_the_mode_is_off" {
  command = plan

  variables {
    private_networking = {
      postgres = { public_network_access_enabled = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_a_private_api_server_while_the_mode_is_off" {
  command = plan

  variables {
    private_networking = {
      aks = { nodes_in_virtual_network = true, private_cluster_enabled = true }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_the_mode_without_an_explicit_cluster_network_choice" {
  command = plan

  variables {
    private_networking = {
      enabled = true
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_an_existing_network_without_an_id" {
  command = plan

  variables {
    private_networking = {
      enabled         = true
      aks             = { nodes_in_virtual_network = true }
      virtual_network = { create = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_a_created_network_with_an_existing_id" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      virtual_network = {
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_a_malformed_network_id" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      virtual_network = {
        create      = false
        existing_id = "hub-spoke-test"
      }
      subnets = {
        aks_nodes         = { existing_id = "aks-nodes" }
        private_endpoints = { existing_id = "private-endpoints" }
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_existing_subnets_inside_a_created_network" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      subnets = {
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_a_subnet_from_another_network" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/other-network-test/subnets/private-endpoints"
        }
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_an_existing_network_without_the_subnets_it_needs" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_one_shared_subnet_for_nodes_and_endpoints" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/shared"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/shared"
        }
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_an_invalid_address_range" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      subnets = {
        aks_nodes = { address_prefix = "10.60.0.0/40" }
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_missing_zones_when_zone_creation_is_off" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      private_dns_zones = {
        create = false
        existing_ids = {
          postgres = "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
        }
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_a_zone_passed_to_the_wrong_service" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      private_dns_zones = {
        existing_ids = {
          postgres = "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.blob.core.windows.net"
        }
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_a_private_api_server_outside_the_virtual_network" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = false
        private_cluster_enabled  = true
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_a_custom_private_dns_zone_for_the_api_server" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
        private_dns_zone         = "/subscriptions/test/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.westeurope.azmk8s.io"
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_no_api_server_zone_without_the_public_fqdn" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
        private_dns_zone         = "None"
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_api_server_dns_settings_on_a_public_cluster" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = true
        public_fqdn_enabled      = true
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_a_service_range_without_its_dns_address" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = true
        service_cidr             = "172.20.0.0/16"
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_a_dns_address_outside_the_service_range" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = true
        service_cidr             = "172.20.0.0/16"
        dns_service_ip           = "172.21.0.10"
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_the_reserved_first_service_address_for_dns" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network = true
        service_cidr             = "172.20.0.0/16"
        dns_service_ip           = "172.20.0.1"
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_closing_postgres_without_a_private_endpoint" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      postgres = {
        private_endpoint              = false
        public_network_access_enabled = false
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_closing_an_external_postgres" {
  command = plan

  variables {
    postgres = {
      mode = "external"
    }
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      postgres = { public_network_access_enabled = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_firewall_rules_on_a_closed_postgres" {
  command = plan

  variables {
    postgres = {
      mode                 = "managed"
      allow_azure_services = true
      firewall_rules = {
        office = {
          start_ip_address = "198.51.100.10"
          end_ip_address   = "198.51.100.10"
        }
      }
    }
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      postgres = { public_network_access_enabled = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_closing_external_object_storage" {
  command = plan

  variables {
    object_storage = {
      mode = "external"
      api  = "azure-blob"
    }
    private_networking = {
      enabled        = true
      aks            = { nodes_in_virtual_network = true }
      object_storage = { public_network_access_enabled = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_closing_key_vault_without_a_private_endpoint" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      key_vault = {
        private_endpoint              = false
        public_network_access_enabled = false
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_closing_the_registry_without_a_private_endpoint" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      registry = {
        private_endpoint              = false
        public_network_access_enabled = false
      }
    }
  }

  expect_failures = [var.private_networking]
}

# --- Closing a public endpoint needs a cluster that reaches the network ------
#
# With nodes outside the virtual network and a network the module creates,
# nothing connects the cluster to the private endpoints. Closing a public
# endpoint would then cut the cluster off the service.

run "rejects_closing_postgres_when_the_cluster_is_outside_a_created_network" {
  command = plan

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = false }
      postgres = { public_network_access_enabled = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_closing_the_registry_when_the_cluster_is_outside_a_created_network" {
  command = plan

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = false }
      registry = { public_network_access_enabled = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_closing_storage_when_the_cluster_is_outside_a_created_network" {
  command = plan

  variables {
    private_networking = {
      enabled        = true
      aks            = { nodes_in_virtual_network = false }
      object_storage = { public_network_access_enabled = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_closing_key_vault_when_the_cluster_is_outside_a_created_network" {
  command = plan

  variables {
    private_networking = {
      enabled   = true
      aks       = { nodes_in_virtual_network = false }
      key_vault = { public_network_access_enabled = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_closing_an_endpoint_on_an_existing_network_without_the_operator_statement" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = false }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      postgres = { public_network_access_enabled = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_the_operator_statement_for_a_created_network" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network         = false
        cluster_reaches_existing_network = true
      }
      postgres = { public_network_access_enabled = false }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_the_operator_statement_with_nodes_in_the_network" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network         = true
        cluster_reaches_existing_network = true
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "rejects_the_operator_statement_while_the_mode_is_off" {
  command = plan

  variables {
    private_networking = {
      aks = { cluster_reaches_existing_network = true }
    }
  }

  expect_failures = [var.private_networking]
}

run "existing_network_the_cluster_reaches_can_close_public_endpoints" {
  command = apply

  variables {
    private_networking = {
      enabled = true
      aks = {
        nodes_in_virtual_network         = false
        cluster_reaches_existing_network = true
      }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      postgres       = { public_network_access_enabled = false }
      object_storage = { public_network_access_enabled = false }
      key_vault      = { public_network_access_enabled = false }
      registry       = { public_network_access_enabled = false }
    }
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster.this.default_node_pool[0].vnet_subnet_id == null &&
      length(azurerm_virtual_network.private) == 0 &&
      length(azurerm_private_endpoint.private_link) == 4 &&
      azurerm_postgresql_flexible_server.this[0].public_network_access_enabled == false &&
      azurerm_storage_account.files[0].public_network_access_enabled == false &&
      azurerm_key_vault.this.public_network_access_enabled == false &&
      azurerm_container_registry.this.public_network_access_enabled == false &&
      length(azurerm_postgresql_flexible_server_firewall_rule.aks_egress) == 0
    )
    error_message = "With an existing network the operator states the cluster reaches, public endpoints can close while the cluster's own network stays untouched."
  }
}

run "endpoints_only_keeps_public_endpoints_open_without_the_operator_statement" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = false }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
    }
  }

  assert {
    condition = (
      length(azurerm_private_endpoint.private_link) == 4 &&
      azurerm_postgresql_flexible_server.this[0].public_network_access_enabled == null
    )
    error_message = "Adding endpoints with public endpoints still open needs no operator statement."
  }
}

# --- Closing a public endpoint needs private DNS the cluster resolves --------

run "rejects_closing_postgres_with_an_unlinked_existing_zone" {
  command = plan

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      postgres = { public_network_access_enabled = false }
      private_dns_zones = {
        existing_ids = {
          postgres = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
        }
      }
    }
  }

  expect_failures = [var.private_networking]
}

run "closing_postgres_with_an_existing_zone_the_nodes_resolve" {
  command = plan

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      postgres = { public_network_access_enabled = false }
      private_dns_zones = {
        resolution_confirmed = true
        existing_ids = {
          postgres = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
        }
      }
    }
  }

  assert {
    condition = (
      azurerm_postgresql_flexible_server.this[0].public_network_access_enabled == false &&
      !contains(keys(azurerm_private_dns_zone_virtual_network_link.private_link), "postgres")
    )
    error_message = "With the operator's statement that the nodes resolve the existing zone, PostgreSQL can close without a module-managed link."
  }
}

run "closing_postgres_with_an_existing_zone_the_module_links" {
  command = plan

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      postgres = { public_network_access_enabled = false }
      private_dns_zones = {
        link_existing_to_virtual_network = true
        existing_ids = {
          postgres = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
        }
      }
    }
  }

  assert {
    condition = (
      azurerm_postgresql_flexible_server.this[0].public_network_access_enabled == false &&
      contains(keys(azurerm_private_dns_zone_virtual_network_link.private_link), "postgres")
    )
    error_message = "A module-managed link to the existing zone lets PostgreSQL close."
  }
}

run "rejects_the_resolution_statement_while_the_mode_is_off" {
  command = plan

  variables {
    private_networking = {
      private_dns_zones = { resolution_confirmed = true }
    }
  }

  expect_failures = [var.private_networking]
}

# A zone link answers only queries that reach Azure DNS. On an existing spoke
# with custom DNS servers the nodes ask those servers, so a module-managed link
# there does not let a closed service resolve to its private address.

run "rejects_closing_postgres_with_a_module_link_on_an_existing_network_with_custom_dns" {
  command = plan

  override_data {
    target = data.azurerm_virtual_network.existing_for_private_link_dns[0]
    values = {
      dns_servers = ["10.0.0.4"]
    }
  }

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      postgres = { public_network_access_enabled = false }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test"
      }
      subnets = {
        aks_nodes         = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/aks-nodes" }
        private_endpoints = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/private-endpoints" }
      }
    }
  }

  expect_failures = [data.azurerm_virtual_network.existing_for_private_link_dns[0]]
}

run "rejects_closing_postgres_with_a_linked_existing_zone_on_an_existing_network_with_custom_dns" {
  command = plan

  override_data {
    target = data.azurerm_virtual_network.existing_for_private_link_dns[0]
    values = {
      dns_servers = ["10.0.0.4"]
    }
  }

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      postgres = { public_network_access_enabled = false }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test"
      }
      subnets = {
        aks_nodes         = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/aks-nodes" }
        private_endpoints = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/private-endpoints" }
      }
      private_dns_zones = {
        link_existing_to_virtual_network = true
        existing_ids = {
          postgres = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-dns-test/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
        }
      }
    }
  }

  expect_failures = [data.azurerm_virtual_network.existing_for_private_link_dns[0]]
}

run "closing_postgres_with_a_module_link_on_an_existing_network_with_azure_dns" {
  command = plan

  override_data {
    target = data.azurerm_virtual_network.existing_for_private_link_dns[0]
    values = {
      dns_servers = []
    }
  }

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      postgres = { public_network_access_enabled = false }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test"
      }
      subnets = {
        aks_nodes         = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/aks-nodes" }
        private_endpoints = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/private-endpoints" }
      }
    }
  }

  assert {
    condition = (
      length(data.azurerm_virtual_network.existing_for_private_link_dns) == 1 &&
      azurerm_postgresql_flexible_server.this[0].public_network_access_enabled == false &&
      contains(keys(azurerm_private_dns_zone_virtual_network_link.private_link), "postgres")
    )
    error_message = "On an existing network with Azure-provided DNS, the module's own zone link lets PostgreSQL close."
  }
}

run "closing_postgres_on_an_existing_network_with_custom_dns_the_operator_confirms" {
  command = plan

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      postgres = { public_network_access_enabled = false }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test"
      }
      subnets = {
        aks_nodes         = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/aks-nodes" }
        private_endpoints = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/private-endpoints" }
      }
      private_dns_zones = { resolution_confirmed = true }
    }
  }

  assert {
    condition = (
      length(data.azurerm_virtual_network.existing_for_private_link_dns) == 0 &&
      azurerm_postgresql_flexible_server.this[0].public_network_access_enabled == false
    )
    error_message = "With the operator's statement that the nodes resolve the zones, the module does not read the network's DNS servers and PostgreSQL can close."
  }
}

run "open_endpoints_on_an_existing_network_do_not_read_its_dns_servers" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      aks     = { nodes_in_virtual_network = true }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test"
      }
      subnets = {
        aks_nodes         = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/aks-nodes" }
        private_endpoints = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/private-endpoints" }
      }
    }
  }

  assert {
    condition     = length(data.azurerm_virtual_network.existing_for_private_link_dns) == 0
    error_message = "With every public endpoint still open, nothing depends on the zone links resolving, so the network is not read."
  }
}

run "rejects_the_module_link_check_on_a_network_in_another_subscription" {
  command = plan

  variables {
    private_networking = {
      enabled  = true
      aks      = { nodes_in_virtual_network = true }
      postgres = { public_network_access_enabled = false }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes         = { existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes" }
        private_endpoints = { existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints" }
      }
    }
  }

  expect_failures = [data.azurerm_virtual_network.existing_for_private_link_dns[0]]
}

# Running nodes keep the DNS servers they had when they started, so on an
# existing cluster the network's current setting does not show what they ask.
# Closing a service that relies on a module link then needs the operator's
# statement, and the network is not read.

run "rejects_closing_a_service_with_a_module_link_on_an_existing_cluster_without_confirmation" {
  command   = plan
  state_key = "existing_private_cluster"
  providers = {
    azurerm = azurerm.private_cluster
  }

  variables {
    aks_existing_pool = true
    postgres = {
      mode = "external"
    }
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled   = true
      key_vault = { public_network_access_enabled = false }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
      }
    }
  }

  expect_failures = [azurerm_kubernetes_cluster.this]
}

run "closing_a_service_with_a_module_link_on_an_existing_cluster_the_operator_confirms" {
  command   = plan
  state_key = "existing_private_cluster"
  providers = {
    azurerm = azurerm.private_cluster
  }

  variables {
    aks_existing_pool = true
    postgres = {
      mode = "external"
    }
    aks = {
      node_count           = 4
      vm_size              = "Standard_D4ds_v4"
      auto_scaling_enabled = true
      min_count            = 4
      max_count            = 8
      max_pods             = 30
      os_disk_size_gb      = 128
      os_disk_type         = "Managed"
    }
    aks_rollout = {
      phase = "bounds"
      expected_existing = {
        auto_scaling_enabled = true
        vm_size              = "Standard_D4ds_v4"
        max_pods             = 30
        os_disk_size_gb      = 128
        os_disk_type         = "Managed"
      }
    }
    private_networking = {
      enabled   = true
      key_vault = { public_network_access_enabled = false }
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes"
        }
        private_endpoints = {
          existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints"
        }
      }
      private_dns_zones = { resolution_confirmed = true }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
      }
    }
  }

  assert {
    condition = (
      length(data.azurerm_virtual_network.existing_for_private_link_dns) == 0 &&
      azurerm_key_vault.this.public_network_access_enabled == false
    )
    error_message = "On an existing cluster the operator's statement lets the service close, and the network's DNS servers are not read."
  }
}

# --- AKS System private DNS on an existing network ---------------------------

run "rejects_the_aks_managed_zone_on_an_existing_network_with_custom_dns" {
  command = plan

  override_data {
    target = data.azurerm_virtual_network.existing_for_aks_dns[0]
    values = {
      dns_servers = ["10.0.0.4"]
    }
  }

  variables {
    private_networking = {
      enabled = true
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test"
      }
      subnets = {
        aks_nodes         = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/aks-nodes" }
        private_endpoints = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/private-endpoints" }
      }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
      }
    }
  }

  expect_failures = [data.azurerm_virtual_network.existing_for_aks_dns[0]]
}

run "aks_managed_zone_on_an_existing_network_with_azure_dns" {
  command = plan

  override_data {
    target = data.azurerm_virtual_network.existing_for_aks_dns[0]
    values = {
      dns_servers = []
    }
  }

  variables {
    private_networking = {
      enabled = true
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test"
      }
      subnets = {
        aks_nodes         = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/aks-nodes" }
        private_endpoints = { existing_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/spoke-test/subnets/private-endpoints" }
      }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
      }
    }
  }

  assert {
    condition     = azurerm_kubernetes_cluster.this.private_dns_zone_id == "System"
    error_message = "An existing network with Azure-provided DNS can use the AKS-managed zone."
  }
}

run "rejects_the_aks_managed_zone_check_on_a_network_in_another_subscription" {
  command = plan

  variables {
    private_networking = {
      enabled = true
      virtual_network = {
        create      = false
        existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test"
      }
      subnets = {
        aks_nodes         = { existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/aks-nodes" }
        private_endpoints = { existing_id = "/subscriptions/test/resourceGroups/rg-network-test/providers/Microsoft.Network/virtualNetworks/hub-spoke-test/subnets/private-endpoints" }
      }
      aks = {
        nodes_in_virtual_network = true
        private_cluster_enabled  = true
      }
    }
  }

  expect_failures = [data.azurerm_virtual_network.existing_for_aks_dns[0]]
}
