variable "host_scaling" {
  description = "Optional dedicated ASG. No fixed hosts; only compute-control owns capacity."
  type = object({
    hostMemoryMib      = number
    min                = number
    max                = number
    workingHours       = optional(string, "")
    shrinkAfterSeconds = optional(number, 1800)
    sparePerMille      = optional(number, 200)
    spareLargest       = optional(number, 2)
    bootWithinSeconds  = optional(number, 600)
    shrinkToTarget     = optional(bool, true)
  })
  default = null
  validation {
    condition     = var.host_scaling == null ? true : (var.existing_control == null && !var.opengeni_vm_runs_sandboxes && var.host_count == 0 && var.host_scaling.hostMemoryMib > 0 && var.host_scaling.min >= 0 && var.host_scaling.max >= max(1, var.host_scaling.min))
    error_message = "host_scaling needs the stack, host_count=0, no shared host, positive hostMemoryMib and a valid min/max."
  }
}
locals {
  scaling_env = var.host_scaling == null ? "" : "export HOST_SCALING='${base64encode(jsonencode({ awsGroup = module.elastic[0].group, scaling = var.host_scaling }))}'\n"
}
module "elastic" {
  count             = var.host_scaling == null ? 0 : 1
  source            = "../aws-compute"
  name              = "${var.name_prefix}-hosts"
  region            = var.region
  account_id        = split(":", aws_iam_role.stack[0].arn)[4]
  subnet_ids        = [aws_subnet.main.id]
  security_group_id = aws_security_group.host.id
  ami               = local.ami
  instance_type     = var.host_instance_type
  state_disk_gb     = var.host_state_disk_gb
  control_url       = local.control_url
  control_role_name = aws_iam_role.stack[0].name
  bucket            = aws_s3_bucket.main.id
  bundle_key        = local.bundle_key
  bundle_sha256     = var.host_bundle.sha256
  base_image        = var.images.host_base
  public_egress_ip  = true
  stack_ip          = local.stack_ip
  app_host          = "opengeni.${local.domain}"
  host_args         = var.host_args
  max_hosts         = var.host_scaling.max
  depends_on        = [aws_s3_object.bundle, aws_route_table_association.main]
}
