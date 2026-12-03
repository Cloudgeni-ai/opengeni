terraform {
  required_version = ">= 1.13.0"

  backend "azurerm" {}

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

provider "azurerm" {
  features {
    # True is the provider default. False stops the storage account resource
    # from calling the account's data endpoints, which Terraform cannot reach
    # from outside the virtual network once public access is disabled.
    storage {
      data_plane_available = var.storage_data_plane_available
    }
  }
}
