# Opengeni on Azure virtual machines (platform = "vm"):
# - the Opengeni VM (stack.tf): k3s with the chart's single-node profile
#   and compute-control, behind Caddy with Let's Encrypt certificates;
# - sandbox hosts (this file): VMs with nested virtualization running the
#   compute host agent (Firecracker microVMs), archiving to Blob Storage.
# With opengeni_vm_runs_sandboxes the Opengeni VM is a sandbox host too
# (one machine for everything). With existing_control there is no Opengeni
# VM: the hosts join a compute-control that runs elsewhere (for example in
# AKS through the Helm chart). With host_subnet_id as well, those hosts are
# private: in an existing subnet, with no public address and no network of
# this module's.
# Every machine runs the cloud-neutral scripts in deploy/bootstrap with the
# Azure adapter (bootstrap/cloud/azure.sh) and its own user-assigned
# managed identity. Each host's first certificate reaches it through a Key
# Vault secret only that host can read, filled by the Opengeni VM (or by the
# operator with existing_control); no private key passes through Terraform
# state.

data "azurerm_client_config" "current" {}

locals {
  # stack: this module runs Opengeni itself. private: the hosts sit in the
  # operator's subnet, with no public address.
  stack     = var.existing_control == null
  private   = var.host_subnet_id != ""
  bootstrap = "${path.module}/../../bootstrap"
  tags      = merge({ "opengeni-deployment" = var.name_prefix }, var.tags)
  rg        = var.resource_group_name != "" ? data.azurerm_resource_group.existing[0] : azurerm_resource_group.main[0]
  # The private hosts' subnet id with its fixed path segments spelled the
  # way AzureRM insists on. Azure itself answers /resourcegroups/ in
  # places, which the provider refuses; the names in the id stay as given.
  host_subnet_id = !local.private ? "" : try(format(
    "/subscriptions/%s/resourceGroups/%s/providers/Microsoft.Network/virtualNetworks/%s/subnets/%s",
    regex("(?i)^/subscriptions/([^/]+)/resourceGroups/([^/]+)/providers/Microsoft\\.Network/virtualNetworks/([^/]+)/subnets/([^/]+)$", var.host_subnet_id)...
  ), var.host_subnet_id)
  # host_subnet_id is added only when set, so deployments made before it
  # existed keep the settings they recorded. It is compared in lower case:
  # Azure treats resource names as the same in any casing and may answer
  # them in another one.
  fixed = merge({
    region     = var.region, zone = var.zone, vnet_cidr = var.vnet_cidr, name_prefix = var.name_prefix, resource_group_name = var.resource_group_name,
    hosts_only = !local.stack, host_state_disk_gb = var.host_state_disk_gb, opengeni_vm_runs_sandboxes = var.opengeni_vm_runs_sandboxes
  }, local.private ? { host_subnet_id = lower(local.host_subnet_id) } : {})
  subnet     = cidrsubnet(var.vnet_cidr, 8, 0)
  stack_ip   = cidrhost(local.subnet, 10)
  hosts_port = 30843
  zones      = var.zone == "" ? null : [var.zone]
  host_names = [for i in range(var.host_count) : "${var.name_prefix}-host-${i + 1}"]
  # The Opengeni VM's own sandbox host, when it runs sandboxes.
  vm_host   = local.stack && var.opengeni_vm_runs_sandboxes ? "${var.name_prefix}-vm" : null
  all_hosts = concat(local.host_names, compact([local.vm_host]))
  # Globally unique names for the storage account (3-24 lowercase letters
  # and digits) and the Key Vault (3-24 letters, digits and dashes).
  unique     = "${substr(replace(var.name_prefix, "-", ""), 0, 16)}${random_string.suffix.result}"
  bundle_key = "bundles/${basename(var.host_bundle.path)}"
  archive    = "az://${azurerm_storage_container.archive.name}/fleet"
  # Azure requires an SSH key on a Linux VM. Without ssh_public_key the
  # machines are created with this placeholder and remove it at first boot
  # (no_ssh below), so no key works: SSH stays closed and shells go
  # through Run Command (output shell_commands).
  ssh_key = var.ssh_public_key != "" ? var.ssh_public_key : "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBZcE5SyfHaNwupw4hHKj6KXoF5JUXkQvXccwITd4dnz opengeni-no-ssh"
  no_ssh  = var.ssh_public_key == "" ? "#!/bin/bash\n# No ssh_public_key: drop the placeholder key Azure required.\nrm -f ~azureuser/.ssh/authorized_keys\n" : ""
  # Azure's WireServer (168.63.129.16) is public, so the host's built-in
  # private and link-local blocks miss it; sandbox-host.sh passes BLOCK to
  # the host as --block. Guests' DNS goes to the host's own name server
  # (public upstreams), not to it.
  host_block = "export BLOCK='168.63.129.16/32'\n"
  # Further host agent flags (sandbox-host.sh appends HOST_ARGS after the
  # BLOCK ranges).
  host_extra  = var.host_args == "" ? "" : "export HOST_ARGS='${var.host_args}'\n"
  control_url = local.stack ? "https://${local.stack_ip}:${local.hosts_port}" : var.existing_control.url
  # Each machine's identity, by host name (the Opengeni VM's for its own).
  host_identity = merge(
    { for i, name in local.host_names : name => azurerm_user_assigned_identity.host[i] },
    local.vm_host == null ? {} : { (local.vm_host) = azurerm_user_assigned_identity.stack[0] },
  )
  # Each machine's cloud-init: its settings, the adapter and sync.sh, which
  # applies the machine's roles (keys of their settings and script) on a
  # timer and keeps itself and the adapter current from the container.
  user_data = { for name, config in merge(
    { for name in local.host_names : name => "hosts/${name}.env bootstrap/sandbox-host.sh" },
    local.stack ? { stack = join(",", compact(["stack/opengeni-vm.env bootstrap/opengeni-vm.sh", local.vm_host == null ? "" : "hosts/${local.vm_host}.env bootstrap/sandbox-host.sh"])) } : {},
    ) : name => base64gzip("${local.no_ssh}${templatefile("${local.bootstrap}/templates/user-data.tftpl", {
      settings = {
        CLOUD     = "azure"
        REGION    = var.region
        BUCKET    = azurerm_storage_container.config.name
        BLOB_URL  = azurerm_storage_account.main.primary_blob_endpoint
        VAULT_URL = azurerm_key_vault.main.vault_uri
        CLIENT_ID = name == "stack" ? azurerm_user_assigned_identity.stack[0].client_id : local.host_identity[name].client_id
      }
      config = config
      cloud  = file("${local.bootstrap}/cloud/azure.sh")
      sync   = file("${local.bootstrap}/sync.sh")
  })}") }
  # A host's settings (templates/sandbox-host.env.tftpl). Behind the
  # Opengeni VM, the agent link is reached at its private address and
  # compute-control dials the host's private one. A private host
  # (host_subnet_id) has only a private address, which it registers too.
  host_env = { for name in local.all_hosts : name => {
    archive       = local.archive
    bundle_key    = local.bundle_key
    bundle_sha256 = var.host_bundle.sha256
    name          = name
    secret        = azurerm_key_vault_secret.host[name].name
    control_url   = local.control_url
    # Guests may not reach their own host's public address; on the
    # Opengeni VM that is Opengeni's, which they need.
    public_ip  = local.private ? "" : lookup(zipmap(local.host_names, azurerm_public_ip.host[*].ip_address), name, "")
    advertise  = (local.stack || local.private) ? "private" : "public"
    stack_ip   = local.stack ? local.stack_ip : ""
    app_host   = local.stack ? "opengeni.${local.domain}" : ""
    base_image = var.images.host_base
    huge_pct   = name == local.vm_host ? var.opengeni_vm_huge_pages_percent : var.huge_pages_percent
    # On the Opengeni VM the host shares the machine (compute ADR 26).
    shared = name == local.vm_host ? "1" : ""
  } }
}

# Settings fixed at the first apply: a new region, zone, network range or
# name prefix would replace the network, the storage or the Opengeni VM and
# its data; setting existing_control would delete the Opengeni VM; a new
# host disk size would not reach existing hosts; setting, clearing or
# changing host_subnet_id would move running hosts to another network.
resource "terraform_data" "fixed" {
  input = local.fixed

  lifecycle {
    ignore_changes = [input]
    postcondition {
      condition     = jsonencode(self.output) == jsonencode(local.fixed)
      error_message = "These settings are fixed after the first apply: ${jsonencode(self.output)}. Changing one would replace the Opengeni VM and lose its data, or would not reach existing hosts. To change one, set the old values back, terraform destroy, then apply with the new ones."
    }
  }
}

resource "random_string" "suffix" {
  length  = 6
  upper   = false
  special = false
}

resource "azurerm_resource_group" "main" {
  count    = var.resource_group_name == "" ? 1 : 0
  name     = "${var.name_prefix}-rg"
  location = var.region
  tags     = local.tags
}

data "azurerm_resource_group" "existing" {
  count = var.resource_group_name == "" ? 0 : 1
  name  = var.resource_group_name
}

# Network: one subnet; every machine has its own static public address.
# None with host_subnet_id: private hosts join the operator's subnet.
resource "azurerm_virtual_network" "main" {
  count               = local.private ? 0 : 1
  name                = var.name_prefix
  location            = var.region
  resource_group_name = local.rg.name
  address_space       = [var.vnet_cidr]
  tags                = local.tags
}

resource "azurerm_subnet" "main" {
  count                = local.private ? 0 : 1
  name                 = "machines"
  resource_group_name  = local.rg.name
  virtual_network_name = azurerm_virtual_network.main[0].name
  address_prefixes     = [local.subnet]
}

# The network, its subnet and the subnet's rules became optional with
# host_subnet_id: deployments made before that keep theirs, at these
# addresses.
moved {
  from = azurerm_virtual_network.main
  to   = azurerm_virtual_network.main[0]
}

moved {
  from = azurerm_subnet.main
  to   = azurerm_subnet.main[0]
}

moved {
  from = azurerm_subnet_network_security_group_association.main
  to   = azurerm_subnet_network_security_group_association.main[0]
}

# The machines' roles in the network rules, like security groups.
resource "azurerm_application_security_group" "host" {
  name                = "${var.name_prefix}-host"
  location            = var.region
  resource_group_name = local.rg.name
  tags                = local.tags
}

# Inbound: only what each role serves (the Opengeni VM's rules are in
# stack.tf); everything else, inside the network too, is denied. The rules
# sit on this module's subnet, or with host_subnet_id on each private
# host's network interface (the subnet is the operator's, and any rules of
# its own apply as well).
resource "azurerm_network_security_group" "main" {
  name                = var.name_prefix
  location            = var.region
  resource_group_name = local.rg.name
  tags                = local.tags
}

# compute-control dials the host agent.
resource "azurerm_network_security_rule" "host_from_control" {
  name                                       = "host-agent-from-control"
  priority                                   = 200
  direction                                  = "Inbound"
  access                                     = "Allow"
  protocol                                   = "Tcp"
  source_port_range                          = "*"
  destination_port_range                     = "7443"
  source_application_security_group_ids      = local.stack ? [azurerm_application_security_group.stack[0].id] : null
  source_address_prefixes                    = local.stack ? null : var.existing_control.dial_cidrs
  destination_application_security_group_ids = [azurerm_application_security_group.host.id]
  resource_group_name                        = local.rg.name
  network_security_group_name                = azurerm_network_security_group.main.name
}

resource "azurerm_network_security_rule" "ssh" {
  count                                      = var.ssh_public_key == "" ? 0 : 1
  name                                       = "ssh"
  priority                                   = 300
  direction                                  = "Inbound"
  access                                     = "Allow"
  protocol                                   = "Tcp"
  source_port_range                          = "*"
  destination_port_range                     = "22"
  source_address_prefixes                    = var.allowed_cidrs
  destination_application_security_group_ids = concat([azurerm_application_security_group.host.id], azurerm_application_security_group.stack[*].id)
  resource_group_name                        = local.rg.name
  network_security_group_name                = azurerm_network_security_group.main.name
}

# Azure's default rules allow anything inside the virtual network.
resource "azurerm_network_security_rule" "deny_vnet" {
  name                        = "deny-other-vnet-inbound"
  priority                    = 4000
  direction                   = "Inbound"
  access                      = "Deny"
  protocol                    = "*"
  source_port_range           = "*"
  destination_port_range      = "*"
  source_address_prefix       = "VirtualNetwork"
  destination_address_prefix  = "*"
  resource_group_name         = local.rg.name
  network_security_group_name = azurerm_network_security_group.main.name
}

resource "azurerm_subnet_network_security_group_association" "main" {
  count                     = local.private ? 0 : 1
  subnet_id                 = azurerm_subnet.main[0].id
  network_security_group_id = azurerm_network_security_group.main.id
}

resource "azurerm_network_interface_security_group_association" "host" {
  count                     = local.private ? var.host_count : 0
  network_interface_id      = azurerm_network_interface.host[count.index].id
  network_security_group_id = azurerm_network_security_group.main.id
}

# Storage: the deployment container (each machine's settings, the scripts
# and the host bundle) and the archive (sandbox checkpoints). No shared
# keys: everything goes through Entra ID and managed identities.
resource "azurerm_storage_account" "main" {
  name                            = local.unique
  location                        = var.region
  resource_group_name             = local.rg.name
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  account_kind                    = "StorageV2"
  min_tls_version                 = "TLS1_2"
  shared_access_key_enabled       = false
  allow_nested_items_to_be_public = false
  default_to_oauth_authentication = true
  tags                            = local.tags
}

# Hand-off secrets: each host's first certificate, the setup code, the model
# key and the Microsoft client secret, with access granted per secret.
resource "azurerm_key_vault" "main" {
  name                       = local.unique
  location                   = var.region
  resource_group_name        = local.rg.name
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  soft_delete_retention_days = 7
  purge_protection_enabled   = false
  tags                       = local.tags
}

# Whoever applies writes the deployment container and the secrets: the
# operators listed, or the principal applying.
resource "azurerm_role_assignment" "deployer" {
  for_each = { for p in setproduct(
    ["Storage Blob Data Contributor", "Key Vault Secrets Officer"],
    coalescelist(distinct(var.operator_principal_ids), [data.azurerm_client_config.current.object_id]),
  ) : "${p[0]}/${p[1]}" => { role = p[0], principal = p[1] } }
  scope                = each.value.role == "Key Vault Secrets Officer" ? azurerm_key_vault.main.id : azurerm_storage_account.main.id
  role_definition_name = each.value.role
  principal_id         = each.value.principal
}

# New role assignments take a while to reach the data planes.
resource "time_sleep" "deployer_roles" {
  create_duration = "60s"
  depends_on      = [azurerm_role_assignment.deployer]
}

resource "azurerm_storage_container" "config" {
  name               = "config"
  storage_account_id = azurerm_storage_account.main.id
  depends_on         = [time_sleep.deployer_roles]
}

resource "azurerm_storage_container" "archive" {
  name               = "archive"
  storage_account_id = azurerm_storage_account.main.id
  depends_on         = [time_sleep.deployer_roles]
}

resource "azurerm_storage_blob" "bundle" {
  name                 = local.bundle_key
  storage_container_id = azurerm_storage_container.config.id
  type                 = "Block"
  source               = var.host_bundle.path
  content_md5          = filemd5(var.host_bundle.path)
}

resource "azurerm_storage_blob" "sandbox_host_script" {
  name                 = "bootstrap/sandbox-host.sh"
  storage_container_id = azurerm_storage_container.config.id
  type                 = "Block"
  source               = "${local.bootstrap}/sandbox-host.sh"
  content_md5          = filemd5("${local.bootstrap}/sandbox-host.sh")
}

# Every machine's runner and adapter; sync.sh replaces its own copies with
# these.
resource "azurerm_storage_blob" "runner" {
  for_each             = toset(["sync.sh", "cloud/azure.sh"])
  name                 = "bootstrap/${each.value}"
  storage_container_id = azurerm_storage_container.config.id
  type                 = "Block"
  source               = "${local.bootstrap}/${each.value}"
  content_md5          = filemd5("${local.bootstrap}/${each.value}")
}

# Each host's settings, fetched by its sync timer: a new bundle or setting
# is installed in place (sandboxes keep running), never by replacing the
# host.
resource "azurerm_storage_blob" "host_env" {
  for_each             = local.host_env
  name                 = "hosts/${each.key}.env"
  storage_container_id = azurerm_storage_container.config.id
  type                 = "Block"
  source_content       = "${templatefile("${local.bootstrap}/templates/sandbox-host.env.tftpl", each.value)}${local.host_block}${local.host_extra}"
}

# Each host's first certificate: an empty placeholder the Opengeni VM (or
# the operator) replaces. Write-only, so the hand-off (a private key) never
# lands in Terraform state and Terraform never resets it.
resource "azurerm_key_vault_secret" "host" {
  for_each         = toset(local.all_hosts)
  name             = "${each.key}-certificate"
  key_vault_id     = azurerm_key_vault.main.id
  value_wo         = ""
  value_wo_version = 1
  depends_on       = [time_sleep.deployer_roles]
}

# One identity per host VM, so a host reads only its own certificate.
resource "azurerm_user_assigned_identity" "host" {
  count               = var.host_count
  name                = local.host_names[count.index]
  location            = var.region
  resource_group_name = local.rg.name
  tags                = local.tags
}

resource "azurerm_role_assignment" "host" {
  for_each = merge([for i, name in local.host_names : {
    "${name}/config"      = { scope = azurerm_storage_container.config.id, role = "Storage Blob Data Reader", principal = azurerm_user_assigned_identity.host[i].principal_id }
    "${name}/archive"     = { scope = azurerm_storage_container.archive.id, role = "Storage Blob Data Contributor", principal = azurerm_user_assigned_identity.host[i].principal_id }
    "${name}/certificate" = { scope = azurerm_key_vault_secret.host[name].resource_versionless_id, role = "Key Vault Secrets User", principal = azurerm_user_assigned_identity.host[i].principal_id }
  }]...)
  scope                = each.value.scope
  role_definition_name = each.value.role
  principal_id         = each.value.principal
  principal_type       = "ServicePrincipal"
}

# Hosts get static addresses: sandboxes reach Opengeni's public names
# (files, relay) from them, and Opengeni admits exactly these. Private
# hosts (host_subnet_id) get none: their traffic leaves the way the
# operator's subnet sends it (a NAT gateway or a firewall).
resource "azurerm_public_ip" "host" {
  count               = local.private ? 0 : var.host_count
  name                = local.host_names[count.index]
  location            = var.region
  resource_group_name = local.rg.name
  allocation_method   = "Static"
  sku                 = "Standard"
  zones               = local.zones
  tags                = local.tags
}

resource "azurerm_network_interface" "host" {
  count               = var.host_count
  name                = local.host_names[count.index]
  location            = var.region
  resource_group_name = local.rg.name
  tags                = local.tags

  ip_configuration {
    name                          = "primary"
    subnet_id                     = local.private ? local.host_subnet_id : azurerm_subnet.main[0].id
    private_ip_address_allocation = "Dynamic"
    public_ip_address_id          = local.private ? null : azurerm_public_ip.host[count.index].id
  }
}

resource "azurerm_network_interface_application_security_group_association" "host" {
  count                         = var.host_count
  network_interface_id          = azurerm_network_interface.host[count.index].id
  application_security_group_id = azurerm_application_security_group.host.id
}

# The state disk: sandboxes, images and snapshots live here, so they
# survive a stop, deallocation or reboot (the VM's temporary disk does
# not).
resource "azurerm_managed_disk" "state" {
  for_each             = toset(local.all_hosts)
  name                 = "${each.key}-state"
  location             = var.region
  resource_group_name  = local.rg.name
  storage_account_type = "Premium_LRS"
  create_option        = "Empty"
  disk_size_gb         = var.host_state_disk_gb
  zone                 = var.zone == "" ? null : var.zone
  tags                 = local.tags
}

resource "azurerm_linux_virtual_machine" "host" {
  count                           = var.host_count
  name                            = local.host_names[count.index]
  location                        = var.region
  resource_group_name             = local.rg.name
  size                            = var.host_vm_size
  zone                            = var.zone == "" ? null : var.zone
  network_interface_ids           = [azurerm_network_interface.host[count.index].id]
  admin_username                  = "azureuser"
  disable_password_authentication = true
  custom_data                     = local.user_data[local.host_names[count.index]]
  tags                            = local.tags

  admin_ssh_key {
    username   = "azureuser"
    public_key = local.ssh_key
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.host[count.index].id]
  }

  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "Premium_LRS"
    disk_size_gb         = 30
  }

  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }

  lifecycle {
    # Upgrades reach the host through the deployment container, in place.
    ignore_changes = [custom_data, admin_ssh_key, source_image_reference]
  }

  depends_on = [
    azurerm_storage_blob.bundle, azurerm_storage_blob.host_env, azurerm_storage_blob.sandbox_host_script,
    azurerm_storage_blob.runner, azurerm_role_assignment.host, azurerm_subnet_network_security_group_association.main,
    azurerm_network_interface_application_security_group_association.host,
    azurerm_network_interface_security_group_association.host, azurerm_network_security_rule.deny_vnet,
  ]
}

resource "azurerm_virtual_machine_data_disk_attachment" "host" {
  count              = var.host_count
  managed_disk_id    = azurerm_managed_disk.state[local.host_names[count.index]].id
  virtual_machine_id = azurerm_linux_virtual_machine.host[count.index].id
  lun                = 0
  caching            = "ReadOnly"
}
