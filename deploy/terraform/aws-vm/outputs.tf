output "url" {
  description = "Opengeni, once the stack finished installing (about 10 minutes after apply)."
  value       = "https://opengeni.${local.domain}"
}

output "stack_public_ip" {
  value = aws_eip.stack.public_ip
}

output "host_names" {
  value = local.host_names
}

output "host_public_ips" {
  value = aws_eip.host[*].public_ip
}

output "archive" {
  value = "s3://${aws_s3_bucket.main.id}/fleet"
}

output "progress" {
  description = "Where each machine logs its install."
  value       = "stack: /var/log/opengeni-stack-init.log; hosts: /var/log/compute-host-init.log"
}
