output "url" {
  description = "Opengeni, once the stack finished installing (about 4 minutes after apply)."
  value       = "https://opengeni.${local.domain}"
}

output "stack_public_ip" {
  value = google_compute_address.stack.address
}

output "stack_service_account" {
  description = "The stack machine's service account."
  value       = google_service_account.stack.email
}

output "access_key_command" {
  description = "Without admin_email: prints the access key the web app and API ask for (x-opengeni-access-key)."
  value       = var.admin_email == "" ? "gcloud secrets versions access latest --project ${var.project} --secret ${google_secret_manager_secret.access_key.secret_id}" : null
}

output "setup_code_command" {
  description = "With admin_email: prints the setup code that creating the first account (for admin_email) asks for."
  value       = var.admin_email != "" ? "gcloud secrets versions access latest --project ${var.project} --secret ${google_secret_manager_secret.access_key.secret_id}" : null
}

output "host_names" {
  description = "Every compute host: the separate hosts, then the stack machine's own (<prefix>-vm) when it runs sandboxes."
  value       = concat(local.host_names, compact([local.vm_host]))
}

output "shell_commands" {
  description = "A shell on each machine through Identity-Aware Proxy and OS Login (needs roles/iap.tunnelResourceAccessor, roles/compute.osAdminLogin, and roles/iam.serviceAccountUser on the machines' service accounts); no public SSH port."
  value = merge(
    { for h in google_compute_instance.host : h.name => "gcloud compute ssh ${h.name} --project ${var.project} --zone ${local.zone} --tunnel-through-iap" },
    { stack = "gcloud compute ssh ${google_compute_instance.stack.name} --project ${var.project} --zone ${local.zone} --tunnel-through-iap" },
  )
}

output "host_public_ips" {
  value = google_compute_address.host[*].address
}

output "progress" {
  description = "Where each machine logs its install."
  value       = "sync: /var/log/opengeni-sync.log; Opengeni: /var/log/opengeni-stack-init.log; hosts: /var/log/compute-host-init.log"
}
