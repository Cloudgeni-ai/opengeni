output "url" {
  description = "Opengeni, once the stack finished installing (about 10 minutes after apply). Null with existing_control."
  value       = local.stack ? "https://opengeni.${local.domain}" : null
}

output "stack_public_ip" {
  value = local.stack ? aws_eip.stack[0].public_ip : null
}

output "stack_role_arn" {
  description = "The stack's instance role: Bedrock calls and workspace AWS IAM roles use it; trust it in each agent role."
  value       = local.stack ? aws_iam_role.stack[0].arn : null
}

output "access_key_command" {
  description = "Without admin_email: prints the access key the web app and API ask for (x-opengeni-access-key)."
  value       = local.stack && var.admin_email == "" ? "aws secretsmanager get-secret-value --region ${var.region} --secret-id ${aws_secretsmanager_secret.access_key[0].arn} --query SecretString --output text" : null
}

output "setup_code_command" {
  description = "With admin_email: prints the setup code that creating the first account (for admin_email) asks for."
  value       = local.stack && var.admin_email != "" ? "aws secretsmanager get-secret-value --region ${var.region} --secret-id ${aws_secretsmanager_secret.access_key[0].arn} --query SecretString --output text" : null
}

output "host_names" {
  description = "Every compute host: the separate hosts, then the stack machine's own (<prefix>-vm) when it runs sandboxes."
  value       = concat(local.host_names, compact([local.vm_host]))
}

output "shell_commands" {
  description = "A shell on each machine through Session Manager (needs the aws CLI's Session Manager plugin); no SSH port or key."
  value = merge(
    { for i, h in aws_instance.host : local.host_names[i] => "aws ssm start-session --region ${var.region} --target ${h.id}" },
    local.stack ? { stack = "aws ssm start-session --region ${var.region} --target ${aws_instance.stack[0].id}" } : {},
  )
}

output "host_public_ips" {
  value = aws_eip.host[*].public_ip
}

output "archive" {
  description = "Set compute-control's archive (computeControl.archive) to this."
  value       = local.archive
}

output "host_certificate_secrets" {
  description = "Each host's first-certificate secret. With existing_control, put {ca, key, cert} JSON in each (README)."
  value       = local.host_secrets
}

output "control_archive_policy" {
  description = "IAM policy for a compute-control running elsewhere (its IRSA or Pod Identity role) to use the archive."
  value       = jsonencode({ Version = "2012-10-17", Statement = local.archive_statements })
}

output "progress" {
  description = "Where each machine logs its install."
  value       = "sync: /var/log/opengeni-sync.log; Opengeni: /var/log/opengeni-stack-init.log; hosts: /var/log/compute-host-init.log"
}
