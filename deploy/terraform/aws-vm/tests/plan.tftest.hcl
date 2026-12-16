# Checks with a mocked provider: no AWS account needed.
#   terraform test
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["eu-west-1a", "eu-west-1b"] }
  }
  mock_data "aws_ec2_instance_type_offerings" {
    defaults = { locations = ["eu-west-1b"] }
  }
  mock_data "aws_ami" {
    defaults = { id = "ami-0123456789abcdef0" }
  }
  mock_resource "aws_eip" {
    defaults = { public_ip = "198.51.100.7" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
}

variables {
  region        = "eu-west-1"
  allowed_cidrs = ["203.0.113.10/32"]
  admin_email   = "admin@example.com"
  host_count    = 2
  host_bundle   = { path = "tests/plan.tftest.hcl", sha256 = "0000000000000000000000000000000000000000000000000000000000000000" }
  opengeni_ref  = "9c7a53250764babc178d31eb90f50c14f2d2bd73"
  images = {
    opengeni_tag        = "canary"
    compute_control_tag = "sha-test"
    sandbox             = "ghcr.io/cloudgeni-ai/opengeni-sandbox@sha256:00"
    desktop             = "ghcr.io/cloudgeni-ai/opengeni-desktop@sha256:00"
    host_base           = "docker.io/library/ubuntu:24.04@sha256:00"
  }
}

run "elastic_group_keeps_only_the_control_vm_fixed" {
  command = plan
  variables {
    host_count = 0
    host_scaling = {
      hostMemoryMib = 8192
      hostCpuMillis = 1500
      hostDiskMib   = 65536
      min           = 0
      max           = 3
      workingHours  = "Europe/Oslo Mon,Tue,Wed,Thu,Fri 08:00-17:00 1"
    }
  }
  assert {
    condition     = length(module.elastic) == 1 && length(aws_instance.host) == 0 && length(aws_instance.stack) == 1 && length(aws_secretsmanager_secret.host) == 0
    error_message = "only the control VM stays fixed; VM enrollment needs no shared certificate"
  }
  assert {
    condition     = length(aws_nat_gateway.elastic) == 1 && length(aws_vpc_security_group_ingress_rule.stack_from_elastic) == 1 && length(local.admin_cidrs) == length(var.allowed_cidrs) + 3 && aws_subnet.elastic[0].cidr_block != aws_subnet.main.cidr_block
    error_message = "elastic guests need their own NAT address admitted by both HTTPS and Caddy"
  }
}

run "hosts_get_nested_virtualization_and_locked_metadata" {
  command = plan

  assert {
    condition     = alltrue([for h in aws_instance.host : h.cpu_options[0].nested_virtualization == "enabled"])
    error_message = "every host must launch with nested virtualization"
  }
  assert {
    condition     = alltrue([for h in aws_instance.host : h.metadata_options[0].http_tokens == "required" && h.metadata_options[0].http_put_response_hop_limit == 1])
    error_message = "hosts must require IMDSv2 tokens with hop limit 1, so guests never get the host's role"
  }
  assert {
    condition     = aws_subnet.main.availability_zone == "eu-west-1b"
    error_message = "the subnet must be in a zone offering the host type"
  }
}

run "each_host_reads_only_its_own_certificate" {
  command = plan

  assert {
    condition     = length(aws_iam_role.host) == 2 && length(aws_iam_instance_profile.host) == 2
    error_message = "each host needs its own role"
  }
  assert {
    condition     = length(aws_secretsmanager_secret.host) == 2
    error_message = "each host needs its own certificate secret"
  }
}

run "refuses_open_access" {
  command = plan

  variables {
    allowed_cidrs = ["0.0.0.0/0"]
  }

  expect_failures = [var.allowed_cidrs]
}

run "refuses_any_address" {
  command = plan

  variables {
    allowed_cidrs = ["203.0.113.10/32", "::/0"]
  }

  expect_failures = [var.allowed_cidrs]
}

run "refuses_addresses_that_are_not_cidrs" {
  command = plan

  variables {
    allowed_cidrs = ["203.0.113.10"]
  }

  expect_failures = [var.allowed_cidrs]
}

run "metal_hosts_get_no_nested_virtualization_option" {
  command = plan

  variables {
    host_instance_type = "c8i.metal-48xl"
  }

  assert {
    condition     = alltrue([for h in aws_instance.host : length(h.cpu_options) == 0])
    error_message = "metal types run KVM directly and take no cpu_options"
  }
}

run "stack_takes_config_from_the_bucket_and_is_never_replaced" {
  command = apply

  assert {
    condition     = length(aws_instance.stack[0].ebs_block_device) == 0 && length(aws_instance.stack[0].cpu_options) == 0 && strcontains(local.user_data["stack"], "export CONFIG='stack/opengeni-vm.env bootstrap/opengeni-vm.sh'\n")
    error_message = "a stack that runs no sandboxes has no state volume and no nested virtualization"
  }

  assert {
    condition     = aws_instance.stack[0].user_data_replace_on_change != true
    error_message = "changing settings must not replace the stack machine"
  }
  assert {
    condition     = aws_s3_object.stack_env[0].key == "stack/opengeni-vm.env" && strcontains(aws_s3_object.stack_env[0].content, "export SETUP_CODE_SECRET=") && aws_s3_object.opengeni_vm_script[0].key == "bootstrap/opengeni-vm.sh"
    error_message = "the stack's configuration and install script are delivered through the bucket"
  }
  assert {
    condition     = length([for s in jsondecode(aws_iam_role_policy.stack[0].policy).Statement : s if contains(["StackConfig", "SetupCode"], try(s.Sid, ""))]) == 2
    error_message = "the stack role reads its configuration and keeps the setup code"
  }
  assert {
    condition     = strcontains(aws_s3_object.stack_env[0].content, "export ADMIN_EMAIL='admin@example.com'") && output.setup_code_command != null
    error_message = "admin_email creates the first account with the setup code the operator can read"
  }
}

run "refuses_more_than_one_admin_email" {
  command = plan

  variables {
    admin_email = "a@example.com,b@example.com"
  }

  expect_failures = [var.admin_email]
}

# The app refuses internationalized addresses at startup, so Terraform does.
run "refuses_an_admin_email_the_app_refuses" {
  command = plan

  variables {
    admin_email = "admin@bücher.de"
  }

  expect_failures = [var.admin_email]
}

run "refuses_a_stack_without_admin_email" {
  command = plan

  variables {
    admin_email = ""
  }

  expect_failures = [var.admin_email]
}

run "hosts_upgrade_in_place_from_the_bucket" {
  command = apply

  assert {
    condition     = alltrue([for h in aws_instance.host : h.user_data_replace_on_change != true])
    error_message = "a new bundle or setting must not replace a host (its sandboxes keep running)"
  }
  assert {
    condition     = [for o in aws_s3_object.host_env : o.key] == ["hosts/opengeni-host-1.env", "hosts/opengeni-host-2.env"] && strcontains(aws_s3_object.host_env[0].content, "export HOST_NAME='opengeni-host-1'") && strcontains(aws_s3_object.host_env[0].content, "export SHARED=''") && aws_s3_object.sandbox_host_script.key == "bootstrap/sandbox-host.sh"
    error_message = "each host's settings and the install script are delivered through the bucket"
  }
  assert {
    condition     = contains(flatten([for s in jsondecode(aws_iam_role_policy.host[0].policy).Statement : s.Resource]), "${aws_s3_bucket.main.arn}/hosts/opengeni-host-1.env") && !contains(flatten([for s in jsondecode(aws_iam_role_policy.host[0].policy).Statement : s.Resource]), "${aws_s3_bucket.main.arn}/hosts/opengeni-host-2.env")
    error_message = "a host reads only its own settings"
  }
  assert {
    condition     = !strcontains(aws_s3_object.host_env[0].content, "HOST_ARGS")
    error_message = "without host_args the hosts get no HOST_ARGS"
  }
}

run "host_args_reach_every_host" {
  command = apply
  variables {
    host_args = "--reach sts.eu-west-1.amazonaws.com:443 --reach secretsmanager.eu-west-1.amazonaws.com:443"
  }
  assert {
    condition     = alltrue([for o in aws_s3_object.host_env : endswith(o.content, "export HOST_ARGS='--reach sts.eu-west-1.amazonaws.com:443 --reach secretsmanager.eu-west-1.amazonaws.com:443'\n")])
    error_message = "every host's settings carry host_args as HOST_ARGS"
  }
}

run "refuses_host_args_with_shell_characters" {
  command = plan
  variables {
    host_args = "--reach x:443'; reboot; '"
  }
  expect_failures = [var.host_args]
}

run "refuses_host_args_repeating_an_install_flag" {
  command = plan
  variables {
    host_args = "--reach sts.eu-west-1.amazonaws.com:443 --memory-profile bare-metal"
  }
  expect_failures = [var.host_args]
}

run "a_new_model_key_reaches_the_stack" {
  command = apply

  variables {
    model = { base_url = "https://models.example/v1", name = "m", api_key = "k" }
  }

  assert {
    condition     = strcontains(aws_s3_object.stack_env[0].content, "export MODEL_SECRET_VERSION='${aws_secretsmanager_secret_version.model[0].secret_string_wo_version}'")
    error_message = "the key's version is in the stack's settings, so a new key is applied"
  }
}

run "a_changed_model_key_is_known_at_plan" {
  command = plan

  variables {
    model = { base_url = "https://models.example/v1", name = "m", api_key = "k2" }
  }

  assert {
    condition     = strcontains(aws_s3_object.stack_env[0].content, "export MODEL_SECRET_VERSION='${parseint(substr(sha256("k2"), 0, 8), 16)}'")
    error_message = "a new key's settings are known at plan, so one apply converges"
  }
}

run "company_domain_and_microsoft_sign_up_reach_the_stack" {
  command = apply

  variables {
    allowed_email_domains = ["example.com"]
    microsoft_sign_in     = { client_id = "00000000-0000-0000-0000-000000000001", client_secret = "s", tenant_id = "00000000-0000-0000-0000-000000000002", only_microsoft_sign_up = true }
  }

  assert {
    condition     = strcontains(aws_s3_object.stack_env[0].content, "export ALLOWED_EMAIL_DOMAINS='example.com'") && strcontains(aws_s3_object.stack_env[0].content, "export MICROSOFT_CLIENT_ID='00000000-0000-0000-0000-000000000001'") && strcontains(aws_s3_object.stack_env[0].content, "export MICROSOFT_TENANT_ID='00000000-0000-0000-0000-000000000002'") && strcontains(aws_s3_object.stack_env[0].content, "export MICROSOFT_SIGNUP_ONLY='true'")
    error_message = "the domains and Microsoft settings are in the stack's settings"
  }
  assert {
    condition     = strcontains(aws_s3_object.stack_env[0].content, "export MICROSOFT_SECRET_VERSION='${aws_secretsmanager_secret_version.microsoft[0].secret_string_wo_version}'") && !strcontains(aws_s3_object.stack_env[0].content, "'s'")
    error_message = "the client secret stays in its secret; its version is in the settings, so a new one is applied"
  }
  assert {
    condition     = length([for s in jsondecode(aws_iam_role_policy.stack[0].policy).Statement : s if try(s.Sid, "") == "Microsoft"]) == 1
    error_message = "the stack reads the Microsoft client secret"
  }
}

run "a_changed_microsoft_secret_is_known_at_plan" {
  command = plan

  variables {
    microsoft_sign_in = { client_id = "00000000-0000-0000-0000-000000000001", client_secret = "s2" }
  }

  assert {
    condition     = strcontains(aws_s3_object.stack_env[0].content, "export MICROSOFT_SECRET_VERSION='${parseint(substr(sha256("s2"), 0, 8), 16)}'")
    error_message = "a new client secret's settings are known at plan, so one apply converges"
  }
}

run "refuses_a_microsoft_client_id_that_is_not_a_guid" {
  command = plan

  variables {
    microsoft_sign_in = { client_id = "x' y", client_secret = "s" }
  }

  expect_failures = [var.microsoft_sign_in]
}

run "refuses_a_microsoft_tenant_id_without_guid_hyphens" {
  command = plan

  variables {
    microsoft_sign_in = { client_id = "00000000-0000-0000-0000-000000000001", client_secret = "s", tenant_id = "000000000000000000000000000000000002" }
  }

  expect_failures = [var.microsoft_sign_in]
}

run "refuses_a_wildcard_domain" {
  command = plan

  variables {
    allowed_email_domains = ["*.example.com"]
  }

  expect_failures = [var.allowed_email_domains]
}

run "refuses_a_domain_without_microsoft_sign_in" {
  command = plan

  variables {
    allowed_email_domains = ["example.com"]
  }

  expect_failures = [var.allowed_email_domains]
}

run "stack_pods_reach_the_instance_role_and_nothing_extra_is_granted" {
  command = apply

  assert {
    condition     = aws_instance.stack[0].metadata_options[0].http_tokens == "required" && aws_instance.stack[0].metadata_options[0].http_put_response_hop_limit == 2
    error_message = "the stack must require IMDSv2 with hop limit 2, so its pods (api, worker, compute-control) get the instance role"
  }
  assert {
    condition     = length([for s in jsondecode(aws_iam_role_policy.stack[0].policy).Statement : s if can(regex("^(Bedrock|AgentRoles)", try(s.Sid, "")))]) == 0
    error_message = "without bedrock or agent_role_arns the stack role gets no Bedrock or AssumeRole grant"
  }
}

run "bedrock_lets_the_stack_role_invoke_claude" {
  command = apply

  variables {
    bedrock = { default_model = "eu.anthropic.claude-opus-5-5" }
  }

  assert {
    condition     = jsonencode([for s in jsondecode(aws_iam_role_policy.stack[0].policy).Statement : s if try(s.Sid, "") == "BedrockInvoke"][0].Action) == jsonencode(["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"])
    error_message = "the stack role needs InvokeModel and InvokeModelWithResponseStream (Converse uses the same)"
  }
  assert {
    condition     = contains([for s in jsondecode(aws_iam_role_policy.stack[0].policy).Statement : s if try(s.Sid, "") == "BedrockInvoke"][0].Resource, "arn:aws:bedrock:*:123456789012:inference-profile/*anthropic.claude-*")
    error_message = "invocation is limited to Claude models and this account's inference profiles"
  }
  assert {
    condition     = length([for s in jsondecode(aws_iam_role_policy.stack[0].policy).Statement : s if try(s.Sid, "") == "BedrockDiscovery"]) == 1
    error_message = "model discovery needs the list actions"
  }
  assert {
    condition     = alltrue([for h in aws_instance.host : h.metadata_options[0].http_put_response_hop_limit == 1])
    error_message = "hosts keep hop limit 1 with Bedrock on"
  }
}

run "agent_roles_are_assumable_exactly" {
  command = apply

  variables {
    agent_role_arns = ["arn:aws:iam::210987654321:role/opengeni-agent"]
  }

  assert {
    condition     = jsonencode([for s in jsondecode(aws_iam_role_policy.stack[0].policy).Statement : s if try(s.Sid, "") == "AgentRoles"][0]) == jsonencode({ Action = ["sts:AssumeRole"], Effect = "Allow", Resource = ["arn:aws:iam::210987654321:role/opengeni-agent"], Sid = "AgentRoles" })
    error_message = "the stack role may assume exactly the listed roles"
  }
}

run "refuses_agent_roles_that_are_not_roles" {
  command = plan

  variables {
    agent_role_arns = ["arn:aws:iam::210987654321:user/someone"]
  }

  expect_failures = [var.agent_role_arns]
}

run "refuses_model_and_bedrock_together" {
  command = plan

  variables {
    model   = { base_url = "https://models.example/v1", name = "m", api_key = "k" }
    bedrock = { default_model = "eu.anthropic.claude-opus-5-5" }
  }

  expect_failures = [aws_instance.stack]
}

run "a_deployment_in_one_zone" {
  command = apply

  assert {
    condition     = aws_subnet.main.availability_zone == "eu-west-1b"
    error_message = "the first zone offering the host type is used"
  }
}

run "a_new_host_type_keeps_the_zone_and_the_stack" {
  command = plan

  variables {
    host_instance_type = "c8i.large"
  }
  override_data {
    target = data.aws_ec2_instance_type_offerings.host
    values = { locations = ["eu-west-1a", "eu-west-1b"] }
  }

  assert {
    condition     = aws_subnet.main.availability_zone == "eu-west-1b"
    error_message = "a host type whose first zone differs must not move the subnet (that would replace the stack machine)"
  }
}

run "refuses_a_host_type_not_offered_in_the_zone" {
  command = plan

  variables {
    host_instance_type = "c8i.large"
  }
  override_data {
    target = data.aws_ec2_instance_type_offerings.host
    values = { locations = ["eu-west-1a"] }
  }
  override_data {
    target = data.aws_ec2_instance_type_offerings.stack
    values = { locations = ["eu-west-1a", "eu-west-1b"] }
  }

  expect_failures = [aws_instance.host]
}

run "the_zone_offers_both_machine_types" {
  command = plan

  override_data {
    target = data.aws_ec2_instance_type_offerings.host
    values = { locations = ["eu-west-1a", "eu-west-1b"] }
  }
  override_data {
    target = data.aws_ec2_instance_type_offerings.stack
    values = { locations = ["eu-west-1b"] }
  }

  assert {
    condition     = local.zone == "eu-west-1b"
    error_message = "the zone must offer the stack type as well as the host type"
  }
}

run "refuses_a_new_vpc_range_after_the_first_apply" {
  command = plan

  variables {
    vpc_cidr = "10.30.0.0/16"
  }

  expect_failures = [terraform_data.fixed]
}

run "refuses_a_new_name_prefix_after_the_first_apply" {
  command = plan

  variables {
    name_prefix = "renamed"
  }

  expect_failures = [terraform_data.fixed]
}

run "refuses_turning_an_existing_stack_into_hosts_only" {
  command = plan

  variables {
    existing_control = { url = "https://compute-control.example.com:8443", dial_cidrs = ["192.0.2.0/24"] }
  }

  expect_failures = [terraform_data.fixed]
}

run "refuses_a_new_host_disk_size_after_the_first_apply" {
  command = plan

  variables {
    host_state_disk_gb = 150
  }

  expect_failures = [terraform_data.fixed]
}

run "every_machine_has_a_shell_without_ssh" {
  command = apply

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.ssh) == 0 && length(output.shell_commands) == 3 && strcontains(output.shell_commands["stack"], "aws ssm start-session")
    error_message = "without a key there is no SSH port, and every machine has a Session Manager command"
  }
  assert {
    condition     = alltrue([for p in concat(aws_iam_role_policy.host, aws_iam_role_policy.stack) : length([for s in jsondecode(p.policy).Statement : s if try(s.Sid, "") == "SessionManager" && !anytrue([for a in s.Action : startswith(a, "ssm:Get")])]) == 1])
    error_message = "the stack and each host can open a Session Manager session, without Parameter Store reads"
  }
}

run "hosts_only_join_an_existing_control" {
  command   = apply
  state_key = "hosts_only"

  variables {
    allowed_cidrs    = []
    opengeni_ref     = ""
    images           = { host_base = "docker.io/library/ubuntu:24.04@sha256:00" }
    existing_control = { url = "https://compute.example.com:8443", dial_cidrs = ["198.51.100.0/28"] }
  }

  assert {
    condition     = length(aws_instance.stack) == 0 && length(aws_iam_role.stack) == 0 && length(aws_security_group.stack) == 0 && output.url == null
    error_message = "existing_control creates no stack machine"
  }
  assert {
    condition     = length(aws_instance.host) == 2 && length(output.host_certificate_secrets) == 2
    error_message = "the hosts and their certificate secrets are still created"
  }
  assert {
    condition     = keys(aws_vpc_security_group_ingress_rule.host_from_control) == ["198.51.100.0/28"] && aws_vpc_security_group_ingress_rule.host_from_control["198.51.100.0/28"].from_port == 7443
    error_message = "only compute-control's addresses may dial the hosts"
  }
  assert {
    condition     = alltrue([for h in aws_instance.host : h.metadata_options[0].http_put_response_hop_limit == 1])
    error_message = "hosts keep hop limit 1"
  }
}

run "refuses_an_open_dial_range" {
  command   = plan
  state_key = "hosts_only"

  variables {
    existing_control = { url = "https://compute.example.com:8443", dial_cidrs = ["0.0.0.0/0"] }
  }

  expect_failures = [var.existing_control]
}

run "refuses_dial_cidrs_that_are_not_cidrs" {
  command   = plan
  state_key = "hosts_only"

  variables {
    existing_control = { url = "https://compute.example.com:8443", dial_cidrs = ["198.51.100.7"] }
  }

  expect_failures = [var.existing_control]
}

run "refuses_an_ssh_key_with_nowhere_to_open_ssh" {
  command   = plan
  state_key = "hosts_only"

  variables {
    existing_control = { url = "https://compute.example.com:8443", dial_cidrs = ["192.0.2.0/24"] }
    allowed_cidrs    = []
    ssh_public_key   = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyForTestsOnly operator"
  }

  expect_failures = [var.ssh_public_key]
}

run "hosts_only_refuses_stack_settings" {
  command   = plan
  state_key = "hosts_only"

  variables {
    allowed_cidrs     = []
    existing_control  = { url = "https://compute.example.com:8443", dial_cidrs = ["198.51.100.0/28"] }
    model             = { base_url = "https://models.example/v1", name = "m", api_key = "k" }
    bedrock           = { default_model = "eu.anthropic.claude-opus-5-5" }
    agent_role_arns   = ["arn:aws:iam::210987654321:role/opengeni-agent"]
    microsoft_sign_in = { client_id = "00000000-0000-0000-0000-000000000001", client_secret = "s" }
  }

  expect_failures = [var.model, var.bedrock, var.agent_role_arns, var.microsoft_sign_in]
}

run "refuses_a_stack_without_images" {
  command = plan

  variables {
    opengeni_ref = ""
  }

  expect_failures = [aws_instance.stack]
}

run "one_machine_runs_opengeni_and_its_sandboxes" {
  command   = apply
  state_key = "one_vm"

  variables {
    host_count                 = 0
    opengeni_vm_runs_sandboxes = true
    stack_instance_type        = "m8i.2xlarge"
  }

  assert {
    condition     = length(aws_instance.host) == 0 && aws_instance.stack[0].cpu_options[0].nested_virtualization == "enabled" && one(aws_instance.stack[0].ebs_block_device).volume_size == 100
    error_message = "the stack machine gets nested virtualization and a state volume"
  }
  assert {
    condition     = aws_instance.stack[0].metadata_options[0].http_protocol_ipv6 == "disabled"
    error_message = "the machine that runs sandboxes has no IPv6 metadata endpoint"
  }
  assert {
    condition     = aws_s3_object.vm_host_env[0].key == "hosts/opengeni-vm.env" && strcontains(aws_s3_object.vm_host_env[0].content, "export PUBLIC_IP=''") && strcontains(aws_s3_object.vm_host_env[0].content, "export HUGE_PCT='45'") && strcontains(aws_s3_object.vm_host_env[0].content, "export SHARED='1'") && strcontains(aws_s3_object.vm_host_env[0].content, "export CONTROL_URL='https://10.80.0.10:30843'")
    error_message = "its own host joins the local compute-control, keeps Opengeni's public address reachable and leaves memory to Opengeni"
  }
  assert {
    condition     = strcontains(aws_s3_object.stack_env[0].content, "export HOST_SECRETS='opengeni-vm=${aws_secretsmanager_secret.vm_host[0].arn}'")
    error_message = "the stack issues its own host's first certificate"
  }
  assert {
    condition     = length([for s in jsondecode(aws_iam_role_policy.stack[0].policy).Statement : s if try(s.Sid, "") == "OwnHost" && contains(s.Resource, "${aws_s3_bucket.main.arn}/hosts/opengeni-vm.env")]) == 1
    error_message = "the stack role reads its own host's settings, script and bundle"
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.stack_https_from_itself[0].cidr_ipv4 == "198.51.100.7/32"
    error_message = "sandboxes reach Opengeni's public names from the machine's own address"
  }
  assert {
    condition     = output.host_names == ["opengeni-vm"]
    error_message = "the one host is the stack machine"
  }
  assert {
    condition     = local.zone == "eu-west-1b" && length(aws_vpc_security_group_ingress_rule.stack_https_public) == 0
    error_message = "one machine is placed by its own type alone, and HTTPS stays limited to allowed_cidrs by default"
  }
}

run "one_machine_ignores_the_unused_host_type" {
  command   = plan
  state_key = "one_vm"

  variables {
    host_count                 = 0
    opengeni_vm_runs_sandboxes = true
  }

  override_data {
    target = data.aws_ec2_instance_type_offerings.host
    values = { locations = [] }
  }

  assert {
    condition     = local.zone == "eu-west-1b"
    error_message = "with no separate hosts, the host type does not limit the zone"
  }
}

run "identity_documents_can_be_public" {
  command = plan

  variables {
    public_identity_documents = true
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.stack_https_public[0].cidr_ipv4 == "0.0.0.0/0" && aws_vpc_security_group_ingress_rule.stack_https_public[0].from_port == 443
    error_message = "public identity documents open HTTPS to everyone (Caddy limits the paths)"
  }
}

run "the_user_data_installs_the_adapter_and_both_roles" {
  command   = apply
  state_key = "one_vm"

  variables {
    host_count                 = 1
    opengeni_vm_runs_sandboxes = true
    stack_instance_type        = "m8i.2xlarge"
  }

  assert {
    condition     = strcontains(local.user_data["stack"], "export CONFIG='stack/opengeni-vm.env bootstrap/opengeni-vm.sh,hosts/opengeni-vm.env bootstrap/sandbox-host.sh'") && strcontains(local.user_data["opengeni-host-1"], "export CONFIG='hosts/opengeni-host-1.env bootstrap/sandbox-host.sh'")
    error_message = "the stack machine applies both roles; a separate host only its own"
  }
  assert {
    condition     = alltrue([for u in values(local.user_data) : strcontains(u, "cat >/etc/opengeni/cloud.sh <<'OPENGENI_CLOUD'\n# Cloud adapter: AWS.") && strcontains(u, "export BUCKET='") && strcontains(u, "export CLOUD='aws'") && strcontains(u, "export REGION='eu-west-1'")])
    error_message = "every machine gets the AWS adapter and its bucket and region"
  }
  assert {
    condition     = jsonencode(sort([for o in aws_s3_object.runner : o.key])) == jsonencode(["bootstrap/cloud/aws.sh", "bootstrap/sync.sh"]) && alltrue([for p in concat([aws_iam_role_policy.stack[0].policy], aws_iam_role_policy.host[*].policy) : strcontains(p, "/bootstrap/sync.sh") && strcontains(p, "/bootstrap/cloud/aws.sh")])
    error_message = "every machine can fetch the current runner and adapter from the bucket"
  }
  assert {
    condition     = length(aws_instance.host) == 1 && output.host_names == ["opengeni-host-1", "opengeni-vm"]
    error_message = "the stack machine can run sandboxes next to separate hosts"
  }
}

run "refuses_a_stack_with_nowhere_to_run_sandboxes" {
  command = plan

  variables {
    host_count = 0
  }

  expect_failures = [aws_instance.stack]
}

run "refuses_sandboxes_on_a_stack_it_does_not_create" {
  command = plan

  variables {
    opengeni_vm_runs_sandboxes = true
    allowed_cidrs              = []
    opengeni_ref               = ""
    existing_control           = { url = "https://control.example.com:30843", dial_cidrs = ["192.0.2.10/32"] }
  }

  expect_failures = [var.opengeni_vm_runs_sandboxes]
}

run "refuses_too_much_of_the_stack_for_sandboxes" {
  command   = plan
  state_key = "one_vm"

  variables {
    opengeni_vm_runs_sandboxes     = true
    opengeni_vm_huge_pages_percent = 85
  }

  expect_failures = [var.opengeni_vm_huge_pages_percent]
}
