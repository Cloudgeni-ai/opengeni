# The Opengeni machine: k3s with the chart's single-node profile and
# compute-control. It makes the hosts' authority itself (its key never
# leaves this machine) and issues each host's first certificate with
# `compute-control issue-host-certificate`. Absent with existing_control.

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

locals {
  stack_count    = local.stack ? 1 : 0
  domain         = !local.stack ? "" : var.domain != "" ? var.domain : "${replace(aws_eip.stack[0].public_ip, ".", "-")}.sslip.io"
  admin_cidrs    = !local.stack ? [] : concat(var.allowed_cidrs, [var.vpc_cidr, "${aws_eip.stack[0].public_ip}/32"], [for ip in aws_eip.host : "${ip.public_ip}/32"])
  bedrock_region = var.bedrock == null ? "" : coalesce(var.bedrock.region, var.region)
  # Opengeni's Bedrock provider serves Claude; resources widens or narrows it.
  bedrock_resources = var.bedrock == null ? [] : var.bedrock.resources != null ? var.bedrock.resources : [
    "arn:${data.aws_partition.current.partition}:bedrock:*::foundation-model/anthropic.claude-*",
    "arn:${data.aws_partition.current.partition}:bedrock:*:${data.aws_caller_identity.current.account_id}:inference-profile/*anthropic.claude-*",
    "arn:${data.aws_partition.current.partition}:bedrock:*:${data.aws_caller_identity.current.account_id}:application-inference-profile/*",
  ]
}

resource "aws_eip" "stack" {
  count  = local.stack_count
  domain = "vpc"
  tags   = { Name = "${var.name_prefix}-stack" }
}

resource "aws_security_group" "stack" {
  count       = local.stack_count
  name        = "${var.name_prefix}-stack"
  description = "Opengeni stack"
  vpc_id      = aws_vpc.main.id
}

resource "aws_vpc_security_group_egress_rule" "stack" {
  count             = local.stack_count
  security_group_id = aws_security_group.stack[0].id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# Let's Encrypt's HTTP challenge; Caddy redirects everything else to HTTPS.
resource "aws_vpc_security_group_ingress_rule" "stack_acme" {
  count             = local.stack_count
  security_group_id = aws_security_group.stack[0].id
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "stack_https" {
  for_each          = toset(local.stack ? var.allowed_cidrs : [])
  security_group_id = aws_security_group.stack[0].id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = each.value
}

# Sandboxes reach the stack's public names (files, relay) from their host's
# address.
resource "aws_vpc_security_group_ingress_rule" "stack_https_from_host_addresses" {
  count             = local.stack ? var.host_count : 0
  security_group_id = aws_security_group.stack[0].id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "${aws_eip.host[count.index].public_ip}/32"
}

# Hosts reach the agent link (443, by the stack's private address) and
# compute-control's hosts port.
resource "aws_vpc_security_group_ingress_rule" "stack_from_hosts" {
  for_each                     = local.stack ? { https = 443, control = local.hosts_port } : {}
  security_group_id            = aws_security_group.stack[0].id
  ip_protocol                  = "tcp"
  from_port                    = each.value
  to_port                      = each.value
  referenced_security_group_id = aws_security_group.host.id
}

# compute-control dials the host agent.
resource "aws_vpc_security_group_ingress_rule" "host_from_stack" {
  count                        = local.stack_count
  security_group_id            = aws_security_group.host.id
  ip_protocol                  = "tcp"
  from_port                    = 7443
  to_port                      = 7443
  referenced_security_group_id = aws_security_group.stack[0].id
}

resource "aws_secretsmanager_secret" "model" {
  count                   = local.stack && var.model != null ? 1 : 0
  name_prefix             = "${var.name_prefix}-model-"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "model" {
  count     = length(aws_secretsmanager_secret.model)
  secret_id = aws_secretsmanager_secret.model[0].id
  # Write-only: the key never lands in Terraform state.
  secret_string_wo         = var.model.api_key
  secret_string_wo_version = parseint(substr(sha256(var.model.api_key), 0, 8), 16)
}

# The deployment access key (OPENGENI_ACCESS_KEY): the stack generates it on
# first install and keeps it here, so the operator can read it and a re-run
# keeps it. Without it, code in a sandbox (whose traffic leaves from a host
# address the stack admits) would reach the API as the local admin.
resource "aws_secretsmanager_secret" "access_key" {
  count                   = local.stack_count
  name_prefix             = "${var.name_prefix}-access-key-"
  recovery_window_in_days = 0
}

# The stack's configuration and install script, fetched by the stack's sync
# timer: changing them re-runs the install in place, never replacing the
# machine (its disk holds Postgres, Temporal, Garage and the hosts' authority).
resource "aws_s3_object" "stack_env" {
  count  = local.stack_count
  bucket = aws_s3_bucket.main.id
  key    = "stack/stack.env"
  content = templatefile("${path.module}/stack-env.tftpl", {
    region        = var.region
    bucket        = aws_s3_bucket.main.id
    domain        = local.domain
    stack_ip      = local.stack_ip
    hosts_port    = local.hosts_port
    admin_cidrs   = join(" ", local.admin_cidrs)
    opengeni_ref  = var.opengeni_ref
    images        = var.images
    host_secrets  = join(" ", [for i, name in local.host_names : "${name}=${aws_secretsmanager_secret.host[i].arn}"])
    access_secret = aws_secretsmanager_secret.access_key[0].arn
    model_secret  = var.model == null ? "" : aws_secretsmanager_secret.model[0].arn
    # A new key version changes this file, so the stack applies it.
    model_version  = var.model == null ? "" : aws_secretsmanager_secret_version.model[0].version_id
    model_url      = nonsensitive(var.model == null ? "" : var.model.base_url)
    model_name     = nonsensitive(var.model == null ? "" : var.model.name)
    bedrock_region = local.bedrock_region
    bedrock_model  = var.bedrock == null ? "" : var.bedrock.default_model
    bedrock_models = var.bedrock == null ? "" : join(",", var.bedrock.models)
    agent_roles    = length(var.agent_role_arns) > 0 ? "true" : ""
  })
}

resource "aws_s3_object" "stack_init" {
  count  = local.stack_count
  bucket = aws_s3_bucket.main.id
  key    = "stack/stack-init.sh"
  source = "${path.module}/stack-init.sh"
  etag   = filemd5("${path.module}/stack-init.sh")
}

resource "aws_iam_role" "stack" {
  count              = local.stack_count
  name_prefix        = "${var.name_prefix}-stack-"
  assume_role_policy = data.aws_iam_policy_document.ec2.json
}

resource "aws_iam_role_policy_attachment" "stack_ssm" {
  count      = local.stack_count
  role       = aws_iam_role.stack[0].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "stack" {
  count = local.stack_count
  role  = aws_iam_role.stack[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      local.archive_statements,
      [{ Sid = "StackConfig", Effect = "Allow", Action = ["s3:GetObject"], Resource = ["${aws_s3_bucket.main.arn}/stack/*"] }],
      [{ Sid = "HostCertificates", Effect = "Allow", Action = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"], Resource = aws_secretsmanager_secret.host[*].arn }],
      [{ Sid = "AccessKey", Effect = "Allow", Action = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"], Resource = aws_secretsmanager_secret.access_key[*].arn }],
      [for s in aws_secretsmanager_secret.model : { Sid = "Model", Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [s.arn] }],
      # Claude on Bedrock with this role (the app's pods reach it through
      # IMDSv2, hop limit 2). Converse and ConverseStream use these two actions.
      var.bedrock == null ? [] : [
        { Sid = "BedrockInvoke", Effect = "Allow", Action = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"], Resource = local.bedrock_resources },
        { Sid = "BedrockDiscovery", Effect = "Allow", Action = ["bedrock:ListInferenceProfiles", "bedrock:ListFoundationModels"], Resource = ["*"] },
      ],
      # Workspace AWS IAM roles: the worker assumes exactly these.
      length(var.agent_role_arns) == 0 ? [] : [
        { Sid = "AgentRoles", Effect = "Allow", Action = ["sts:AssumeRole"], Resource = var.agent_role_arns },
      ],
    )
  })
}

resource "aws_iam_instance_profile" "stack" {
  count       = local.stack_count
  name_prefix = "${var.name_prefix}-stack-"
  role        = aws_iam_role.stack[0].name
}

resource "aws_instance" "stack" {
  count                  = local.stack_count
  ami                    = local.ami
  instance_type          = var.stack_instance_type
  subnet_id              = aws_subnet.main.id
  private_ip             = local.stack_ip
  vpc_security_group_ids = [aws_security_group.stack[0].id]
  iam_instance_profile   = aws_iam_instance_profile.stack[0].name
  key_name               = local.key_name

  root_block_device {
    volume_size = var.stack_disk_gb
    volume_type = "gp3"
    encrypted   = true
  }

  # Pods (api, worker, compute-control) reach the instance role through one
  # more hop; AWS recommends hop limit 2 for containers with IMDSv2.
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  # A small, stable bootstrap: it installs the sync timer, which fetches
  # stack/stack.env and stack/stack-init.sh from the bucket and applies them.
  user_data_base64 = base64gzip(join("\n", [
    "#!/bin/bash",
    "export REGION='${var.region}' BUCKET='${aws_s3_bucket.main.id}' CONFIG='stack/stack.env stack/stack-init.sh'",
    file("${path.module}/sync.sh"),
  ]))

  tags = { Name = "${var.name_prefix}-stack" }

  lifecycle {
    # Never replace the stack (its disk holds the data): configuration
    # reaches it through the bucket; a new SSH key applies to new machines.
    ignore_changes = [ami, user_data_base64, key_name]

    precondition {
      condition     = var.opengeni_ref != "" && var.images.opengeni_tag != "" && var.images.compute_control_tag != "" && var.images.sandbox != "" && var.images.desktop != ""
      error_message = "The stack needs opengeni_ref and every image (opengeni_tag, compute_control_tag, sandbox, desktop)."
    }
    precondition {
      condition     = var.model == null || var.bedrock == null
      error_message = "Set model or bedrock, not both."
    }
  }

  depends_on = [aws_route_table_association.main, aws_s3_object.stack_env, aws_s3_object.stack_init]
}

resource "aws_eip_association" "stack" {
  count         = local.stack_count
  instance_id   = aws_instance.stack[0].id
  allocation_id = aws_eip.stack[0].id
}
