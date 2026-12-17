# The Opengeni machine: k3s with the chart's single-node profile and
# compute-control. It makes the hosts' authority itself (its key never
# leaves this machine) and issues each host's first certificate with
# `compute-control issue-host-certificate`. With opengeni_vm_runs_sandboxes
# it is a compute host too: nested virtualization, a state volume and the
# sandbox-host role next to its own. Absent with existing_control.

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

locals {
  stack_count = local.stack ? 1 : 0
  # Every host's first-certificate secret, which the stack fills.
  host_secrets   = merge(zipmap(local.host_names, aws_secretsmanager_secret.host[*].arn), local.vm_host == null ? {} : { (local.vm_host) = aws_secretsmanager_secret.vm_host[0].arn })
  domain         = !local.stack ? "" : var.domain != "" ? var.domain : "${replace(aws_eip.stack[0].public_ip, ".", "-")}.sslip.io"
  admin_cidrs    = !local.stack ? [] : concat(var.allowed_cidrs, [var.vpc_cidr, "${aws_eip.stack[0].public_ip}/32"], [for ip in aws_eip.host : "${ip.public_ip}/32"], [for ip in aws_eip.elastic : "${ip.public_ip}/32"])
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

# Everyone may fetch the organization identity documents; Caddy still
# refuses every other path from outside allowed_cidrs.
resource "aws_vpc_security_group_ingress_rule" "stack_https_public" {
  count             = local.stack && var.public_identity_documents ? 1 : 0
  security_group_id = aws_security_group.stack[0].id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

# Sandboxes reach the stack's public names (files, relay) from their host's
# address (the stack's own when it runs sandboxes).
resource "aws_vpc_security_group_ingress_rule" "stack_https_from_host_addresses" {
  count             = local.stack ? var.host_count : 0
  security_group_id = aws_security_group.stack[0].id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "${aws_eip.host[count.index].public_ip}/32"
}

resource "aws_vpc_security_group_ingress_rule" "stack_https_from_itself" {
  count             = local.vm_host == null ? 0 : 1
  security_group_id = aws_security_group.stack[0].id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "${aws_eip.stack[0].public_ip}/32"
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

resource "aws_secretsmanager_secret" "microsoft" {
  count                   = local.stack && var.microsoft_sign_in != null ? 1 : 0
  name_prefix             = "${var.name_prefix}-microsoft-"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "microsoft" {
  count     = length(aws_secretsmanager_secret.microsoft)
  secret_id = aws_secretsmanager_secret.microsoft[0].id
  # Write-only: the client secret never lands in Terraform state.
  secret_string_wo         = var.microsoft_sign_in.client_secret
  secret_string_wo_version = parseint(substr(sha256(var.microsoft_sign_in.client_secret), 0, 8), 16)
}

# The setup code that creating the first account (for admin_email) asks for:
# the stack generates it on first install and keeps it here, so the operator
# can read it and a re-run keeps it. Without it, code in a sandbox (whose
# traffic leaves from a host address the stack admits) could create the first
# account before the operator.
resource "aws_secretsmanager_secret" "setup_code" {
  count                   = local.stack_count
  name_prefix             = "${var.name_prefix}-setup-code-"
  recovery_window_in_days = 0
}

# The stack's configuration and install script, fetched by the stack's sync
# timer: changing them re-runs the install in place, never replacing the
# machine (its disk holds Postgres, Temporal, Garage and the hosts' authority).
resource "aws_s3_object" "stack_env" {
  count  = local.stack_count
  bucket = aws_s3_bucket.main.id
  key    = "stack/opengeni-vm.env"
  content = join("", [local.scaling_env, templatefile("${local.bootstrap}/templates/opengeni-vm.env.tftpl", {
    archive           = local.archive
    domain            = local.domain
    stack_ip          = local.stack_ip
    hosts_port        = local.hosts_port
    admin_cidrs       = join(" ", local.admin_cidrs)
    opengeni_ref      = var.opengeni_ref
    images            = var.images
    host_secrets      = join(" ", [for name, arn in local.host_secrets : "${name}=${arn}"])
    setup_code_secret = aws_secretsmanager_secret.setup_code[0].arn
    admin_email       = var.admin_email
    model_secret      = var.model == null ? "" : aws_secretsmanager_secret.model[0].arn
    # A new key changes this file, so the stack applies it. The write-only
    # version number is known at plan time; the new version's id is not,
    # which can fail the first apply after a key change (as on gcp-vm).
    model_version  = var.model == null ? "" : aws_secretsmanager_secret_version.model[0].secret_string_wo_version
    model_url      = nonsensitive(var.model == null ? "" : var.model.base_url)
    model_name     = nonsensitive(var.model == null ? "" : var.model.name)
    bedrock_region = local.bedrock_region
    bedrock_model  = var.bedrock == null ? "" : var.bedrock.default_model
    bedrock_models = var.bedrock == null ? "" : join(",", var.bedrock.models)
    app_config     = ""
    agent_roles    = length(var.agent_role_arns) > 0 ? "true" : ""
    # Sign-up by company domain and Sign in with Microsoft.
    allowed_email_domains = join(",", var.allowed_email_domains)
    microsoft_client_id   = nonsensitive(var.microsoft_sign_in == null ? "" : var.microsoft_sign_in.client_id)
    microsoft_tenant_id   = nonsensitive(var.microsoft_sign_in == null ? "" : var.microsoft_sign_in.tenant_id)
    microsoft_only        = nonsensitive(var.microsoft_sign_in == null ? "" : (var.microsoft_sign_in.only_microsoft_sign_up ? "true" : ""))
    microsoft_secret      = var.microsoft_sign_in == null ? "" : aws_secretsmanager_secret.microsoft[0].arn
    microsoft_version     = var.microsoft_sign_in == null ? "" : aws_secretsmanager_secret_version.microsoft[0].secret_string_wo_version
  })])
}

resource "aws_s3_object" "opengeni_vm_script" {
  count  = local.stack_count
  bucket = aws_s3_bucket.main.id
  key    = "bootstrap/opengeni-vm.sh"
  source = "${local.bootstrap}/opengeni-vm.sh"
  etag   = filemd5("${local.bootstrap}/opengeni-vm.sh")
}

# The stack machine's own host settings, when it runs sandboxes.
resource "aws_s3_object" "vm_host_env" {
  count   = local.vm_host == null ? 0 : 1
  bucket  = aws_s3_bucket.main.id
  key     = "hosts/${local.vm_host}.env"
  content = "${templatefile("${local.bootstrap}/templates/sandbox-host.env.tftpl", merge(local.host_env[local.vm_host], { secret = aws_secretsmanager_secret.vm_host[0].arn }))}${local.host_extra}"
}

resource "aws_iam_role" "stack" {
  count              = local.stack_count
  name_prefix        = "${var.name_prefix}-stack-"
  assume_role_policy = data.aws_iam_policy_document.ec2.json
}

resource "aws_iam_role_policy" "stack" {
  count = local.stack_count
  role  = aws_iam_role.stack[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      local.archive_statements,
      [local.session_statement],
      [{ Sid = "StackConfig", Effect = "Allow", Action = ["s3:GetObject"], Resource = concat(["${aws_s3_bucket.main.arn}/stack/*", "${aws_s3_bucket.main.arn}/bootstrap/opengeni-vm.sh"], local.runner_objects) }],
      length(local.host_secrets) == 0 ? [] : [{ Sid = "HostCertificates", Effect = "Allow", Action = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"], Resource = values(local.host_secrets) }],
      # Its own compute host: the bundle, its settings and script.
      local.vm_host == null ? [] : [{ Sid = "OwnHost", Effect = "Allow", Action = ["s3:GetObject"], Resource = ["${aws_s3_bucket.main.arn}/${local.bundle_key}", "${aws_s3_bucket.main.arn}/hosts/${local.vm_host}.env", "${aws_s3_bucket.main.arn}/bootstrap/sandbox-host.sh"] }],
      [{ Sid = "SetupCode", Effect = "Allow", Action = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"], Resource = aws_secretsmanager_secret.setup_code[*].arn }],
      [for s in aws_secretsmanager_secret.model : { Sid = "Model", Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [s.arn] }],
      [for s in aws_secretsmanager_secret.microsoft : { Sid = "Microsoft", Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [s.arn] }],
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
  # Its sandboxes never get a token: compute-host drops guest traffic to
  # link-local addresses (169.254.0.0/16) whatever the hop limit.
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
    http_protocol_ipv6          = "disabled"
  }

  # Its own compute host: nested virtualization and a state volume.
  dynamic "cpu_options" {
    for_each = local.vm_host != null && !strcontains(var.stack_instance_type, ".metal") ? [1] : []
    content {
      nested_virtualization = "enabled"
    }
  }

  dynamic "ebs_block_device" {
    for_each = local.vm_host == null ? [] : [1]
    content {
      device_name = "/dev/sdf"
      volume_size = var.host_state_disk_gb
      volume_type = "gp3"
      encrypted   = true
    }
  }

  # A small, stable bootstrap: it installs the sync timer, which fetches the
  # stack's settings and opengeni-vm.sh (and its own host's, when it runs
  # sandboxes) from the bucket and applies them.
  user_data_base64 = base64gzip(local.user_data["stack"])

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
    precondition {
      condition     = var.opengeni_vm_runs_sandboxes || var.host_count > 0 || var.host_scaling != null
      error_message = "Sandboxes need somewhere to run: set host_count to at least 1, or opengeni_vm_runs_sandboxes = true for one machine."
    }
  }

  depends_on = [aws_route_table_association.main, aws_s3_object.stack_env, aws_s3_object.opengeni_vm_script, aws_s3_object.vm_host_env, aws_s3_object.sandbox_host_script, aws_s3_object.bundle, aws_s3_object.runner]
}

resource "aws_eip_association" "stack" {
  count         = local.stack_count
  instance_id   = aws_instance.stack[0].id
  allocation_id = aws_eip.stack[0].id
}
