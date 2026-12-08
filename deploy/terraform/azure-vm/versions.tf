terraform {
  required_version = ">= 1.13.0"

  required_providers {
    azurerm = {
      source = "hashicorp/azurerm"
      # 4.x: key vault secret value_wo; storage data plane through Entra ID.
      version = "~> 4.40"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.12"
    }
  }
}

provider "azurerm" {
  subscription_id = var.subscription_id
  # The storage account takes no shared keys: blobs and containers go
  # through Entra ID, as the machines' identities do.
  storage_use_azuread = true

  features {
    key_vault {
      # The vault holds only hand-off secrets; destroy removes it fully so
      # a new deployment can reuse the name.
      purge_soft_delete_on_destroy    = true
      recover_soft_deleted_key_vaults = false
    }
    resource_group {
      # Destroy keeps a resource group that holds anything else (backups,
      # an Azure OpenAI account) and stops with a list of it.
      prevent_deletion_if_contains_resources = true
    }
  }
}
