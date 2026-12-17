# Checks with mocked providers: no Azure subscription needed.
#   terraform test
mock_provider "azurerm" {
  mock_resource "azurerm_resource_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg" }
  }
  mock_resource "azurerm_virtual_network" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.Network/virtualNetworks/opengeni" }
  }
  mock_resource "azurerm_subnet" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.Network/virtualNetworks/opengeni/subnets/machines" }
  }
  mock_resource "azurerm_network_security_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.Network/networkSecurityGroups/opengeni" }
  }
  mock_resource "azurerm_application_security_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.Network/applicationSecurityGroups/opengeni" }
  }
  mock_resource "azurerm_network_interface" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.Network/networkInterfaces/opengeni" }
  }
  mock_resource "azurerm_managed_disk" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.Compute/disks/opengeni" }
  }
  mock_resource "azurerm_linux_virtual_machine" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.Compute/virtualMachines/opengeni" }
  }
  mock_resource "azurerm_storage_container" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.Storage/storageAccounts/opengeniabc123/blobServices/default/containers/config" }
  }
  mock_resource "azurerm_key_vault_secret" {
    defaults = {
      id                      = "https://opengeniabc123.vault.azure.net/secrets/s/0123456789abcdef0123456789abcdef"
      resource_versionless_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.KeyVault/vaults/opengeniabc123/secrets/s"
    }
  }
  mock_data "azurerm_client_config" {
    defaults = {
      tenant_id = "00000000-0000-0000-0000-000000000001"
      object_id = "00000000-0000-0000-0000-000000000002"
    }
  }
  mock_resource "azurerm_public_ip" {
    defaults = {
      id         = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.Network/publicIPAddresses/opengeni"
      ip_address = "198.51.100.7"
    }
  }
  mock_resource "azurerm_storage_account" {
    defaults = {
      id                    = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.Storage/storageAccounts/opengeniabc123"
      primary_blob_endpoint = "https://opengeniabc123.blob.core.windows.net/"
    }
  }
  mock_resource "azurerm_key_vault" {
    defaults = {
      id        = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.KeyVault/vaults/opengeniabc123"
      vault_uri = "https://opengeniabc123.vault.azure.net/"
    }
  }
  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/opengeni-rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/opengeni"
      client_id    = "11111111-1111-1111-1111-111111111111"
      principal_id = "22222222-2222-2222-2222-222222222222"
    }
  }
}

mock_provider "time" {}
mock_provider "random" {}

variables {
  subscription_id = "00000000-0000-0000-0000-000000000000"
  region          = "norwayeast"
  allowed_cidrs   = ["203.0.113.10/32"]
  admin_email     = "admin@example.com"
  host_count      = 2
  host_bundle     = { path = "tests/plan.tftest.hcl", sha256 = "0000000000000000000000000000000000000000000000000000000000000000" }
  opengeni_ref    = "9c7a53250764babc178d31eb90f50c14f2d2bd73"
  images = {
    opengeni_tag        = "canary"
    compute_control_tag = "sha-test"
    sandbox             = "ghcr.io/cloudgeni-ai/opengeni-sandbox@sha256:00"
    desktop             = "ghcr.io/cloudgeni-ai/opengeni-desktop@sha256:00"
    host_base           = "docker.io/library/ubuntu:24.04@sha256:00"
  }
}

run "elastic_group_keeps_only_the_control_vm_fixed" {
  command = plan
  variables {
    host_count = 0
    host_scaling = {
      hostMemoryMib = 8192
      hostCpuMillis = 3500
      hostDiskMib   = 65536
      min           = 0
      max           = 3
      workingHours  = "Europe/Oslo Mon,Tue,Wed,Thu,Fri 08:00-17:00 1"
    }
  }
  assert {
    condition     = length(module.elastic) == 1 && length(azurerm_linux_virtual_machine.host) == 0 && length(azurerm_linux_virtual_machine.stack) == 1 && length(azurerm_key_vault_secret.host) == 0
    error_message = "only the control VM stays fixed; VM enrollment needs no shared certificate"
  }
  assert {
    condition     = length(azurerm_nat_gateway.elastic) == 1 && length(local.machine_cidrs) == 2 && length(local.admin_cidrs) == length(var.allowed_cidrs) + 3 && azurerm_subnet.elastic[0].address_prefixes != azurerm_subnet.main[0].address_prefixes
    error_message = "elastic guests need their own NAT address admitted by both HTTPS and Caddy"
  }
}

run "each_host_has_its_own_identity_state_disk_and_certificate" {
  command = apply

  assert {
    condition     = length(azurerm_user_assigned_identity.host) == 2 && length(azurerm_managed_disk.state) == 2 && length(azurerm_key_vault_secret.host) == 2
    error_message = "every host needs its own identity, state disk and certificate secret"
  }
  assert {
    condition     = alltrue([for d in azurerm_managed_disk.state : d.storage_account_type == "Premium_LRS"]) && alltrue([for a in azurerm_virtual_machine_data_disk_attachment.host : a.lun == 0])
    error_message = "sandbox state must live on a managed disk (the temporary disk is wiped on stop)"
  }
  assert {
    condition     = length([for k, a in azurerm_role_assignment.host : k if endswith(k, "/certificate") && a.role_definition_name == "Key Vault Secrets User"]) == 2 && alltrue([for k, a in azurerm_role_assignment.host : a.scope == azurerm_key_vault_secret.host[split("/", k)[0]].resource_versionless_id if endswith(k, "/certificate")])
    error_message = "each host may read only its own certificate secret"
  }
  assert {
    condition     = length([for a in azurerm_role_assignment.host : a if a.scope == azurerm_key_vault.main.id || a.scope == azurerm_storage_account.main.id]) == 0
    error_message = "no host gets a vault-wide or account-wide grant"
  }
  assert {
    condition     = length(azurerm_virtual_network.main) == 1 && length(azurerm_subnet.main) == 1 && length(azurerm_subnet_network_security_group_association.main) == 1 && length(azurerm_network_interface_security_group_association.host) == 0 && length(azurerm_public_ip.host) == 2 && alltrue([for n in azurerm_network_interface.host : n.ip_configuration[0].subnet_id == azurerm_subnet.main[0].id && n.ip_configuration[0].public_ip_address_id == azurerm_public_ip.host[0].id])
    error_message = "without host_subnet_id the machines keep this module's network, its subnet rules and a public address each"
  }
}

run "machines_sync_their_roles_from_the_deployment_container" {
  command = apply

  assert {
    condition     = keys(local.user_data) == ["opengeni-host-1", "opengeni-host-2", "stack"]
    error_message = "one user data per machine"
  }
  assert {
    condition     = azurerm_storage_blob.stack_env[0].name == "stack/opengeni-vm.env" && strcontains(azurerm_storage_blob.stack_env[0].source_content, "export SETUP_CODE_SECRET='setup-code'") && strcontains(azurerm_storage_blob.stack_env[0].source_content, "export ADMIN_EMAIL='admin@example.com'") && strcontains(azurerm_storage_blob.stack_env[0].source_content, "export ARCHIVE='az://archive/fleet'")
    error_message = "the Opengeni VM's settings name the setup-code secret, the first account and the archive"
  }
  assert {
    condition     = strcontains(azurerm_storage_blob.host_env["opengeni-host-1"].source_content, "export HOST_NAME='opengeni-host-1'") && strcontains(azurerm_storage_blob.host_env["opengeni-host-1"].source_content, "export CERT_SECRET='opengeni-host-1-certificate'") && strcontains(azurerm_storage_blob.host_env["opengeni-host-1"].source_content, "export SHARED=''") && strcontains(azurerm_storage_blob.host_env["opengeni-host-1"].source_content, "export PUBLIC_IP='198.51.100.7'")
    error_message = "a host's settings carry its name, its own secret and its public address (blocked for its guests)"
  }
  assert {
    condition     = alltrue([for b in azurerm_storage_blob.host_env : endswith(b.source_content, "export BLOCK='168.63.129.16/32'\n")])
    error_message = "every host blocks Azure's WireServer for its guests"
  }
  assert {
    condition     = alltrue([for b in azurerm_storage_blob.host_env : !strcontains(b.source_content, "HOST_ARGS")])
    error_message = "without host_args the hosts get no HOST_ARGS"
  }
  assert {
    condition     = strcontains(local.no_ssh, "rm -f ~azureuser/.ssh/authorized_keys")
    error_message = "without ssh_public_key, the placeholder key is removed at first boot"
  }
  assert {
    condition     = azurerm_storage_account.main.shared_access_key_enabled == false && azurerm_key_vault.main.rbac_authorization_enabled == true
    error_message = "storage takes no shared keys and the vault uses RBAC"
  }
  assert {
    condition     = jsonencode(sort([for b in azurerm_storage_blob.runner : b.name])) == jsonencode(["bootstrap/cloud/azure.sh", "bootstrap/sync.sh"]) && length(azurerm_network_security_rule.https_public) == 0
    error_message = "every machine can fetch the current runner and adapter, and HTTPS stays limited to allowed_cidrs by default"
  }
}

run "identity_documents_can_be_public" {
  command = plan

  variables {
    public_identity_documents = true
  }

  assert {
    condition     = azurerm_network_security_rule.https_public[0].source_address_prefix == "Internet" && azurerm_network_security_rule.https_public[0].destination_port_range == "443"
    error_message = "public identity documents open HTTPS to everyone (Caddy limits the paths)"
  }
}

run "one_machine_runs_opengeni_and_its_sandboxes" {
  command   = apply
  state_key = "one_machine"

  variables {
    host_count                 = 0
    opengeni_vm_runs_sandboxes = true
    stack_vm_size              = "Standard_D8s_v6"
  }

  assert {
    condition     = length(azurerm_linux_virtual_machine.host) == 0 && length(azurerm_virtual_machine_data_disk_attachment.stack) == 1 && keys(azurerm_managed_disk.state) == ["opengeni-vm"]
    error_message = "one VM with its own state disk"
  }
  assert {
    condition     = strcontains(azurerm_storage_blob.host_env["opengeni-vm"].source_content, "export SHARED='1'") && strcontains(azurerm_storage_blob.host_env["opengeni-vm"].source_content, "export PUBLIC_IP=''") && strcontains(azurerm_storage_blob.host_env["opengeni-vm"].source_content, "export HUGE_PCT='45'")
    error_message = "the Opengeni VM's host shares the machine and its guests may reach Opengeni's public address"
  }
  assert {
    condition     = azurerm_role_assignment.stack["certificate/opengeni-vm"].role_definition_name == "Key Vault Secrets Officer"
    error_message = "the Opengeni VM writes its own host's certificate"
  }
  assert {
    condition     = contains(azurerm_network_security_rule.https[0].source_address_prefixes, "198.51.100.7/32")
    error_message = "its sandboxes reach Opengeni's public names from its own address"
  }
}

run "host_args_reach_every_host" {
  command   = apply
  state_key = "reach"

  variables {
    host_count                 = 1
    opengeni_vm_runs_sandboxes = true
    stack_vm_size              = "Standard_D8s_v6"
    host_args                  = "--reach llm.internal.example.com:443 --reach kv-example.vault.azure.net:443"
  }

  assert {
    condition     = keys(azurerm_storage_blob.host_env) == ["opengeni-host-1", "opengeni-vm"] && alltrue([for b in azurerm_storage_blob.host_env : endswith(b.source_content, "export BLOCK='168.63.129.16/32'\nexport HOST_ARGS='--reach llm.internal.example.com:443 --reach kv-example.vault.azure.net:443'\n")])
    error_message = "every host's settings, the Opengeni VM's own included, keep the WireServer block and carry host_args as HOST_ARGS"
  }
}

run "refuses_host_args_with_shell_characters" {
  command = plan

  variables {
    host_args = "--reach x:443'; reboot; '"
  }

  expect_failures = [var.host_args]
}

run "refuses_host_args_repeating_an_install_flag" {
  command = plan

  variables {
    host_args = "--reach llm.internal.example.com:443 --memory-profile bare-metal"
  }

  expect_failures = [var.host_args]
}

run "hosts_join_an_existing_control_plane" {
  command   = apply
  state_key = "hosts_only"

  variables {
    allowed_cidrs    = []
    existing_control = { url = "https://203.0.113.20:8443", dial_cidrs = ["203.0.113.21/32"] }
  }

  assert {
    condition     = length(azurerm_linux_virtual_machine.stack) == 0 && length(azurerm_linux_virtual_machine.host) == 2 && output.url == null
    error_message = "hosts only: no Opengeni VM"
  }
  assert {
    condition     = azurerm_network_security_rule.host_from_control.source_address_prefixes == toset(["203.0.113.21/32"]) && strcontains(azurerm_storage_blob.host_env["opengeni-host-1"].source_content, "export ADVERTISE='public'") && strcontains(azurerm_storage_blob.host_env["opengeni-host-1"].source_content, "export CONTROL_URL='https://203.0.113.20:8443'")
    error_message = "compute-control dials the hosts' public addresses from its own"
  }
  assert {
    condition     = length(azurerm_virtual_network.main) == 1 && length(azurerm_subnet_network_security_group_association.main) == 1 && length(azurerm_network_interface_security_group_association.host) == 0 && length(azurerm_public_ip.host) == 2 && length(output.host_public_ips) == 2 && strcontains(azurerm_storage_blob.host_env["opengeni-host-1"].source_content, "export PUBLIC_IP='198.51.100.7'")
    error_message = "without host_subnet_id, hosts of an existing control plane keep this module's network and their public addresses"
  }
}

run "host_args_reach_hosts_of_an_existing_control_plane" {
  command   = apply
  state_key = "hosts_only"

  variables {
    allowed_cidrs    = []
    existing_control = { url = "https://203.0.113.20:8443", dial_cidrs = ["203.0.113.21/32"] }
    host_args        = "--reach llm.internal.example.com:443"
  }

  assert {
    condition     = length(azurerm_storage_blob.host_env) == 2 && alltrue([for b in azurerm_storage_blob.host_env : endswith(b.source_content, "export BLOCK='168.63.129.16/32'\nexport HOST_ARGS='--reach llm.internal.example.com:443'\n")])
    error_message = "hosts joining an existing control plane carry host_args as HOST_ARGS too"
  }
}

run "refuses_moving_public_hosts_into_a_subnet" {
  command   = plan
  state_key = "hosts_only"

  variables {
    allowed_cidrs    = []
    existing_control = { url = "https://203.0.113.20:8443", dial_cidrs = ["203.0.113.21/32"] }
    host_subnet_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/aks/subnets/sandbox-hosts"
  }

  expect_failures = [terraform_data.fixed]
}

run "private_hosts_join_an_existing_subnet" {
  command   = apply
  state_key = "private_hosts"

  variables {
    allowed_cidrs    = []
    existing_control = { url = "https://compute.internal.example.com:8443", dial_cidrs = ["10.60.0.0/20"] }
    host_subnet_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/aks/subnets/sandbox-hosts"
  }

  assert {
    condition     = length(azurerm_linux_virtual_machine.stack) == 0 && length(azurerm_linux_virtual_machine.host) == 2 && length(azurerm_public_ip.host) == 0 && length(azurerm_public_ip.stack) == 0 && length(output.host_public_ips) == 0
    error_message = "private hosts: no Opengeni VM and no public address anywhere"
  }
  assert {
    condition     = length(azurerm_virtual_network.main) == 0 && length(azurerm_subnet.main) == 0 && length(azurerm_subnet_network_security_group_association.main) == 0
    error_message = "private hosts: this module creates no network and attaches nothing to the operator's subnet"
  }
  assert {
    condition     = alltrue([for n in azurerm_network_interface.host : n.ip_configuration[0].subnet_id == "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/aks/subnets/sandbox-hosts" && n.ip_configuration[0].public_ip_address_id == null]) && length(output.host_private_ips) == 2
    error_message = "each private host has one interface, in the given subnet, with no public address"
  }
  assert {
    condition     = length(azurerm_network_interface_security_group_association.host) == 2 && alltrue([for a in azurerm_network_interface_security_group_association.host : a.network_security_group_id == azurerm_network_security_group.main.id]) && length(azurerm_network_interface_application_security_group_association.host) == 2
    error_message = "the inbound rules sit on each private host's interface"
  }
  assert {
    condition     = azurerm_network_security_rule.host_from_control.source_address_prefixes == toset(["10.60.0.0/20"]) && azurerm_network_security_rule.host_from_control.destination_port_range == "7443" && azurerm_network_security_rule.deny_vnet.access == "Deny" && azurerm_network_security_rule.deny_vnet.source_address_prefix == "VirtualNetwork" && length(azurerm_network_security_rule.ssh) == 0 && length(azurerm_network_security_rule.https) == 0 && length(azurerm_network_security_rule.acme) == 0
    error_message = "a private host takes 7443 from dial_cidrs and nothing else, from inside the network either"
  }
  assert {
    condition     = alltrue([for b in azurerm_storage_blob.host_env : strcontains(b.source_content, "export ADVERTISE='private'") && strcontains(b.source_content, "export PUBLIC_IP=''") && strcontains(b.source_content, "export CONTROL_URL='https://compute.internal.example.com:8443'") && endswith(b.source_content, "export BLOCK='168.63.129.16/32'\n")])
    error_message = "a private host registers its private address, has no public one to block, and keeps the WireServer block"
  }
}

run "host_args_and_ssh_reach_private_hosts" {
  command   = apply
  state_key = "private_hosts"

  variables {
    allowed_cidrs    = ["10.60.32.0/27"]
    existing_control = { url = "https://compute.internal.example.com:8443", dial_cidrs = ["10.60.0.0/20"] }
    host_subnet_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/aks/subnets/sandbox-hosts"
    host_args        = "--reach opengeni.internal.example.com:443 --reach relay.internal.example.com:443"
    ssh_public_key   = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBZcE5SyfHaNwupw4hHKj6KXoF5JUXkQvXccwITd4dnz operator"
  }

  assert {
    condition     = length(azurerm_storage_blob.host_env) == 2 && alltrue([for b in azurerm_storage_blob.host_env : endswith(b.source_content, "export BLOCK='168.63.129.16/32'\nexport HOST_ARGS='--reach opengeni.internal.example.com:443 --reach relay.internal.example.com:443'\n")])
    error_message = "private hosts carry host_args as HOST_ARGS: the internal names their sandboxes may reach"
  }
  assert {
    condition     = length(azurerm_network_security_rule.ssh) == 1 && azurerm_network_security_rule.ssh[0].source_address_prefixes == toset(["10.60.32.0/27"]) && length(azurerm_public_ip.host) == 0
    error_message = "with ssh_public_key, SSH to private hosts opens to allowed_cidrs only, over their private addresses"
  }
}

run "a_subnet_id_as_azure_spells_it_is_the_same_subnet" {
  command   = plan
  state_key = "private_hosts"

  variables {
    allowed_cidrs    = ["10.60.32.0/27"]
    existing_control = { url = "https://compute.internal.example.com:8443", dial_cidrs = ["10.60.0.0/20"] }
    host_subnet_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/network-rg/providers/microsoft.network/virtualnetworks/aks/subnets/sandbox-hosts"
    host_args        = "--reach opengeni.internal.example.com:443 --reach relay.internal.example.com:443"
    ssh_public_key   = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBZcE5SyfHaNwupw4hHKj6KXoF5JUXkQvXccwITd4dnz operator"
  }

  assert {
    condition     = alltrue([for n in azurerm_network_interface.host : n.ip_configuration[0].subnet_id == "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/aks/subnets/sandbox-hosts"])
    error_message = "the fixed segments of a subnet id reach AzureRM in the spelling it accepts (/resourceGroups/, Microsoft.Network, virtualNetworks), so an id Azure printed as /resourcegroups/ plans, and names the same subnet as before"
  }
}

run "a_subnet_id_in_another_name_casing_is_the_same_subnet" {
  command   = plan
  state_key = "private_hosts"

  variables {
    allowed_cidrs    = ["10.60.32.0/27"]
    existing_control = { url = "https://compute.internal.example.com:8443", dial_cidrs = ["10.60.0.0/20"] }
    host_subnet_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/Network-RG/providers/Microsoft.Network/virtualNetworks/AKS/subnets/Sandbox-Hosts"
    host_args        = "--reach opengeni.internal.example.com:443 --reach relay.internal.example.com:443"
    ssh_public_key   = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBZcE5SyfHaNwupw4hHKj6KXoF5JUXkQvXccwITd4dnz operator"
  }

  assert {
    condition     = terraform_data.fixed.input.host_subnet_id == "/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/network-rg/providers/microsoft.network/virtualnetworks/aks/subnets/sandbox-hosts"
    error_message = "Azure treats resource names as the same in any casing, so the subnet recorded at the first apply is compared in lower case and an id Azure answers as Network-RG still plans"
  }
}

run "refuses_leaving_the_subnet_after_the_first_apply" {
  command   = plan
  state_key = "private_hosts"

  variables {
    allowed_cidrs    = []
    existing_control = { url = "https://compute.internal.example.com:8443", dial_cidrs = ["10.60.0.0/20"] }
  }

  expect_failures = [terraform_data.fixed]
}

run "refuses_private_hosts_without_an_existing_control_plane" {
  command = plan

  variables {
    host_subnet_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/aks/subnets/sandbox-hosts"
  }

  expect_failures = [var.host_subnet_id]
}

run "refuses_a_subnet_of_another_subscription" {
  command = plan

  variables {
    allowed_cidrs    = []
    existing_control = { url = "https://compute.internal.example.com:8443", dial_cidrs = ["10.60.0.0/20"] }
    host_subnet_id   = "/subscriptions/00000000-0000-0000-0000-000000000009/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/aks/subnets/sandbox-hosts"
  }

  expect_failures = [var.host_subnet_id]
}

run "refuses_a_subnet_that_is_not_a_resource_id" {
  command = plan

  variables {
    allowed_cidrs    = []
    existing_control = { url = "https://compute.internal.example.com:8443", dial_cidrs = ["10.60.0.0/20"] }
    host_subnet_id   = "sandbox-hosts"
  }

  expect_failures = [var.host_subnet_id]
}

run "refuses_an_opengeni_vm_without_sandboxes" {
  command = plan

  variables {
    host_count = 0
  }

  expect_failures = [azurerm_linux_virtual_machine.stack]
}

run "a_new_model_key_reaches_the_opengeni_vm" {
  command = apply

  variables {
    model = { base_url = "https://example.test/v1", name = "m", api_key = "k2" }
  }

  assert {
    condition     = strcontains(azurerm_storage_blob.stack_env[0].source_content, "export MODEL_SECRET='model-api-key'") && strcontains(azurerm_storage_blob.stack_env[0].source_content, "export MODEL_SECRET_VERSION='${azurerm_key_vault_secret.model[0].value_wo_version}'")
    error_message = "the model key's version is part of the Opengeni VM's settings"
  }
}

run "refuses_open_access" {
  command = plan

  variables {
    allowed_cidrs = ["0.0.0.0/0"]
  }

  expect_failures = [var.allowed_cidrs]
}

run "refuses_any_address" {
  command = plan

  variables {
    allowed_cidrs = ["203.0.113.10/32", "::/0"]
  }

  expect_failures = [var.allowed_cidrs]
}

run "refuses_service_tags" {
  command = plan

  variables {
    allowed_cidrs = ["203.0.113.10/32", "Internet"]
  }

  expect_failures = [var.allowed_cidrs]
}

run "every_operator_can_plan" {
  command = plan

  variables {
    operator_principal_ids = ["00000000-0000-0000-0000-00000000000a", "00000000-0000-0000-0000-00000000000b", "00000000-0000-0000-0000-00000000000a"]
  }

  assert {
    condition     = length(azurerm_role_assignment.deployer) == 4 && alltrue([for k, r in azurerm_role_assignment.deployer : contains(["00000000-0000-0000-0000-00000000000a", "00000000-0000-0000-0000-00000000000b"], r.principal_id)])
    error_message = "each listed operator gets the storage and vault data roles, nobody else"
  }
}

run "an_operators_ssh_key_stays" {
  command = plan

  variables {
    ssh_public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBZcE5SyfHaNwupw4hHKj6KXoF5JUXkQvXccwITd4dnz operator"
  }

  assert {
    condition     = local.no_ssh == "" && length(azurerm_network_security_rule.ssh) == 1
    error_message = "with ssh_public_key, the key stays and SSH opens to allowed_cidrs"
  }
}

run "refuses_dial_cidrs_that_are_not_addresses" {
  command = plan

  variables {
    allowed_cidrs    = []
    existing_control = { url = "https://203.0.113.20:8443", dial_cidrs = ["Internet"] }
  }

  expect_failures = [var.existing_control]
}

run "azure_openai_as_the_vms_identity" {
  command = apply

  variables {
    azure_openai = {
      account_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/ai/providers/Microsoft.CognitiveServices/accounts/acme-ai"
      endpoint   = "https://acme-ai.openai.azure.com/"
      deployment = "gpt-5.4-mini"
    }
  }

  assert {
    condition     = strcontains(azurerm_storage_blob.stack_env[0].source_content, "export APP_CONFIG='{") && strcontains(azurerm_storage_blob.stack_env[0].source_content, "\"OPENGENI_AZURE_OPENAI_AUTH_MODE\":\"managed_identity\"") && strcontains(azurerm_storage_blob.stack_env[0].source_content, "\"OPENGENI_AZURE_OPENAI_BASE_URL\":\"https://acme-ai.openai.azure.com/openai/v1\"")
    error_message = "the Opengeni VM calls Azure OpenAI as its identity, at the account's v1 endpoint"
  }
  assert {
    condition     = azurerm_role_assignment.stack["azure-openai"].role_definition_name == "Cognitive Services OpenAI User" && endswith(azurerm_role_assignment.stack["azure-openai"].scope, "/accounts/acme-ai")
    error_message = "the Opengeni VM's identity may call that account and nothing more"
  }
}

run "azure_openai_or_a_model_key_not_both" {
  command = plan

  variables {
    model        = { base_url = "https://example.test/v1", name = "m", api_key = "k" }
    azure_openai = { account_id = "/subscriptions/0/resourceGroups/ai/providers/Microsoft.CognitiveServices/accounts/a", endpoint = "https://a.openai.azure.com/", deployment = "d" }
  }

  expect_failures = [var.azure_openai]
}

run "refuses_a_new_zone_after_the_first_apply" {
  command = plan

  variables {
    zone = "2"
  }

  expect_failures = [terraform_data.fixed]
}

run "refuses_turning_one_machine_into_hosts_only" {
  command   = plan
  state_key = "one_machine"

  variables {
    host_count       = 0
    allowed_cidrs    = []
    existing_control = { url = "https://203.0.113.20:8443", dial_cidrs = ["203.0.113.21/32"] }
  }

  expect_failures = [terraform_data.fixed]
}

run "company_domain_and_microsoft_sign_up_reach_the_opengeni_vm" {
  command = apply

  variables {
    allowed_email_domains = ["example.com"]
    microsoft_sign_in     = { client_id = "00000000-0000-0000-0000-000000000001", client_secret = "s", tenant_id = "00000000-0000-0000-0000-000000000002", only_microsoft_sign_up = true }
  }

  assert {
    condition     = strcontains(azurerm_storage_blob.stack_env[0].source_content, "export ALLOWED_EMAIL_DOMAINS='example.com'") && strcontains(azurerm_storage_blob.stack_env[0].source_content, "export MICROSOFT_CLIENT_ID='00000000-0000-0000-0000-000000000001'") && strcontains(azurerm_storage_blob.stack_env[0].source_content, "export MICROSOFT_TENANT_ID='00000000-0000-0000-0000-000000000002'") && strcontains(azurerm_storage_blob.stack_env[0].source_content, "export MICROSOFT_SIGNUP_ONLY='true'")
    error_message = "the domains and Microsoft settings are in the Opengeni VM's settings"
  }
  assert {
    condition     = strcontains(azurerm_storage_blob.stack_env[0].source_content, "export MICROSOFT_SECRET='microsoft-client-secret'") && strcontains(azurerm_storage_blob.stack_env[0].source_content, "export MICROSOFT_SECRET_VERSION='${parseint(substr(sha256("s"), 0, 8), 16)}'")
    error_message = "the client secret stays in Key Vault; its version is in the settings, so a new one is applied"
  }
  assert {
    condition     = azurerm_role_assignment.stack["microsoft"].role_definition_name == "Key Vault Secrets User" && azurerm_role_assignment.stack["setup-code"].role_definition_name == "Key Vault Secrets Officer"
    error_message = "the Opengeni VM reads the Microsoft client secret and keeps the setup code"
  }
}

run "refuses_an_opengeni_vm_without_admin_email" {
  command = plan

  variables {
    admin_email = ""
  }

  expect_failures = [var.admin_email]
}

run "refuses_a_domain_without_microsoft_sign_in" {
  command = plan

  variables {
    allowed_email_domains = ["example.com"]
  }

  expect_failures = [var.allowed_email_domains]
}
