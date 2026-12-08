terraform {
  required_version = ">= 1.13.0"

  required_providers {
    aws = {
      source = "hashicorp/aws"
      # 6.x: cpu_options.nested_virtualization (C8i, M8i, R8i).
      version = "~> 6.30"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = merge({ "opengeni:stack" = var.name_prefix }, var.tags)
  }
}
