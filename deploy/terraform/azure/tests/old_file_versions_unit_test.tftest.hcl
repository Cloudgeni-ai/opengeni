mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = {
      client_id       = "00000000-0000-0000-0000-000000000001"
      object_id       = "00000000-0000-0000-0000-000000000002"
      subscription_id = "00000000-0000-0000-0000-000000000003"
      tenant_id       = "00000000-0000-0000-0000-000000000004"
    }
  }

  mock_resource "azurerm_kubernetes_cluster" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.ContainerService/managedClusters/opengeni-test-aks"
    }
  }

  mock_resource "azurerm_resource_group" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test"
    }
  }

  mock_resource "azurerm_container_registry" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.ContainerRegistry/registries/opengenitestacr"
    }
  }

  mock_resource "azurerm_public_ip" {
    defaults = {
      id         = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Network/publicIPAddresses/opengeni-test-aks-egress-ip"
      ip_address = "203.0.113.10"
    }
  }

  mock_resource "azurerm_key_vault" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.KeyVault/vaults/opengenitestkv"
    }
  }

  mock_resource "azurerm_storage_account" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Storage/storageAccounts/opengenitestfiles"
    }
  }

  mock_resource "azurerm_storage_container" {
    defaults = {
      id = "https://opengenitestfiles.blob.core.windows.net/opengeni-files"
    }
  }

  mock_resource "azurerm_postgresql_flexible_server" {
    override_during = plan
    defaults = {
      backup_retention_days = 10
      id                    = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.DBforPostgreSQL/flexibleServers/opengeni-test-postgres"
    }
  }

  mock_resource "azurerm_log_analytics_workspace" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.OperationalInsights/workspaces/opengeni-test-logs"
    }
  }

  mock_resource "azurerm_application_insights" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Insights/components/opengeni-test-appinsights"
    }
  }

  mock_resource "azurerm_application_insights_standard_web_test" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Insights/webTests/opengeni-test-healthz"
    }
  }

  mock_resource "azurerm_monitor_action_group" {
    defaults = {
      id = "/subscriptions/test/resourceGroups/rg-opengeni-test/providers/Microsoft.Insights/actionGroups/opengeni-test-alerts"
    }
  }
}

variables {
  create_acr_pull_role_assignment = false
  deployment_phase                = "bootstrap"
  name_prefix                     = "opengeni-test"
  resource_group_name             = "rg-opengeni-test"
  postgres                        = { mode = "managed" }
}

run "old_versions_are_kept_by_default" {
  command = plan
  assert {
    condition     = length(azurerm_storage_management_policy.old_versions) == 0
    error_message = "An upgrade must not start removing old file versions."
  }
  assert {
    condition     = one(azurerm_storage_account.files[0].blob_properties[0].delete_retention_policy).days == 7 && one(azurerm_storage_account.files[0].blob_properties[0].container_delete_retention_policy).days == 7
    error_message = "The default soft delete must stay at seven days."
  }
}

run "a_window_moves_old_versions_into_soft_delete_for_that_long" {
  command = plan
  variables { object_storage = { mode = "managed", old_version_retention_days = 14 } }
  assert {
    condition     = one(azurerm_storage_account.files[0].blob_properties[0].delete_retention_policy).days == 14
    error_message = "Soft delete provides the recovery window, so it must equal the setting."
  }
  assert {
    condition     = one(azurerm_storage_account.files[0].blob_properties[0].container_delete_retention_policy).days == 7
    error_message = "Container recovery keeps its own setting."
  }
  assert {
    condition     = one(one(azurerm_storage_management_policy.old_versions[0].rule).filters).prefix_match == toset(["opengeni-files/"])
    error_message = "The rule must be limited to the files container."
  }
  assert {
    condition     = one(azurerm_storage_management_policy.old_versions[0].rule).enabled && one(one(azurerm_storage_management_policy.old_versions[0].rule).filters).blob_types == toset(["blockBlob"])
    error_message = "The rule must be on and cover the block blobs Opengeni writes."
  }
  assert {
    condition     = one(one(one(azurerm_storage_management_policy.old_versions[0].rule).actions).version).delete_after_days_since_creation == 1 && length(one(one(azurerm_storage_management_policy.old_versions[0].rule).actions).base_blob) == 0 && length(one(one(azurerm_storage_management_policy.old_versions[0].rule).actions).snapshot) == 0
    error_message = "The rule must act on old versions only, never on current files."
  }
}

run "a_window_shorter_than_soft_delete_is_refused" {
  command = plan
  variables { object_storage = { mode = "managed", delete_retention_days = 30, old_version_retention_days = 14 } }
  expect_failures = [var.object_storage]
}

run "a_window_shorter_than_seven_days_is_refused" {
  command = plan
  variables { object_storage = { mode = "managed", old_version_retention_days = 6 } }
  expect_failures = [var.object_storage]
}

run "a_window_that_is_not_a_whole_number_is_refused" {
  command = plan
  variables { object_storage = { mode = "managed", old_version_retention_days = 14.5 } }
  expect_failures = [var.object_storage]
}

run "a_window_longer_than_a_year_is_refused" {
  command = plan
  variables { object_storage = { mode = "managed", old_version_retention_days = 366 } }
  expect_failures = [var.object_storage]
}

run "a_window_without_versioning_is_refused" {
  command = plan
  variables { object_storage = { mode = "managed", versioning_enabled = false, old_version_retention_days = 14 } }
  expect_failures = [var.object_storage]
}

run "a_window_on_external_storage_is_refused" {
  command = plan
  variables { object_storage = { mode = "external", old_version_retention_days = 14 } }
  expect_failures = [var.object_storage]
}

run "a_window_shorter_than_database_backups_is_refused" {
  command = plan
  variables { object_storage = { mode = "managed", old_version_retention_days = 8 } }
  expect_failures = [azurerm_postgresql_flexible_server.this]
}

run "an_external_database_does_not_limit_the_window" {
  command = plan
  variables {
    object_storage = { mode = "managed", old_version_retention_days = 8 }
    postgres       = { mode = "external", external_database_url = "postgres://localhost/opengeni" }
  }
  assert {
    condition     = length(azurerm_storage_management_policy.old_versions) == 1
    error_message = "Terraform cannot read an external database's retention, so the window applies as set."
  }
}
