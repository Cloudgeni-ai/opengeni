terraform {
  required_version = ">= 1.13.0"

  required_providers {
    google = {
      source = "hashicorp/google"
      # 7.x: secret_data_wo (the model key never lands in state).
      version = "~> 7.0"
    }
  }
}

provider "google" {
  project = var.project
  region  = var.region

  default_labels = merge({ "opengeni-stack" = var.name_prefix }, var.labels)
}
