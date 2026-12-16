# A dedicated, initially empty Uniform scale set alongside an existing
# control service. Its subnet needs outbound access and private routing.
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.40"
    }
  }
}
variable "name" { type = string }
variable "resource_group" { type = string }
variable "location" { type = string }
variable "subnet_id" { type = string }
variable "ssh_public_key" { type = string }
variable "control_url" { type = string }
variable "host_security_groups" {
  type    = list(string)
  default = []
}
variable "stack_ip" {
  type    = string
  default = ""
}
variable "app_host" {
  type    = string
  default = ""
}
variable "host_args" {
  type    = string
  default = ""
}
variable "state_disk_gb" {
  type    = number
  default = 128
}
variable "control_principal_id" { type = string }
variable "storage_account" { type = string }
variable "storage_account_id" { type = string }
variable "bundle_key" { type = string }
variable "bundle_sha256" { type = string }
variable "base_image" { type = string }
variable "sku" {
  type    = string
  default = "Standard_D4s_v5"
}
variable "tags" {
  type    = map(string)
  default = {}
}
variable "public_egress_ip" {
  description = "Only on a subnet with inbound Internet denied by an NSG. Otherwise use NAT."
  type        = bool
  default     = false
}
resource "azurerm_user_assigned_identity" "host" {
  name                = "${var.name}-host"
  resource_group_name = var.resource_group
  location            = var.location
  tags                = var.tags
}
resource "azurerm_role_assignment" "storage" {
  for_each             = { config = "Storage Blob Data Reader", archive = "Storage Blob Data Contributor" }
  scope                = "${var.storage_account_id}/blobServices/default/containers/${each.key}"
  role_definition_name = each.value
  principal_id         = azurerm_user_assigned_identity.host.principal_id
  principal_type       = "ServicePrincipal"
}
locals {
  bootstrap = "${path.module}/../../bootstrap"
  script = templatefile("${local.bootstrap}/templates/managed-host.sh.tftpl", {
    adapter = file("${local.bootstrap}/cloud/azure.sh")
    install = file("${local.bootstrap}/sandbox-host.sh")
    settings = {
      REGION        = var.location
      CLIENT_ID     = azurerm_user_assigned_identity.host.client_id
      BUCKET        = "config"
      BLOB_URL      = "https://${var.storage_account}.blob.core.windows.net"
      ARCHIVE       = "az://archive/fleet"
      BUNDLE_KEY    = var.bundle_key
      BUNDLE_SHA256 = var.bundle_sha256
      CONTROL_URL   = var.control_url
      STACK_IP      = var.stack_ip
      APP_HOST      = var.app_host
      HOST_ARGS     = var.host_args
      BASE_IMAGE    = var.base_image
      HUGE_PCT      = "70"
      BLOCK         = "168.63.129.16/32"
    }
  })
}
resource "azurerm_linux_virtual_machine_scale_set" "hosts" {
  name                = var.name
  resource_group_name = var.resource_group
  location            = var.location
  tags                = var.tags
  sku                 = var.sku
  instances           = 0
  upgrade_mode        = "Manual"
  overprovision       = false
  admin_username      = "azureuser"
  admin_ssh_key {
    username   = "azureuser"
    public_key = var.ssh_public_key != "" ? var.ssh_public_key : "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBZcE5SyfHaNwupw4hHKj6KXoF5JUXkQvXccwITd4dnz opengeni-no-ssh"
  }
  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.host.id]
  }
  custom_data = base64gzip(var.ssh_public_key == "" ? "#!/bin/bash\nrm -f /home/azureuser/.ssh/authorized_keys\n${local.script}" : local.script)
  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }
  os_disk {
    storage_account_type = "StandardSSD_LRS"
    caching              = "ReadWrite"
  }
  data_disk {
    lun                  = 0
    disk_size_gb         = var.state_disk_gb
    storage_account_type = "StandardSSD_LRS"
    caching              = "None"
  }
  network_interface {
    name    = "host"
    primary = true
    ip_configuration {
      application_security_group_ids = var.host_security_groups
      name                           = "private"
      primary                        = true
      subnet_id                      = var.subnet_id
      dynamic "public_ip_address" {
        for_each = var.public_egress_ip ? [1] : []
        content { name = "egress" }
      }
    }
  }
  lifecycle { ignore_changes = [instances] }
  depends_on = [azurerm_role_assignment.storage]
}
resource "azurerm_role_assignment" "control" {
  scope                = azurerm_linux_virtual_machine_scale_set.hosts.id
  role_definition_name = "Virtual Machine Contributor"
  principal_id         = var.control_principal_id
  principal_type       = "ServicePrincipal"
}
output "group" { value = azurerm_linux_virtual_machine_scale_set.hosts.id }
