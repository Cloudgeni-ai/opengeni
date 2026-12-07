# Opengeni on plain EC2 machines (platform = "vm"):
# - the stack (stack.tf): one instance running k3s with the chart's
#   single-node profile and compute-control, behind Caddy with Let's
#   Encrypt certificates;
# - compute hosts (this file): instances with nested virtualization running
#   the compute host agent (Firecracker sandboxes), archiving to S3.
# With existing_control there is no stack: the hosts join a compute-control
# that runs elsewhere (for example in EKS through the Helm chart).
# Each host's first certificate reaches it through a Secrets Manager secret
# only that host can read, filled by the stack (or by the operator with
# existing_control); no private key passes through Terraform state.

data "aws_availability_zones" "available" {
  state = "available"

  filter {
    name   = "opt-in-status"
    values = ["opt-in-not-required"]
  }
}

data "aws_ec2_instance_type_offerings" "host" {
  location_type = "availability-zone"

  filter {
    name   = "instance-type"
    values = [var.host_instance_type]
  }
}

data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }
}

locals {
  stack      = var.existing_control == null
  fixed      = { region = var.region, vpc_cidr = var.vpc_cidr, name_prefix = var.name_prefix, hosts_only = !local.stack, host_state_disk_gb = var.host_state_disk_gb }
  zone       = try(sort(tolist(setintersection(data.aws_availability_zones.available.names, data.aws_ec2_instance_type_offerings.host.locations)))[0], null)
  stack_ip   = cidrhost(aws_subnet.main.cidr_block, 10)
  hosts_port = 30843
  host_names = [for i in range(var.host_count) : "${var.name_prefix}-host-${i + 1}"]
  bundle_key = "bundles/${basename(var.host_bundle.path)}"
  ami        = var.ami_id != "" ? var.ami_id : data.aws_ami.ubuntu.id
  key_name   = var.ssh_public_key == "" ? null : aws_key_pair.main[0].key_name
  # The hosts connect here; compute-control dials them back on 7443.
  control_url = local.stack ? "https://${local.stack_ip}:${local.hosts_port}" : var.existing_control.url
}

# Network: one public subnet; every machine has its own public address.
# Settings fixed at the first apply: a new region, VPC range or name prefix
# would replace the network or the bucket the machines sync from, and with
# them the stack machine and its data; setting existing_control would delete
# the stack; a new host disk size would not reach existing hosts.
resource "terraform_data" "fixed" {
  input = local.fixed

  lifecycle {
    ignore_changes = [input]
    postcondition {
      condition     = jsonencode(self.output) == jsonencode(local.fixed)
      error_message = "These settings are fixed after the first apply: ${jsonencode(self.output)}. Changing one would replace the stack machine and lose its data, or would not reach existing hosts. To change one, set the old values back, terraform destroy, then apply with the new ones."
    }
  }
}

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  tags                 = { Name = var.name_prefix }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
  tags   = { Name = var.name_prefix }
}

resource "aws_subnet" "main" {
  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, 0)
  availability_zone = local.zone
  tags              = { Name = var.name_prefix }

  lifecycle {
    precondition {
      condition     = local.zone != null
      error_message = "No zone of ${var.region} offers ${var.host_instance_type}; pick another region or host type."
    }
    # The zone is chosen at the first apply and kept: a new zone would
    # replace the subnet and with it the stack machine and its data.
    ignore_changes = [availability_zone]
  }
}

resource "aws_route_table" "main" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
}

resource "aws_route_table_association" "main" {
  subnet_id      = aws_subnet.main.id
  route_table_id = aws_route_table.main.id
}

# Hosts get fixed addresses: sandboxes reach Opengeni's public names (files,
# relay) from them, and Opengeni admits exactly these.
resource "aws_eip" "host" {
  count  = var.host_count
  domain = "vpc"
  tags   = { Name = local.host_names[count.index] }
}

resource "aws_security_group" "host" {
  name        = "${var.name_prefix}-host"
  description = "Opengeni compute hosts"
  vpc_id      = aws_vpc.main.id
}

resource "aws_vpc_security_group_egress_rule" "host" {
  security_group_id = aws_security_group.host.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# compute-control outside this VPC dials each host's public address.
resource "aws_vpc_security_group_ingress_rule" "host_from_control" {
  for_each          = toset(local.stack ? [] : var.existing_control.dial_cidrs)
  security_group_id = aws_security_group.host.id
  ip_protocol       = "tcp"
  from_port         = 7443
  to_port           = 7443
  cidr_ipv4         = each.value
}

resource "aws_vpc_security_group_ingress_rule" "ssh" {
  for_each          = var.ssh_public_key == "" ? {} : { for pair in setproduct(local.stack ? ["stack", "host"] : ["host"], var.allowed_cidrs) : "${pair[0]}-${pair[1]}" => pair }
  security_group_id = each.value[0] == "stack" ? aws_security_group.stack[0].id : aws_security_group.host.id
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
  cidr_ipv4         = each.value[1]
}

resource "aws_key_pair" "main" {
  count      = var.ssh_public_key == "" ? 0 : 1
  key_name   = var.name_prefix
  public_key = var.ssh_public_key
}

# The archive (sandbox checkpoints) and the host bundle.
resource "aws_s3_bucket" "main" {
  bucket_prefix = "${var.name_prefix}-compute-"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "main" {
  bucket                  = aws_s3_bucket.main.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "main" {
  bucket = aws_s3_bucket.main.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_object" "bundle" {
  bucket = aws_s3_bucket.main.id
  key    = local.bundle_key
  source = var.host_bundle.path
  etag   = filemd5(var.host_bundle.path)
}

# One secret per host for its first certificate and key; only that host
# reads it.
resource "aws_secretsmanager_secret" "host" {
  count                   = var.host_count
  name_prefix             = "${local.host_names[count.index]}-certificate-"
  recovery_window_in_days = 0
}

data "aws_iam_policy_document" "ec2" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

# compute-control reads stored copies' pointers and its sweep deletes; the
# hosts write them. The same grant serves a compute-control elsewhere
# (output control_archive_policy).
locals {
  archive_statements = [
    { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource = ["${aws_s3_bucket.main.arn}/fleet/*"] },
    { Effect = "Allow", Action = ["s3:ListBucket"], Resource = [aws_s3_bucket.main.arn] },
  ]
  # A shell through Session Manager with no SSH port or key (output
  # shell_commands): only what a session needs, not the managed policy's
  # Parameter Store reads (the stack's pods reach its role).
  session_statement = {
    Sid      = "SessionManager"
    Effect   = "Allow"
    Action   = ["ssm:UpdateInstanceInformation", "ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel", "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel"]
    Resource = ["*"]
  }
}

# A role per host, so a host can read only its own certificate secret.
resource "aws_iam_role" "host" {
  count              = var.host_count
  name_prefix        = "${local.host_names[count.index]}-"
  assume_role_policy = data.aws_iam_policy_document.ec2.json
}

resource "aws_iam_role_policy" "host" {
  count = var.host_count
  role  = aws_iam_role.host[count.index].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.archive_statements, [local.session_statement], [
      { Effect = "Allow", Action = ["s3:GetObject"], Resource = ["${aws_s3_bucket.main.arn}/${local.bundle_key}"] },
      { Effect = "Allow", Action = ["s3:GetObject"], Resource = ["${aws_s3_bucket.main.arn}/hosts/${local.host_names[count.index]}.env", "${aws_s3_bucket.main.arn}/hosts/host-init.sh"] },
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [aws_secretsmanager_secret.host[count.index].arn] },
    ])
  })
}

# Each host's settings and the install script, fetched by the host's sync
# timer: a new bundle or setting is installed in place (sandboxes keep
# running), never by replacing the host.
resource "aws_s3_object" "host_env" {
  count  = var.host_count
  bucket = aws_s3_bucket.main.id
  key    = "hosts/${local.host_names[count.index]}.env"
  content = templatefile("${path.module}/host-env.tftpl", {
    region        = var.region
    bucket        = aws_s3_bucket.main.id
    bundle_key    = local.bundle_key
    bundle_sha256 = var.host_bundle.sha256
    name          = local.host_names[count.index]
    secret        = aws_secretsmanager_secret.host[count.index].arn
    control_url   = local.control_url
    public_ip     = aws_eip.host[count.index].public_ip
    # Behind the stack, the agent link is reached at the stack's private
    # address and compute-control dials the private one.
    advertise  = local.stack ? "private" : "public"
    stack_ip   = local.stack ? local.stack_ip : ""
    app_host   = local.stack ? "opengeni.${local.domain}" : ""
    base_image = var.images.host_base
    huge_pct   = var.huge_pages_percent
  })
}

resource "aws_s3_object" "host_init" {
  bucket = aws_s3_bucket.main.id
  key    = "hosts/host-init.sh"
  source = "${path.module}/host-init.sh"
  etag   = filemd5("${path.module}/host-init.sh")
}

resource "aws_iam_instance_profile" "host" {
  count       = var.host_count
  name_prefix = "${local.host_names[count.index]}-"
  role        = aws_iam_role.host[count.index].name
}

resource "aws_instance" "host" {
  count                  = var.host_count
  ami                    = local.ami
  instance_type          = var.host_instance_type
  subnet_id              = aws_subnet.main.id
  vpc_security_group_ids = [aws_security_group.host.id]
  iam_instance_profile   = aws_iam_instance_profile.host[count.index].name
  key_name               = local.key_name

  # Metal types run KVM directly and take no nested-virtualization option.
  dynamic "cpu_options" {
    for_each = strcontains(var.host_instance_type, ".metal") ? [] : [1]
    content {
      nested_virtualization = "enabled"
    }
  }

  root_block_device {
    volume_size = 30
    volume_type = "gp3"
    encrypted   = true
  }

  ebs_block_device {
    device_name = "/dev/sdf"
    volume_size = var.host_state_disk_gb
    volume_type = "gp3"
    encrypted   = true
  }

  # Hop limit 1: only the host itself, never a guest behind it, gets a token.
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    http_protocol_ipv6          = "disabled"
  }

  # A small, stable bootstrap: it installs the sync timer, which fetches
  # this host's settings and host-init.sh from the bucket and applies them.
  user_data_base64 = base64gzip(join("\n", [
    "#!/bin/bash",
    "export REGION='${var.region}' BUCKET='${aws_s3_bucket.main.id}' CONFIG='hosts/${local.host_names[count.index]}.env hosts/host-init.sh'",
    file("${path.module}/sync.sh"),
  ]))

  tags = { Name = local.host_names[count.index] }

  lifecycle {
    # Upgrades reach the host through the bucket, in place.
    ignore_changes = [ami, user_data_base64, key_name]
    precondition {
      condition     = contains(data.aws_ec2_instance_type_offerings.host.locations, aws_subnet.main.availability_zone)
      error_message = "${var.host_instance_type} is not offered in ${aws_subnet.main.availability_zone}, the zone this deployment lives in; pick a host type offered there."
    }
  }

  depends_on = [aws_route_table_association.main, aws_s3_object.bundle, aws_s3_object.host_env, aws_s3_object.host_init]
}

resource "aws_eip_association" "host" {
  count         = var.host_count
  instance_id   = aws_instance.host[count.index].id
  allocation_id = aws_eip.host[count.index].id
}
