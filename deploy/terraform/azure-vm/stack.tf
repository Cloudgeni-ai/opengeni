# The Opengeni VM: k3s with the chart's single-node profile and
# compute-control. It makes the hosts' authority itself (its key never
# leaves this machine) and issues each host's first certificate. With
# opengeni_vm_runs_sandboxes it is a sandbox host too: nested
# virtualization, a state disk and the sandbox-host role next to its own.
# Absent with existing_control.

locals {
  stack_count = local.stack ? 1 : 0
  domain      = !local.stack ? "" : var.domain != "" ? var.domain : "${replace(azurerm_public_ip.stack[0].ip_address, ".", "-")}.sslip.io"
  # Who may open Opengeni: the operator's networks, the machines (sandboxes
  # leave from their host's address) and the virtual network.
  machine_cidrs = !local.stack ? [] : concat(["${azurerm_public_ip.stack[0].ip_address}/32"], [for ip in azurerm_public_ip.host : "${ip.ip_address}/32"], [for ip in azurerm_public_ip.elastic : "${ip.ip_address}/32"])
  admin_cidrs   = !local.stack ? [] : concat(var.allowed_cidrs, [var.vnet_cidr], local.machine_cidrs)
  # App configuration over the chart's (APP_CONFIG): Azure OpenAI as the
  # VM's managed identity, whose client id cloud_env already passes.
  app_config = var.azure_openai == null ? "" : jsonencode({
    OPENGENI_OPENAI_PROVIDER                    = "azure"
    OPENGENI_AZURE_OPENAI_BASE_URL              = "${trimsuffix(var.azure_openai.endpoint, "/")}/openai/v1"
    OPENGENI_AZURE_OPENAI_AUTH_MODE             = "managed_identity"
    OPENGENI_OPENAI_MODEL                       = var.azure_openai.deployment
    OPENGENI_OPENAI_ALLOWED_MODELS              = var.azure_openai.deployment
    OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED = "false"
  })
}

resource "azurerm_public_ip" "stack" {
  count               = local.stack_count
  name                = "${var.name_prefix}-opengeni"
  location            = var.region
  resource_group_name = local.rg.name
  allocation_method   = "Static"
  sku                 = "Standard"
  zones               = local.zones
  tags                = local.tags
}

resource "azurerm_application_security_group" "stack" {
  count               = local.stack_count
  name                = "${var.name_prefix}-opengeni"
  location            = var.region
  resource_group_name = local.rg.name
  tags                = local.tags
}

# Let's Encrypt's HTTP challenge; Caddy redirects everything else to HTTPS.
resource "azurerm_network_security_rule" "acme" {
  count                                      = local.stack_count
  name                                       = "acme-http"
  priority                                   = 100
  direction                                  = "Inbound"
  access                                     = "Allow"
  protocol                                   = "Tcp"
  source_port_range                          = "*"
  destination_port_range                     = "80"
  source_address_prefix                      = "Internet"
  destination_application_security_group_ids = [azurerm_application_security_group.stack[0].id]
  resource_group_name                        = local.rg.name
  network_security_group_name                = azurerm_network_security_group.main.name
}

# Opengeni for the operator, and for sandboxes from their host's address.
resource "azurerm_network_security_rule" "https" {
  count                                      = local.stack_count
  name                                       = "https"
  priority                                   = 110
  direction                                  = "Inbound"
  access                                     = "Allow"
  protocol                                   = "Tcp"
  source_port_range                          = "*"
  destination_port_range                     = "443"
  source_address_prefixes                    = concat(var.allowed_cidrs, local.machine_cidrs)
  destination_application_security_group_ids = [azurerm_application_security_group.stack[0].id]
  resource_group_name                        = local.rg.name
  network_security_group_name                = azurerm_network_security_group.main.name
}

# Everyone may fetch the organization identity documents; Caddy still
# refuses every other path from outside allowed_cidrs.
resource "azurerm_network_security_rule" "https_public" {
  count                                      = local.stack && var.public_identity_documents ? 1 : 0
  name                                       = "https-identity-documents"
  priority                                   = 115
  direction                                  = "Inbound"
  access                                     = "Allow"
  protocol                                   = "Tcp"
  source_port_range                          = "*"
  destination_port_range                     = "443"
  source_address_prefix                      = "Internet"
  destination_application_security_group_ids = [azurerm_application_security_group.stack[0].id]
  resource_group_name                        = local.rg.name
  network_security_group_name                = azurerm_network_security_group.main.name
}

# Hosts reach the agent link (443, at the private address) and
# compute-control's hosts port.
resource "azurerm_network_security_rule" "stack_from_hosts" {
  count                                      = local.stack_count
  name                                       = "opengeni-from-hosts"
  priority                                   = 120
  direction                                  = "Inbound"
  access                                     = "Allow"
  protocol                                   = "Tcp"
  source_port_range                          = "*"
  destination_port_ranges                    = ["443", tostring(local.hosts_port)]
  source_application_security_group_ids      = [azurerm_application_security_group.host.id]
  destination_application_security_group_ids = [azurerm_application_security_group.stack[0].id]
  resource_group_name                        = local.rg.name
  network_security_group_name                = azurerm_network_security_group.main.name
}

resource "azurerm_user_assigned_identity" "stack" {
  count               = local.stack_count
  name                = "${var.name_prefix}-opengeni"
  location            = var.region
  resource_group_name = local.rg.name
  tags                = local.tags
}

# The setup code that creating the first account (for admin_email) asks for:
# the Opengeni VM generates it on first install and keeps it here, so the
# operator can read it and a re-run keeps it. Without it, code in a sandbox
# (whose traffic leaves from a host address the VM admits) could create the
# first account before the operator. Write-only, so it never lands in
# Terraform state.
resource "azurerm_key_vault_secret" "setup_code" {
  count            = local.stack_count
  name             = "setup-code"
  key_vault_id     = azurerm_key_vault.main.id
  value_wo         = ""
  value_wo_version = 1
  depends_on       = [time_sleep.deployer_roles]
}

resource "azurerm_key_vault_secret" "model" {
  count        = local.stack && var.model != null ? 1 : 0
  name         = "model-api-key"
  key_vault_id = azurerm_key_vault.main.id
  # Write-only: the key never lands in Terraform state.
  value_wo         = var.model.api_key
  value_wo_version = parseint(substr(sha256(var.model.api_key), 0, 8), 16)
  depends_on       = [time_sleep.deployer_roles]
}

resource "azurerm_key_vault_secret" "microsoft" {
  count        = local.stack && var.microsoft_sign_in != null ? 1 : 0
  name         = "microsoft-client-secret"
  key_vault_id = azurerm_key_vault.main.id
  # Write-only: the client secret never lands in Terraform state.
  value_wo         = var.microsoft_sign_in.client_secret
  value_wo_version = parseint(substr(sha256(var.microsoft_sign_in.client_secret), 0, 8), 16)
  depends_on       = [time_sleep.deployer_roles]
}

# The Opengeni VM reads its settings, uses the archive (compute-control
# reads stored copies' pointers and its sweep deletes; its own host writes
# them), writes each host's first certificate and the setup code, and reads
# the model key and the Microsoft client secret.
resource "azurerm_role_assignment" "stack" {
  for_each = !local.stack ? {} : merge(
    {
      config       = { scope = azurerm_storage_container.config.id, role = "Storage Blob Data Reader" }
      archive      = { scope = azurerm_storage_container.archive.id, role = "Storage Blob Data Contributor" }
      "setup-code" = { scope = azurerm_key_vault_secret.setup_code[0].resource_versionless_id, role = "Key Vault Secrets Officer" }
    },
    { for name, s in azurerm_key_vault_secret.host : "certificate/${name}" => { scope = s.resource_versionless_id, role = "Key Vault Secrets Officer" } },
    { for s in azurerm_key_vault_secret.model : "model" => { scope = s.resource_versionless_id, role = "Key Vault Secrets User" } },
    { for s in azurerm_key_vault_secret.microsoft : "microsoft" => { scope = s.resource_versionless_id, role = "Key Vault Secrets User" } },
    var.azure_openai == null ? {} : { "azure-openai" = { scope = var.azure_openai.account_id, role = "Cognitive Services OpenAI User" } },
  )
  scope                = each.value.scope
  role_definition_name = each.value.role
  principal_id         = azurerm_user_assigned_identity.stack[0].principal_id
  principal_type       = "ServicePrincipal"
}

# The Opengeni VM's settings and install script, fetched by its sync timer:
# changing them re-runs the install in place, never replacing the machine
# (its disk holds Postgres, Temporal, Garage and the hosts' authority).
resource "azurerm_storage_blob" "stack_env" {
  count                = local.stack_count
  name                 = "stack/opengeni-vm.env"
  storage_container_id = azurerm_storage_container.config.id
  type                 = "Block"
  source_content = join("", [local.scaling_env, templatefile("${local.bootstrap}/templates/opengeni-vm.env.tftpl", {
    archive           = local.archive
    domain            = local.domain
    stack_ip          = local.stack_ip
    hosts_port        = local.hosts_port
    admin_cidrs       = join(" ", local.admin_cidrs)
    opengeni_ref      = var.opengeni_ref
    images            = var.images
    host_secrets      = join(" ", [for name, s in azurerm_key_vault_secret.host : "${name}=${s.name}"])
    setup_code_secret = azurerm_key_vault_secret.setup_code[0].name
    admin_email       = var.admin_email
    model_secret      = var.model == null ? "" : azurerm_key_vault_secret.model[0].name
    # A new key changes this file, so the Opengeni VM applies it.
    model_version  = var.model == null ? "" : azurerm_key_vault_secret.model[0].value_wo_version
    model_url      = nonsensitive(var.model == null ? "" : var.model.base_url)
    model_name     = nonsensitive(var.model == null ? "" : var.model.name)
    bedrock_region = ""
    bedrock_model  = ""
    bedrock_models = ""
    agent_roles    = ""
    app_config     = local.app_config
    # Sign-up by company domain and Sign in with Microsoft.
    allowed_email_domains = join(",", var.allowed_email_domains)
    microsoft_client_id   = nonsensitive(var.microsoft_sign_in == null ? "" : var.microsoft_sign_in.client_id)
    microsoft_tenant_id   = nonsensitive(var.microsoft_sign_in == null ? "" : var.microsoft_sign_in.tenant_id)
    microsoft_only        = nonsensitive(var.microsoft_sign_in == null ? "" : (var.microsoft_sign_in.only_microsoft_sign_up ? "true" : ""))
    microsoft_secret      = var.microsoft_sign_in == null ? "" : azurerm_key_vault_secret.microsoft[0].name
    microsoft_version     = var.microsoft_sign_in == null ? "" : azurerm_key_vault_secret.microsoft[0].value_wo_version
  })])
}

resource "azurerm_storage_blob" "opengeni_vm_script" {
  count                = local.stack_count
  name                 = "bootstrap/opengeni-vm.sh"
  storage_container_id = azurerm_storage_container.config.id
  type                 = "Block"
  source               = "${local.bootstrap}/opengeni-vm.sh"
  content_md5          = filemd5("${local.bootstrap}/opengeni-vm.sh")
}

resource "azurerm_network_interface" "stack" {
  count               = local.stack_count
  name                = "${var.name_prefix}-opengeni"
  location            = var.region
  resource_group_name = local.rg.name
  tags                = local.tags

  ip_configuration {
    name                          = "primary"
    subnet_id                     = azurerm_subnet.main[0].id
    private_ip_address_allocation = "Static"
    private_ip_address            = local.stack_ip
    public_ip_address_id          = azurerm_public_ip.stack[0].id
  }
}

resource "azurerm_network_interface_application_security_group_association" "stack" {
  count                         = local.stack_count
  network_interface_id          = azurerm_network_interface.stack[0].id
  application_security_group_id = azurerm_application_security_group.stack[0].id
}

resource "azurerm_linux_virtual_machine" "stack" {
  count                           = local.stack_count
  name                            = "${var.name_prefix}-opengeni"
  location                        = var.region
  resource_group_name             = local.rg.name
  size                            = var.stack_vm_size
  zone                            = var.zone == "" ? null : var.zone
  network_interface_ids           = [azurerm_network_interface.stack[0].id]
  admin_username                  = "azureuser"
  disable_password_authentication = true
  custom_data                     = local.user_data["stack"]
  tags                            = local.tags

  admin_ssh_key {
    username   = "azureuser"
    public_key = local.ssh_key
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.stack[0].id]
  }

  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "Premium_LRS"
    disk_size_gb         = var.stack_disk_gb
  }

  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }

  lifecycle {
    # Never replace the Opengeni VM (its disk holds the data): settings
    # reach it through the deployment container.
    ignore_changes = [custom_data, admin_ssh_key, source_image_reference]

    precondition {
      condition     = var.opengeni_ref != "" && var.images.opengeni_tag != "" && var.images.compute_control_tag != "" && var.images.sandbox != "" && var.images.desktop != ""
      error_message = "The Opengeni VM needs opengeni_ref and every image (opengeni_tag, compute_control_tag, sandbox, desktop)."
    }
    precondition {
      condition     = var.opengeni_vm_runs_sandboxes || var.host_count > 0 || var.host_scaling != null
      error_message = "Sandboxes need somewhere to run: set host_count to at least 1, or opengeni_vm_runs_sandboxes = true for one machine."
    }
  }

  depends_on = [
    azurerm_storage_blob.stack_env, azurerm_storage_blob.opengeni_vm_script, azurerm_storage_blob.host_env,
    azurerm_storage_blob.sandbox_host_script, azurerm_storage_blob.runner, azurerm_storage_blob.bundle, azurerm_role_assignment.stack,
    azurerm_network_interface_application_security_group_association.stack, azurerm_subnet_network_security_group_association.main,
  ]
}

# Its own sandbox host's state disk, with opengeni_vm_runs_sandboxes.
resource "azurerm_virtual_machine_data_disk_attachment" "stack" {
  count              = local.vm_host == null ? 0 : 1
  managed_disk_id    = azurerm_managed_disk.state[local.vm_host].id
  virtual_machine_id = azurerm_linux_virtual_machine.stack[0].id
  lun                = 0
  caching            = "ReadOnly"
}
