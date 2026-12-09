# Opt-in private networking. Every resource in this file has a count or
# for_each that is empty while private_networking.enabled is false, and the
# locals below then resolve to the values the module used before the mode
# existed (no node subnet, public endpoints on, Standard registry).

locals {
  private_networking_enabled = var.private_networking.enabled
  private_network_created    = local.private_networking_enabled && var.private_networking.virtual_network.create

  postgres_managed       = var.postgres.mode == "managed"
  object_storage_managed = var.object_storage.mode == "managed" && var.object_storage.api == "azure-blob"

  aks_nodes_in_virtual_network = local.private_networking_enabled && coalesce(var.private_networking.aks.nodes_in_virtual_network, false)
  aks_private_cluster_enabled  = local.aks_nodes_in_virtual_network && var.private_networking.aks.private_cluster_enabled

  private_endpoint_enabled = {
    postgres  = local.private_networking_enabled && local.postgres_managed && var.private_networking.postgres.private_endpoint
    blob      = local.private_networking_enabled && local.object_storage_managed && var.private_networking.object_storage.private_endpoint
    key_vault = local.private_networking_enabled && var.private_networking.key_vault.private_endpoint
    registry  = local.private_networking_enabled && var.private_networking.registry.private_endpoint
  }
  private_endpoints_any = anytrue(values(local.private_endpoint_enabled))

  # Public endpoints stay on unless the mode is on and the service opts out.
  postgres_public_network_access_enabled       = !local.private_networking_enabled || var.private_networking.postgres.public_network_access_enabled
  object_storage_public_network_access_enabled = !local.private_networking_enabled || var.private_networking.object_storage.public_network_access_enabled
  key_vault_public_network_access_enabled      = !local.private_networking_enabled || var.private_networking.key_vault.public_network_access_enabled
  registry_public_network_access_enabled       = !local.private_networking_enabled || var.private_networking.registry.public_network_access_enabled

  # Azure Container Registry supports private endpoints and a disabled public
  # endpoint only on Premium. Standard to Premium is an in-place SKU change.
  registry_sku = local.private_endpoint_enabled.registry ? "Premium" : "Standard"

  private_network_name          = coalesce(var.private_networking.virtual_network.name, "${var.name_prefix}-vnet")
  aks_nodes_subnet_name         = coalesce(var.private_networking.subnets.aks_nodes.name, "${var.name_prefix}-aks-nodes")
  private_endpoints_subnet_name = coalesce(var.private_networking.subnets.private_endpoints.name, "${var.name_prefix}-private-endpoints")

  private_network_id = (
    !local.private_networking_enabled ? null :
    local.private_network_created ? azurerm_virtual_network.private[0].id :
    var.private_networking.virtual_network.existing_id
  )
  aks_nodes_subnet_id = (
    !local.aks_nodes_in_virtual_network ? null :
    local.private_network_created ? azurerm_subnet.aks_nodes[0].id :
    var.private_networking.subnets.aks_nodes.existing_id
  )
  private_endpoints_subnet_id = (
    !local.private_endpoints_any ? null :
    local.private_network_created ? azurerm_subnet.private_endpoints[0].id :
    var.private_networking.subnets.private_endpoints.existing_id
  )

  # Zone names are the Azure public cloud names. Sovereign clouds use other
  # suffixes; pass those zones through private_dns_zones.existing_ids.
  private_link_services = {
    postgres = {
      slug          = "postgres"
      zone_name     = "privatelink.postgres.database.azure.com"
      subresource   = "postgresqlServer"
      existing_zone = var.private_networking.private_dns_zones.existing_ids.postgres
    }
    blob = {
      slug          = "blob"
      zone_name     = "privatelink.blob.core.windows.net"
      subresource   = "blob"
      existing_zone = var.private_networking.private_dns_zones.existing_ids.blob
    }
    key_vault = {
      slug          = "key-vault"
      zone_name     = "privatelink.vaultcore.azure.net"
      subresource   = "vault"
      existing_zone = var.private_networking.private_dns_zones.existing_ids.key_vault
    }
    registry = {
      slug          = "registry"
      zone_name     = "privatelink.azurecr.io"
      subresource   = "registry"
      existing_zone = var.private_networking.private_dns_zones.existing_ids.registry
    }
  }

  private_link_targets = {
    postgres  = try(azurerm_postgresql_flexible_server.this[0].id, null)
    blob      = try(azurerm_storage_account.files[0].id, null)
    key_vault = azurerm_key_vault.this.id
    registry  = azurerm_container_registry.this.id
  }

  private_endpoint_services = {
    for key, service in local.private_link_services : key => service
    if local.private_endpoint_enabled[key]
  }
  private_dns_zones_created = {
    for key, service in local.private_endpoint_services : key => service
    if service.existing_zone == null
  }
  private_dns_zone_ids = {
    for key, service in local.private_endpoint_services : key => (
      service.existing_zone == null ? azurerm_private_dns_zone.private_link[key].id : service.existing_zone
    )
  }
  # A zone the module creates is always linked, otherwise nothing could
  # resolve it. An existing zone is linked only on request: in a hub-and-spoke
  # layout the hub usually owns the links and the DNS resolver.
  private_dns_zone_links = {
    for key, service in local.private_endpoint_services : key => service
    if service.existing_zone == null || var.private_networking.private_dns_zones.link_existing_to_virtual_network
  }

  public_network_access_enabled = {
    postgres  = local.postgres_public_network_access_enabled
    blob      = local.object_storage_public_network_access_enabled
    key_vault = local.key_vault_public_network_access_enabled
    registry  = local.registry_public_network_access_enabled
  }

  # A zone link answers only queries that reach Azure DNS (168.63.129.16). On
  # an existing network with custom DNS servers the nodes ask those servers,
  # so a link the module makes there does not make the nodes resolve the zone.
  # When a closed service relies on such a link and the operator has not
  # confirmed resolution, the module reads the network and requires Azure DNS.
  # A network the module creates always uses Azure DNS.
  private_link_dns_relies_on_existing_network_link = (
    local.aks_nodes_in_virtual_network &&
    !var.private_networking.virtual_network.create &&
    !var.private_networking.private_dns_zones.resolution_confirmed &&
    anytrue([for key, service in local.private_dns_zone_links : !local.public_network_access_enabled[key]])
  )

  # Running VMs keep the DNS servers they had when they started until they
  # restart, so on an existing cluster the network's current setting does not
  # show what its nodes ask. The module refuses that case (a precondition on
  # the cluster in main.tf) and reads the network only for a new cluster, whose
  # nodes start with the network's current setting.
  private_link_dns_existing_cluster_unconfirmed = local.private_link_dns_relies_on_existing_network_link && var.aks_existing_pool
}

data "azurerm_virtual_network" "existing_for_private_link_dns" {
  count = local.private_link_dns_relies_on_existing_network_link && !var.aks_existing_pool ? 1 : 0

  name                = split("/", var.private_networking.virtual_network.existing_id)[8]
  resource_group_name = split("/", var.private_networking.virtual_network.existing_id)[4]

  lifecycle {
    precondition {
      condition     = lower(split("/", var.private_networking.virtual_network.existing_id)[2]) == lower(data.azurerm_client_config.current.subscription_id)
      error_message = "Closing a public endpoint whose private DNS zone the module links to an existing network: the module reads the network's DNS servers to check that the nodes resolve the zone through that link, and can only read a network in the subscription Terraform runs in. Check from a pod that each closed service resolves to a private address, then set private_dns_zones.resolution_confirmed = true."
    }

    postcondition {
      condition     = length(self.dns_servers) == 0
      error_message = "Closing a public endpoint whose private DNS zone the module links to an existing network with custom DNS servers: the nodes ask those servers, not Azure DNS, so the link alone does not make them resolve the zone and the service would resolve to its closed public address. Make the custom DNS servers forward each closed service's public DNS zone (postgres.database.azure.com, blob.core.windows.net, vault.azure.net, azurecr.io) to an Azure resolver that can see the linked privatelink zones (168.63.129.16 or a DNS private resolver in a network linked to the zones), check from a pod that each closed service resolves to a private address, then set private_dns_zones.resolution_confirmed = true."
    }
  }
}

# Read whenever the cluster already exists, not only while the mode is on:
# turning the mode off again sets the network arguments back to null, which
# replaces a cluster that was built in a virtual network.
data "azurerm_kubernetes_cluster" "existing" {
  count = var.aks_existing_pool ? 1 : 0

  name                = local.aks_name
  resource_group_name = local.resource_group_name
}

locals {
  # Changing the node subnet, the API server between public and private, the
  # service range, or the cluster DNS address on an existing cluster replaces
  # it. With aks_existing_pool = true the module compares the request with the
  # refreshed live cluster and refuses a mismatch instead of planning that
  # replacement. A service address the lookup does not report counts as a
  # mismatch. The AKS private DNS zone mode is not in the lookup at all, so the
  # module never sends it for an existing cluster (see private_dns_zone_id in
  # main.tf).
  aks_existing_cluster         = try(data.azurerm_kubernetes_cluster.existing[0], null)
  aks_existing_network_profile = try(local.aks_existing_cluster.network_profile[0], null)
  aks_existing_nodes_subnet_id = try(local.aks_existing_node_pool.vnet_subnet_id, null)
  aks_existing_nodes_in_subnet = try(length(local.aks_existing_nodes_subnet_id) > 0, false)

  # The module sends a service range only with the nodes in the virtual
  # network; null keeps the live value.
  aks_requested_service_cidr   = local.aks_nodes_in_virtual_network ? var.private_networking.aks.service_cidr : null
  aks_requested_dns_service_ip = local.aks_nodes_in_virtual_network ? var.private_networking.aks.dns_service_ip : null

  aks_existing_network_matches = (
    local.aks_existing_nodes_in_subnet == local.aks_nodes_in_virtual_network &&
    (
      !local.aks_nodes_in_virtual_network ||
      try(lower(local.aks_existing_nodes_subnet_id) == lower(local.aks_nodes_subnet_id), false)
    ) &&
    try(local.aks_existing_cluster.private_cluster_enabled, false) == local.aks_private_cluster_enabled &&
    (
      local.aks_requested_service_cidr == null ||
      try(lower(local.aks_existing_network_profile.service_cidr) == lower(local.aks_requested_service_cidr), false)
    ) &&
    (
      local.aks_requested_dns_service_ip == null ||
      try(local.aks_existing_network_profile.dns_service_ip == local.aks_requested_dns_service_ip, false)
    )
  )

  # AKS links its System private DNS zone to the node network itself. With
  # custom DNS servers on an existing network that link needs Network
  # Contributor on the whole network before the cluster is created, and this
  # module only grants the cluster identity its node subnet, after creation.
  aks_system_zone_on_existing_network = (
    local.aks_private_cluster_enabled &&
    var.private_networking.aks.private_dns_zone == "System" &&
    !var.private_networking.virtual_network.create &&
    !var.aks_existing_pool
  )
}

data "azurerm_virtual_network" "existing_for_aks_dns" {
  count = local.aks_system_zone_on_existing_network ? 1 : 0

  name                = split("/", var.private_networking.virtual_network.existing_id)[8]
  resource_group_name = split("/", var.private_networking.virtual_network.existing_id)[4]

  lifecycle {
    precondition {
      condition     = lower(split("/", var.private_networking.virtual_network.existing_id)[2]) == lower(data.azurerm_client_config.current.subscription_id)
      error_message = "private_networking.aks.private_dns_zone = \"System\" on an existing network: the module reads the network's DNS servers to check this mode and can only read a network in the subscription Terraform runs in. Use aks.private_dns_zone = \"None\" with aks.public_fqdn_enabled = true."
    }

    postcondition {
      condition     = length(self.dns_servers) == 0
      error_message = "private_networking.aks.private_dns_zone = \"System\" is not supported on an existing network with custom DNS servers. AKS would have to link its private zone to that network, which needs Network Contributor on the whole network before the cluster exists, and this module grants the cluster identity only its node subnet after creation. Use aks.private_dns_zone = \"None\" with aks.public_fqdn_enabled = true, or create the cluster outside this module."
    }
  }
}

resource "azurerm_virtual_network" "private" {
  count = local.private_network_created ? 1 : 0

  name                = local.private_network_name
  resource_group_name = local.resource_group_name
  location            = var.location
  address_space       = var.private_networking.virtual_network.address_space
  tags                = local.tags
}

# Outbound traffic from the nodes leaves through the cluster load balancer and
# its static egress IP, so the subnet does not need Azure's implicit default
# outbound access.
resource "azurerm_subnet" "aks_nodes" {
  count = local.private_network_created && local.aks_nodes_in_virtual_network ? 1 : 0

  name                            = local.aks_nodes_subnet_name
  resource_group_name             = local.resource_group_name
  virtual_network_name            = azurerm_virtual_network.private[0].name
  address_prefixes                = [var.private_networking.subnets.aks_nodes.address_prefix]
  default_outbound_access_enabled = false
}

resource "azurerm_subnet" "private_endpoints" {
  count = local.private_network_created && local.private_endpoints_any ? 1 : 0

  name                            = local.private_endpoints_subnet_name
  resource_group_name             = local.resource_group_name
  virtual_network_name            = azurerm_virtual_network.private[0].name
  address_prefixes                = [var.private_networking.subnets.private_endpoints.address_prefix]
  default_outbound_access_enabled = false
}

# With a system-assigned identity the principal exists only after the cluster
# does, so this grant follows the cluster. AKS needs it to manage load
# balancers and node network interfaces in a subnet it does not own.
resource "azurerm_role_assignment" "aks_network_nodes_subnet" {
  count = local.aks_nodes_in_virtual_network && var.create_aks_network_role_assignment ? 1 : 0

  principal_id         = azurerm_kubernetes_cluster.this.identity[0].principal_id
  role_definition_name = "Network Contributor"
  scope                = local.aks_nodes_subnet_id
}

resource "azurerm_private_dns_zone" "private_link" {
  for_each = local.private_dns_zones_created

  name                = each.value.zone_name
  resource_group_name = local.resource_group_name
  tags                = local.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "private_link" {
  for_each = local.private_dns_zone_links

  name = "${var.name_prefix}-${each.value.slug}-link"
  # A link is a child of its zone, so it lives in the zone's resource group,
  # which for an existing zone is usually not this deployment's.
  resource_group_name   = each.value.existing_zone == null ? local.resource_group_name : split("/", each.value.existing_zone)[4]
  private_dns_zone_name = each.value.existing_zone == null ? azurerm_private_dns_zone.private_link[each.key].name : split("/", each.value.existing_zone)[8]
  virtual_network_id    = local.private_network_id
  registration_enabled  = false
  tags                  = local.tags

  lifecycle {
    # The provider writes to one subscription. A private endpoint can register
    # in a zone of another subscription, but this link cannot be created there.
    precondition {
      condition     = each.value.existing_zone == null || lower(split("/", coalesce(each.value.existing_zone, "/"))[2]) == lower(data.azurerm_client_config.current.subscription_id)
      error_message = "private_networking.private_dns_zones.link_existing_to_virtual_network can only link zones in the subscription Terraform runs in. Link zones of another subscription from that subscription, or set link_existing_to_virtual_network = false."
    }
  }
}

resource "azurerm_private_endpoint" "private_link" {
  for_each = local.private_endpoint_services

  name                = "${var.name_prefix}-${each.value.slug}-pe"
  resource_group_name = local.resource_group_name
  location            = var.location
  subnet_id           = local.private_endpoints_subnet_id
  tags                = local.tags

  private_service_connection {
    name                           = "${var.name_prefix}-${each.value.slug}"
    private_connection_resource_id = local.private_link_targets[each.key]
    subresource_names              = [each.value.subresource]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "default"
    private_dns_zone_ids = [local.private_dns_zone_ids[each.key]]
  }
}
