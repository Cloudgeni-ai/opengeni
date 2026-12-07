output "url" {
  description = "Opengeni, once the Opengeni VM finished installing (about 10 minutes after apply). Null with existing_control."
  value       = local.stack ? "https://opengeni.${local.domain}" : null
}

output "opengeni_public_ip" {
  description = "Point opengeni., relay., files. and nats.<domain> here when you set domain."
  value       = local.stack ? azurerm_public_ip.stack[0].ip_address : null
}

output "resource_group" {
  value = local.rg.name
}

output "opengeni_identity" {
  description = "The Opengeni VM's managed identity (Opengeni's calls to Azure use it): grant it, for example, Cognitive Services OpenAI User on an Azure OpenAI account (README, Model through Azure OpenAI)."
  value       = local.stack ? { client_id = azurerm_user_assigned_identity.stack[0].client_id, principal_id = azurerm_user_assigned_identity.stack[0].principal_id } : null
}

output "access_key_command" {
  description = "Prints the access key the web app and API ask for (x-opengeni-access-key)."
  value       = local.stack ? "az keyvault secret show --vault-name ${azurerm_key_vault.main.name} --name ${azurerm_key_vault_secret.access_key[0].name} --query value -o tsv" : null
}

output "host_names" {
  description = "Every sandbox host, the Opengeni VM's own included."
  value       = local.all_hosts
}

output "host_public_ips" {
  value = zipmap(local.host_names, azurerm_public_ip.host[*].ip_address)
}

output "shell_commands" {
  description = "Run a command on each machine through Azure Run Command (no SSH port or key needed); append --scripts '<command>'."
  value = merge(
    { for h in azurerm_linux_virtual_machine.host : h.name => "az vm run-command invoke -g ${local.rg.name} -n ${h.name} --command-id RunShellScript" },
    local.stack ? { stack = "az vm run-command invoke -g ${local.rg.name} -n ${azurerm_linux_virtual_machine.stack[0].name} --command-id RunShellScript" } : {},
  )
}

output "archive" {
  description = "compute-control's archive (computeControl.archive); with existing_control, give compute-control AZURE_STORAGE_ACCOUNT_NAME = archive_storage_account and an identity with Storage Blob Data Contributor on archive_container_id."
  value       = local.archive
}

output "archive_storage_account" {
  value = azurerm_storage_account.main.name
}

output "archive_container_id" {
  description = "Grant a compute-control elsewhere (its workload identity) Storage Blob Data Contributor here."
  value       = azurerm_storage_container.archive.id
}

output "key_vault" {
  value = azurerm_key_vault.main.name
}

output "host_certificate_secrets" {
  description = "Each host's first-certificate secret in key_vault. With existing_control, put {ca, key, cert} JSON in each (README)."
  value       = { for name, s in azurerm_key_vault_secret.host : name => s.name }
}

output "progress" {
  description = "Where each machine logs its install."
  value       = "Opengeni VM: /var/log/opengeni-stack-init.log; hosts: /var/log/compute-host-init.log; both: /var/log/opengeni-sync.log"
}
