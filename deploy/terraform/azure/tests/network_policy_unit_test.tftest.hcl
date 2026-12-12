# The network policy engine is opt-in. Unset must stay out of the cluster's
# network profile so an existing cluster is never reimaged or replaced by a
# default; set, it must reach AKS, because without an engine the sandbox
# egress NetworkPolicy is not enforced.
mock_provider "azurerm" {
  override_during = plan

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
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-opengeni-test/providers/Microsoft.ContainerService/managedClusters/opengeni-test-aks"
    }
  }
}

variables {
  create_acr_pull_role_assignment = false
  deployment_phase                = "bootstrap"
  name_prefix                     = "opengeni-test"
  resource_group_name             = "rg-opengeni-test"
}

run "network_policy_engine_is_not_configured_by_default" {
  command = plan

  assert {
    condition     = var.aks.network_policy == null
    error_message = "The default composition must not ask AKS for a network policy engine."
  }
}

run "calico_reaches_the_cluster_network_profile" {
  command = plan

  variables {
    aks = {
      network_policy = "calico"
    }
  }

  assert {
    condition     = azurerm_kubernetes_cluster.this.network_profile[0].network_policy == "calico"
    error_message = "aks.network_policy must reach the AKS network profile."
  }

  assert {
    condition     = azurerm_kubernetes_cluster.this.network_profile[0].network_plugin == "azure"
    error_message = "Installing a policy engine must not change the network plugin."
  }
}

run "azure_network_policy_manager_reaches_the_cluster_network_profile" {
  command = plan

  variables {
    aks = {
      network_policy = "azure"
    }
  }

  assert {
    condition     = azurerm_kubernetes_cluster.this.network_profile[0].network_policy == "azure"
    error_message = "aks.network_policy must reach the AKS network profile."
  }
}

run "cilium_needs_a_data_plane_this_module_does_not_manage" {
  command = plan

  variables {
    aks = {
      network_policy = "cilium"
    }
  }

  expect_failures = [var.aks]
}
