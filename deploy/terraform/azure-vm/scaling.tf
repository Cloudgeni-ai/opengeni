variable "host_scaling" {
  description = "Optional dedicated VMSS. No fixed hosts; only compute-control owns capacity."
  type = object({
    hostMemoryMib         = number
    hostCpuMillis         = optional(number)
    hostDiskMib           = optional(number)
    enrollmentConcurrency = optional(number)
    min                   = number
    max                   = number
    workingHours          = optional(string, "")
    shrinkAfterSeconds    = optional(number, 1800)
    sparePerMille         = optional(number, 200)
    spareLargest          = optional(number, 2)
    bootWithinSeconds     = optional(number, 600)
    shrinkToTarget        = optional(bool, true)
  })
  default = null
  validation {
    condition = var.host_scaling == null ? true : alltrue([
      for budget in [var.host_scaling.hostCpuMillis, var.host_scaling.hostDiskMib] :
      budget == null ? true : (budget > 0 && floor(budget) == budget && budget <= 4294967295)
    ])
    error_message = "hostCpuMillis and hostDiskMib must be positive whole numbers if specified."
  }
  validation {
    condition     = var.host_scaling == null ? true : (var.host_scaling.enrollmentConcurrency == null ? true : can(regex("^[1-9][0-9]*$", tostring(var.host_scaling.enrollmentConcurrency))) && var.host_scaling.enrollmentConcurrency <= 4294967295)
    error_message = "enrollmentConcurrency must be a positive 32-bit unsigned integer."
  }
  validation {
    condition     = var.host_scaling == null ? true : (var.existing_control == null && !var.opengeni_vm_runs_sandboxes && var.host_count == 0 && var.host_scaling.hostMemoryMib > 0 && var.host_scaling.min >= 0 && var.host_scaling.max >= max(1, var.host_scaling.min))
    error_message = "host_scaling needs the stack, host_count=0, no shared host, positive hostMemoryMib and a valid min/max."
  }
}
locals {
  scaling_env = var.host_scaling == null ? "" : "export HOST_SCALING='${base64encode(jsonencode({ azureGroup = module.elastic[0].group, scaling = var.host_scaling }))}'\n"
}
module "elastic" {
  count                = var.host_scaling == null ? 0 : 1
  source               = "../azure-compute"
  name                 = "${var.name_prefix}-hosts"
  resource_group       = local.rg.name
  location             = var.region
  subnet_id            = azurerm_subnet.elastic[0].id
  host_security_groups = [azurerm_application_security_group.host.id]
  sku                  = var.host_vm_size
  state_disk_gb        = var.host_state_disk_gb
  ssh_public_key       = var.ssh_public_key
  control_url          = local.control_url
  control_principal_id = azurerm_user_assigned_identity.stack[0].principal_id
  storage_account      = azurerm_storage_account.main.name
  storage_account_id   = azurerm_storage_account.main.id
  bundle_key           = local.bundle_key
  bundle_sha256        = var.host_bundle.sha256
  base_image           = var.images.host_base
  tags                 = local.tags
  stack_ip             = local.stack_ip
  app_host             = "opengeni.${local.domain}"
  host_args            = var.host_args
  depends_on           = [azurerm_storage_blob.bundle, azurerm_storage_container.archive, azurerm_subnet_network_security_group_association.elastic, azurerm_subnet_nat_gateway_association.elastic, azurerm_nat_gateway_public_ip_association.elastic]
}

# Keep the stack's own public IP unchanged and give guests one address
# that both its NSG and its HTTPS proxy can admit for files and relay.
# host_scaling needs the stack and host_subnet_id needs existing_control,
# so this module's network always exists here.
resource "azurerm_subnet" "elastic" {
  count                = var.host_scaling == null ? 0 : 1
  name                 = "elastic"
  virtual_network_name = azurerm_virtual_network.main[0].name
  resource_group_name  = local.rg.name
  address_prefixes     = [cidrsubnet(var.vnet_cidr, 8, 1)]
}
resource "azurerm_subnet_network_security_group_association" "elastic" {
  count                     = var.host_scaling == null ? 0 : 1
  subnet_id                 = azurerm_subnet.elastic[0].id
  network_security_group_id = azurerm_network_security_group.main.id
}
resource "azurerm_public_ip" "elastic" {
  count               = var.host_scaling == null ? 0 : 1
  name                = "${var.name_prefix}-elastic"
  resource_group_name = local.rg.name
  location            = var.region
  allocation_method   = "Static"
  sku                 = "Standard"
  tags                = local.tags
}
resource "azurerm_nat_gateway" "elastic" {
  count               = var.host_scaling == null ? 0 : 1
  name                = "${var.name_prefix}-elastic"
  resource_group_name = local.rg.name
  location            = var.region
  sku_name            = "Standard"
  tags                = local.tags
}
resource "azurerm_nat_gateway_public_ip_association" "elastic" {
  count                = var.host_scaling == null ? 0 : 1
  nat_gateway_id       = azurerm_nat_gateway.elastic[0].id
  public_ip_address_id = azurerm_public_ip.elastic[0].id
}
resource "azurerm_subnet_nat_gateway_association" "elastic" {
  count          = var.host_scaling == null ? 0 : 1
  nat_gateway_id = azurerm_nat_gateway.elastic[0].id
  subnet_id      = azurerm_subnet.elastic[0].id
}
