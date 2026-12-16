# Standalone private EC2 hosts for an existing control deployment. No
# dynamic policies, scheduled actions, instance refresh or capacity rebalance.
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.30"
    }
  }
}
variable "name" { type = string }
variable "region" { type = string }
variable "account_id" { type = string }
variable "ami" { type = string }
variable "instance_type" {
  type    = string
  default = "m8i.xlarge"
}
variable "subnet_ids" { type = list(string) }
variable "security_group_id" { type = string }
variable "control_role_name" { type = string }
variable "control_url" { type = string }
variable "stack_ip" {
  type    = string
  default = ""
}
variable "app_host" {
  type    = string
  default = ""
}
variable "host_args" {
  type    = string
  default = ""
}
variable "state_disk_gb" {
  type    = number
  default = 128
}
variable "public_egress_ip" {
  type    = bool
  default = false
}
variable "bucket" { type = string }
variable "bundle_key" { type = string }
variable "bundle_sha256" { type = string }
variable "base_image" { type = string }
variable "max_hosts" { type = number }
locals {
  bootstrap = "${path.module}/../../bootstrap"
  script = templatefile("${local.bootstrap}/templates/managed-host.sh.tftpl", {
    adapter = file("${local.bootstrap}/cloud/aws.sh")
    install = file("${local.bootstrap}/sandbox-host.sh")
    settings = {
      REGION        = var.region
      BUCKET        = var.bucket
      ARCHIVE       = "s3://${var.bucket}/fleet"
      BUNDLE_KEY    = var.bundle_key
      BUNDLE_SHA256 = var.bundle_sha256
      CONTROL_URL   = var.control_url
      STACK_IP      = var.stack_ip
      APP_HOST      = var.app_host
      HOST_ARGS     = var.host_args
      BASE_IMAGE    = var.base_image
      HUGE_PCT      = "70"
    }
  })
  bucket   = "arn:aws:s3:::${var.bucket}"
  instance = "arn:aws:ec2:${var.region}:${var.account_id}:instance/*"
}
resource "aws_iam_role" "host" {
  name               = "${var.name}-host"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ec2.amazonaws.com" } }] })
}
resource "aws_iam_role_policy" "storage" {
  role = aws_iam_role.host.name
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    # Modern SSM Agent receives Run Command through the message channels.
    # No account-wide Parameter Store access on a sandbox host.
    { Effect = "Allow", Action = ["ssm:UpdateInstanceInformation", "ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel", "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel"], Resource = "*" },
    { Effect = "Allow", Action = ["s3:GetObject"], Resource = "${local.bucket}/${var.bundle_key}" },
    { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource = "${local.bucket}/fleet/*" },
    { Effect = "Allow", Action = "s3:ListBucket", Resource = local.bucket }
  ] })
}
resource "aws_iam_instance_profile" "host" {
  name = "${var.name}-host"
  role = aws_iam_role.host.name
}
resource "aws_launch_template" "host" {
  name_prefix   = "${var.name}-"
  image_id      = var.ami
  instance_type = var.instance_type
  user_data     = base64gzip(local.script)
  network_interfaces {
    associate_public_ip_address = var.public_egress_ip
    security_groups             = [var.security_group_id]
    delete_on_termination       = true
  }
  iam_instance_profile { name = aws_iam_instance_profile.host.name }
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  dynamic "cpu_options" {
    for_each = strcontains(var.instance_type, ".metal") ? [] : [1]
    content { nested_virtualization = "enabled" }
  }
  block_device_mappings {
    device_name = "/dev/sdf"
    ebs {
      volume_type           = "gp3"
      volume_size           = var.state_disk_gb
      encrypted             = true
      delete_on_termination = true
    }
  }
}
resource "aws_autoscaling_group" "hosts" {
  name                  = var.name
  vpc_zone_identifier   = var.subnet_ids
  min_size              = 0
  max_size              = var.max_hosts
  desired_capacity      = 0
  protect_from_scale_in = true
  suspended_processes   = ["AZRebalance", "ReplaceUnhealthy", "InstanceRefresh", "ScheduledActions", "AlarmNotification"]
  launch_template {
    id      = aws_launch_template.host.id
    version = aws_launch_template.host.latest_version
  }
  lifecycle { ignore_changes = [desired_capacity] }
}
resource "aws_iam_role_policy" "control" {
  name = "${var.name}-compute"
  role = var.control_role_name
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["autoscaling:DescribeAutoScalingGroups", "autoscaling:DescribeScalingActivities", "ec2:DescribeInstances", "ssm:GetCommandInvocation"], Resource = "*" },
    { Effect = "Allow", Action = "logs:FilterLogEvents", Resource = "${aws_cloudwatch_log_group.terminated.arn}:*" },
    { Effect = "Allow", Action = ["autoscaling:SetDesiredCapacity", "autoscaling:TerminateInstanceInAutoScalingGroup"], Resource = aws_autoscaling_group.hosts.arn },
    { Effect = "Allow", Action = ["ec2:StartInstances", "ec2:StopInstances"], Resource = local.instance, Condition = { StringEquals = { "ec2:ResourceTag/aws:autoscaling:groupName" = var.name } } },
    { Effect = "Allow", Action = "ssm:SendCommand", Resource = "arn:aws:ssm:${var.region}::document/AWS-RunShellScript" },
    { Effect = "Allow", Action = "ssm:SendCommand", Resource = local.instance, Condition = { StringEquals = { "ssm:resourceTag/aws:autoscaling:groupName" = var.name } } }
  ] })
}
output "group" { value = "${var.region}/${aws_autoscaling_group.hosts.name}" }

# Only EventBridge writes this independent, retained fence evidence.
resource "aws_cloudwatch_log_group" "terminated" {
  name              = "/opengeni/compute/${var.name}/terminated"
  retention_in_days = 0
}
resource "aws_cloudwatch_event_rule" "terminated" {
  name = "${var.name}-terminated"
  event_pattern = jsonencode({
    source        = ["aws.autoscaling"]
    "detail-type" = ["EC2 Instance Terminate Successful"]
    detail        = { AutoScalingGroupName = [var.name] }
  })
}
resource "aws_cloudwatch_log_resource_policy" "terminated" {
  policy_name = "${var.name}-terminated"
  policy_document = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Principal = { Service = ["events.amazonaws.com", "delivery.logs.amazonaws.com"] }
    Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.terminated.arn}:*"
  }] })
}
resource "aws_cloudwatch_event_target" "terminated" {
  rule       = aws_cloudwatch_event_rule.terminated.name
  arn        = aws_cloudwatch_log_group.terminated.arn
  depends_on = [aws_cloudwatch_log_resource_policy.terminated]
}
