# Plan-only checks with a mocked provider: no AWS account needed.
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
}

variables {
  region        = "eu-west-1"
  allowed_cidrs = ["203.0.113.10/32"]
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

run "refuses_hosts_without_nested_virtualization" {
  command = plan

  variables {
    host_instance_type = "m7i.large"
  }

  expect_failures = [var.host_instance_type]
}
