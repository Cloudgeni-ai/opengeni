mock_provider "aws" {
  mock_resource "aws_eks_cluster" {
    override_during = plan
    defaults = {
      identity   = [{ oidc = [{ issuer = "https://oidc.eks.eu-north-1.amazonaws.com/id/test" }] }]
      vpc_config = { cluster_security_group_id = "sg-0c1a5e7c1a5e7c1a5" }
    }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    override_during = plan
    defaults        = { arn = "arn:aws:iam::123456789012:oidc-provider/oidc.eks.eu-north-1.amazonaws.com/id/test" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["eu-north-1a", "eu-north-1b", "eu-north-1c"] }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
}
mock_provider "tls" {
  mock_data "tls_certificate" {
    defaults = { certificates = [{ sha1_fingerprint = "0000000000000000000000000000000000000000" }] }
  }
}
variables {
  deployment_phase = "bootstrap"
  postgres         = { mode = "external", existing_host = "db.example.internal" }
}

run "defaults_add_no_bedrock_or_compute_control_role" {
  command = plan
  assert {
    condition     = length([for s in data.aws_iam_policy_document.runtime.statement : s if startswith(coalesce(s.sid, ""), "Bedrock")]) == 0
    error_message = "Bedrock permissions must stay off unless bedrock is set."
  }
  assert {
    condition     = length([for s in data.aws_iam_policy_document.runtime.statement : s if s.sid == "AgentRoles"]) == 0
    error_message = "The runtime role may assume no role unless agent_role_arns is set."
  }
  assert {
    condition     = length(aws_iam_role.compute_control) == 0 && length(aws_iam_role_policy.compute_control) == 0
    error_message = "No compute-control role without compute_control."
  }
  assert {
    condition     = aws_subnet.public[0].availability_zone == "us-east-1a" && aws_subnet.public[1].availability_zone == "us-east-1b"
    error_message = "us-east-1 keeps its original zones."
  }
  assert {
    condition     = aws_eks_cluster.this.vpc_config[0].public_access_cidrs == toset(["0.0.0.0/0"])
    error_message = "The public endpoint stays open to all addresses by default."
  }
}

run "other_regions_take_their_own_zones" {
  command = plan
  variables { region = "eu-north-1" }
  assert {
    condition     = aws_subnet.public[0].availability_zone == "eu-north-1a" && aws_subnet.public[1].availability_zone == "eu-north-1b"
    error_message = "Outside us-east-1 the subnets must use the region's zones."
  }
}

run "too_few_zones_is_a_clear_error" {
  command = plan
  variables {
    region  = "eu-north-1"
    network = { public_subnet_cidrs = ["10.42.0.0/20", "10.42.16.0/20", "10.42.32.0/20", "10.42.48.0/20"] }
  }
  expect_failures = [aws_subnet.public]
}

run "bedrock_adds_invoke_and_discovery" {
  command = plan
  variables { bedrock = {} }
  assert {
    condition = anytrue([for s in data.aws_iam_policy_document.runtime.statement :
      s.sid == "BedrockInvoke" && contains(s.actions, "bedrock:InvokeModelWithResponseStream") && contains(s.resources, "arn:aws:bedrock:*::foundation-model/anthropic.claude-*")
    ])
    error_message = "bedrock must let the runtime role invoke Claude models."
  }
  assert {
    condition     = anytrue([for s in data.aws_iam_policy_document.runtime.statement : s.sid == "BedrockDiscovery" && contains(s.actions, "bedrock:ListInferenceProfiles")])
    error_message = "bedrock must let the runtime role list inference profiles."
  }
}

run "bedrock_resources_override_the_default" {
  command = plan
  variables { bedrock = { resources = ["arn:aws:bedrock:eu-north-1::foundation-model/amazon.nova-lite-v1:0"] } }
  assert {
    condition     = anytrue([for s in data.aws_iam_policy_document.runtime.statement : s.sid == "BedrockInvoke" && s.resources == toset(["arn:aws:bedrock:eu-north-1::foundation-model/amazon.nova-lite-v1:0"])])
    error_message = "bedrock.resources must replace the default model list."
  }
}

run "agent_roles_are_assumable_exactly" {
  command = plan
  variables { agent_role_arns = ["arn:aws:iam::210987654321:role/opengeni-agent"] }
  assert {
    condition = anytrue([for s in data.aws_iam_policy_document.runtime.statement :
      s.sid == "AgentRoles" && s.actions == toset(["sts:AssumeRole"]) && s.resources == toset(["arn:aws:iam::210987654321:role/opengeni-agent"])
    ])
    error_message = "agent_role_arns must let the runtime role assume exactly those roles."
  }
}

run "refuses_agent_roles_that_are_not_roles" {
  command = plan
  variables { agent_role_arns = ["arn:aws:iam::210987654321:user/someone"] }
  expect_failures = [var.agent_role_arns]
}

run "compute_control_role_trusts_its_service_account" {
  command = plan
  variables {
    compute_control = {
      service_account = "og-opengeni-compute-control"
      policies        = { archive = "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"s3:GetObject\",\"Resource\":\"arn:aws:s3:::b/*\"}]}" }
    }
  }
  assert {
    condition     = length(aws_iam_role.compute_control) == 1 && aws_iam_role_policy.compute_control["archive"].name == "archive"
    error_message = "compute_control must create the role and its named policies."
  }
  assert {
    condition = anytrue([for s in data.aws_iam_policy_document.compute_control_assume_role[0].statement : anytrue([for c in s.condition :
      c.variable == "oidc.eks.eu-north-1.amazonaws.com/id/test:sub" && tolist(c.values) == tolist(["system:serviceaccount:opengeni:og-opengeni-compute-control"])
    ])])
    error_message = "The role must trust only compute-control's service account."
  }
}

run "compute_control_policy_must_be_json" {
  command = plan
  variables { compute_control = { policies = { archive = "not json" } } }
  expect_failures = [var.compute_control]
}

run "public_endpoint_can_be_narrowed" {
  command = plan
  variables { eks = { public_access_cidrs = ["203.0.113.0/24"] } }
  assert {
    condition     = aws_eks_cluster.this.vpc_config[0].public_access_cidrs == toset(["203.0.113.0/24"])
    error_message = "eks.public_access_cidrs must reach the cluster."
  }
}

run "public_endpoint_cidrs_must_be_ranges" {
  command = plan
  variables { eks = { public_access_cidrs = ["203.0.113.7"] } }
  expect_failures = [var.eks]
}
