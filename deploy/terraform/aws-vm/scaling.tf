variable "host_scaling" {
  description = "Optional dedicated ASG. No fixed hosts; only compute-control owns capacity."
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
  scaling_env = var.host_scaling == null ? "" : "export HOST_SCALING='${base64encode(jsonencode({ awsGroup = module.elastic[0].group, scaling = var.host_scaling }))}'\n"
}
module "elastic" {
  count             = var.host_scaling == null ? 0 : 1
  source            = "../aws-compute"
  name              = "${var.name_prefix}-hosts"
  region            = var.region
  account_id        = split(":", aws_iam_role.stack[0].arn)[4]
  subnet_ids        = [aws_subnet.elastic[0].id]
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
  stack_ip          = local.stack_ip
  app_host          = "opengeni.${local.domain}"
  host_args         = var.host_args
  max_hosts         = var.host_scaling.max
  depends_on        = [aws_s3_object.bundle, aws_route_table_association.elastic]
}

# Guests use the stack's public files and relay names. Admit one dedicated
# outbound address, never the whole region or arbitrary host public IPs.
resource "aws_subnet" "elastic" {
  count             = var.host_scaling == null ? 0 : 1
  vpc_id            = aws_vpc.main.id
  availability_zone = aws_subnet.main.availability_zone
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, 1)
}
resource "aws_eip" "elastic" {
  count  = var.host_scaling == null ? 0 : 1
  domain = "vpc"
}
resource "aws_nat_gateway" "elastic" {
  count         = var.host_scaling == null ? 0 : 1
  allocation_id = aws_eip.elastic[0].id
  subnet_id     = aws_subnet.main.id
  depends_on    = [aws_route_table_association.main]
}
resource "aws_route_table" "elastic" {
  count  = var.host_scaling == null ? 0 : 1
  vpc_id = aws_vpc.main.id
  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.elastic[0].id
  }
}
resource "aws_route_table_association" "elastic" {
  count          = var.host_scaling == null ? 0 : 1
  subnet_id      = aws_subnet.elastic[0].id
  route_table_id = aws_route_table.elastic[0].id
}
resource "aws_vpc_security_group_ingress_rule" "stack_from_elastic" {
  count             = var.host_scaling == null ? 0 : 1
  security_group_id = aws_security_group.stack[0].id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "${aws_eip.elastic[0].public_ip}/32"
}
