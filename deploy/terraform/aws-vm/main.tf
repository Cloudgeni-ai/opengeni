# Opengeni on two kinds of plain EC2 machines (platform = "vm"):
# - the stack: one instance running k3s with the chart's single-node profile
#   and compute-control, behind Caddy with Let's Encrypt certificates;
# - compute hosts: instances with nested virtualization running the compute
#   host agent (Firecracker sandboxes), archiving to S3.
# The stack makes the hosts' authority itself and issues each host's first
# certificate with `compute-control issue-host-certificate`, handing it over
# in a Secrets Manager secret only that host can read; no private key passes
# through Terraform state.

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
  zone        = sort(tolist(setintersection(data.aws_availability_zones.available.names, data.aws_ec2_instance_type_offerings.host.locations)))[0]
  stack_ip    = cidrhost(aws_subnet.main.cidr_block, 10)
  hosts_port  = 30843
  host_names  = [for i in range(var.host_count) : "${var.name_prefix}-host-${i + 1}"]
  domain      = var.domain != "" ? var.domain : "${replace(aws_eip.stack.public_ip, ".", "-")}.sslip.io"
  bundle_key  = "bundles/${basename(var.host_bundle.path)}"
  ami         = var.ami_id != "" ? var.ami_id : data.aws_ami.ubuntu.id
  key_name    = var.ssh_public_key == "" ? null : aws_key_pair.main[0].key_name
  admin_cidrs = concat(var.allowed_cidrs, [var.vpc_cidr, "${aws_eip.stack.public_ip}/32"], [for ip in aws_eip.host : "${ip.public_ip}/32"])
}

# Network: one public subnet; both machines have their own public address.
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

resource "aws_eip" "stack" {
  domain = "vpc"
  tags   = { Name = "${var.name_prefix}-stack" }
}

# Hosts get fixed addresses too: sandboxes reach the stack's public names
# (files, relay) from them, and the stack admits exactly these.
resource "aws_eip" "host" {
  count  = var.host_count
  domain = "vpc"
  tags   = { Name = local.host_names[count.index] }
}

resource "aws_security_group" "stack" {
  name        = "${var.name_prefix}-stack"
  description = "Opengeni stack"
  vpc_id      = aws_vpc.main.id
}

resource "aws_security_group" "host" {
  name        = "${var.name_prefix}-host"
  description = "Opengeni compute hosts"
  vpc_id      = aws_vpc.main.id
}

resource "aws_vpc_security_group_egress_rule" "all" {
  for_each          = { stack = aws_security_group.stack.id, host = aws_security_group.host.id }
  security_group_id = each.value
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# Let's Encrypt's HTTP challenge; Caddy redirects everything else to HTTPS.
resource "aws_vpc_security_group_ingress_rule" "stack_acme" {
  security_group_id = aws_security_group.stack.id
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "stack_https" {
  for_each          = toset(var.allowed_cidrs)
  security_group_id = aws_security_group.stack.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = each.value
}

# Sandboxes reach the stack's public names (files, relay) from their host's
# address.
resource "aws_vpc_security_group_ingress_rule" "stack_https_from_host_addresses" {
  count             = var.host_count
  security_group_id = aws_security_group.stack.id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "${aws_eip.host[count.index].public_ip}/32"
}

# Hosts reach the agent link (443, by the stack's private address) and
# compute-control's hosts port.
resource "aws_vpc_security_group_ingress_rule" "stack_from_hosts" {
  for_each                     = { https = 443, control = local.hosts_port }
  security_group_id            = aws_security_group.stack.id
  ip_protocol                  = "tcp"
  from_port                    = each.value
  to_port                      = each.value
  referenced_security_group_id = aws_security_group.host.id
}

# compute-control dials the host agent.
resource "aws_vpc_security_group_ingress_rule" "host_from_stack" {
  security_group_id            = aws_security_group.host.id
  ip_protocol                  = "tcp"
  from_port                    = 7443
  to_port                      = 7443
  referenced_security_group_id = aws_security_group.stack.id
}

resource "aws_vpc_security_group_ingress_rule" "ssh" {
  for_each          = var.ssh_public_key == "" ? {} : { for pair in setproduct(["stack", "host"], var.allowed_cidrs) : "${pair[0]}-${pair[1]}" => pair }
  security_group_id = each.value[0] == "stack" ? aws_security_group.stack.id : aws_security_group.host.id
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

# One secret per host, filled by the stack with the host's first
# certificate and key; only that host reads it.
resource "aws_secretsmanager_secret" "host" {
  count                   = var.host_count
  name_prefix             = "${local.host_names[count.index]}-certificate-"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret" "model" {
  count                   = var.model == null ? 0 : 1
  name_prefix             = "${var.name_prefix}-model-"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "model" {
  count         = var.model == null ? 0 : 1
  secret_id     = aws_secretsmanager_secret.model[0].id
  secret_string = var.model.api_key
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

resource "aws_iam_role" "stack" {
  name_prefix        = "${var.name_prefix}-stack-"
  assume_role_policy = data.aws_iam_policy_document.ec2.json
}

# A role per host, so a host can read only its own certificate secret.
resource "aws_iam_role" "host" {
  count              = var.host_count
  name_prefix        = "${local.host_names[count.index]}-"
  assume_role_policy = data.aws_iam_policy_document.ec2.json
}

data "aws_iam_policy_document" "stack" {
  # compute-control reads stored copies' pointers and its sweep deletes.
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.main.arn}/fleet/*"]
  }
  statement {
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.main.arn]
  }
  statement {
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
    resources = aws_secretsmanager_secret.host[*].arn
  }
  dynamic "statement" {
    for_each = aws_secretsmanager_secret.model
    content {
      actions   = ["secretsmanager:GetSecretValue"]
      resources = [statement.value.arn]
    }
  }
}

resource "aws_iam_role_policy" "stack" {
  role   = aws_iam_role.stack.id
  policy = data.aws_iam_policy_document.stack.json
}

resource "aws_iam_role_policy" "host" {
  count = var.host_count
  role  = aws_iam_role.host[count.index].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource = ["${aws_s3_bucket.main.arn}/fleet/*"] },
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = [aws_s3_bucket.main.arn] },
      { Effect = "Allow", Action = ["s3:GetObject"], Resource = ["${aws_s3_bucket.main.arn}/${local.bundle_key}"] },
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [aws_secretsmanager_secret.host[count.index].arn] },
    ]
  })
}

resource "aws_iam_instance_profile" "stack" {
  name_prefix = "${var.name_prefix}-stack-"
  role        = aws_iam_role.stack.name
}

resource "aws_iam_instance_profile" "host" {
  count       = var.host_count
  name_prefix = "${local.host_names[count.index]}-"
  role        = aws_iam_role.host[count.index].name
}

resource "aws_instance" "stack" {
  ami                    = local.ami
  instance_type          = var.stack_instance_type
  subnet_id              = aws_subnet.main.id
  private_ip             = local.stack_ip
  vpc_security_group_ids = [aws_security_group.stack.id]
  iam_instance_profile   = aws_iam_instance_profile.stack.name
  key_name               = local.key_name

  root_block_device {
    volume_size = var.stack_disk_gb
    volume_type = "gp3"
    encrypted   = true
  }

  # Pods (compute-control) reach the instance role through one more hop.
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  user_data_base64 = base64gzip(join("\n", [
    "#!/bin/bash",
    templatefile("${path.module}/stack-env.tftpl", {
      region       = var.region
      bucket       = aws_s3_bucket.main.id
      domain       = local.domain
      stack_ip     = local.stack_ip
      hosts_port   = local.hosts_port
      admin_cidrs  = join(" ", local.admin_cidrs)
      opengeni_ref = var.opengeni_ref
      images       = var.images
      host_secrets = join(" ", [for i, name in local.host_names : "${name}=${aws_secretsmanager_secret.host[i].arn}"])
      model_secret = var.model == null ? "" : aws_secretsmanager_secret.model[0].arn
      model_url    = nonsensitive(var.model == null ? "" : var.model.base_url)
      model_name   = nonsensitive(var.model == null ? "" : var.model.name)
    }),
    file("${path.module}/stack-init.sh"),
  ]))
  user_data_replace_on_change = true

  tags = { Name = "${var.name_prefix}-stack" }

  lifecycle {
    ignore_changes = [ami]
  }

  depends_on = [aws_route_table_association.main]
}

resource "aws_eip_association" "stack" {
  instance_id   = aws_instance.stack.id
  allocation_id = aws_eip.stack.id
}

resource "aws_instance" "host" {
  count                  = var.host_count
  ami                    = local.ami
  instance_type          = var.host_instance_type
  subnet_id              = aws_subnet.main.id
  vpc_security_group_ids = [aws_security_group.host.id]
  iam_instance_profile   = aws_iam_instance_profile.host[count.index].name
  key_name               = local.key_name

  cpu_options {
    nested_virtualization = "enabled"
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

  user_data_base64 = base64gzip(join("\n", [
    "#!/bin/bash",
    templatefile("${path.module}/host-env.tftpl", {
      region        = var.region
      bucket        = aws_s3_bucket.main.id
      bundle_key    = local.bundle_key
      bundle_sha256 = var.host_bundle.sha256
      name          = local.host_names[count.index]
      secret        = aws_secretsmanager_secret.host[count.index].arn
      stack_ip      = local.stack_ip
      hosts_port    = local.hosts_port
      app_host      = "opengeni.${local.domain}"
      base_image    = var.images.host_base
      huge_pct      = var.huge_pages_percent
    }),
    file("${path.module}/host-init.sh"),
  ]))
  user_data_replace_on_change = true

  tags = { Name = local.host_names[count.index] }

  lifecycle {
    ignore_changes = [ami]
  }

  depends_on = [aws_route_table_association.main, aws_s3_object.bundle]
}

resource "aws_eip_association" "host" {
  count         = var.host_count
  instance_id   = aws_instance.host[count.index].id
  allocation_id = aws_eip.host[count.index].id
}
