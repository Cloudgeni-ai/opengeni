# Both opt-ins leave the default fleet as it was, and each brings what it
# needs: federation its token APIs, pool, provider and binding; a regional
# group its region's operations permission.
mock_provider "google" {
  mock_data "google_compute_machine_types" {
    defaults = {
      machine_types = [{ name = "n2-standard-16", memory_mb = 65536, guest_cpus = 16 }]
    }
  }
}
mock_provider "tls" {}

variables {
  project_id     = "test-compute-project"
  region         = "europe-west4"
  zone           = "europe-west4-a"
  archive_bucket = "test-compute-archive"
  host_bundle = {
    url    = "gs://test-releases/compute-host.tar.gz"
    sha256 = "0000000000000000000000000000000000000000000000000000000000000000"
  }
  base_image_ref = "docker.io/library/ubuntu:24.04@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  control_url           = "https://compute-control.example.com:8443"
  control_source_ranges = ["10.0.0.0/8"]
}

run "the_default_fleet_is_one_zonal_group_with_no_federation" {
  command = plan
  assert {
    condition     = length(google_compute_instance_group_manager.hosts) == 1 && length(google_compute_region_instance_group_manager.hosts) == 0
    error_message = "Without distribution_policy_zones the hosts are one zonal group."
  }
  assert {
    condition     = output.host_group == "projects/test-compute-project/zones/europe-west4-a/instanceGroupManagers/opengeni-compute-hosts"
    error_message = "The zonal group's path is unchanged."
  }
  assert {
    condition     = !contains(google_project_iam_custom_role.control.permissions, "compute.regionOperations.get")
    error_message = "A zonal fleet's role is unchanged."
  }
  assert {
    condition     = length(google_iam_workload_identity_pool.control) == 0 && length(google_service_account_iam_member.control_federated) == 0
    error_message = "No federation unless control_federated_identity is set."
  }
  assert {
    condition     = !contains(keys(google_project_service.apis), "sts.googleapis.com") && !contains(keys(google_project_service.apis), "iamcredentials.googleapis.com")
    error_message = "No federation APIs are enabled without federation."
  }
}

run "federation_enables_its_token_apis_and_trusts_one_service_account" {
  command = plan
  variables {
    control_federated_identity = {
      issuer_uri      = "https://oidc.example.com/cluster/"
      namespace       = "opengeni"
      service_account = "opengeni-compute-control"
    }
  }
  assert {
    condition     = contains(keys(google_project_service.apis), "sts.googleapis.com") && contains(keys(google_project_service.apis), "iamcredentials.googleapis.com")
    error_message = "Federation needs the STS and IAM Credentials APIs."
  }
  assert {
    condition     = google_iam_workload_identity_pool_provider.control[0].attribute_condition == "assertion.sub == 'system:serviceaccount:opengeni:opengeni-compute-control'"
    error_message = "The provider takes tokens of the control service's Kubernetes service account only."
  }
  assert {
    condition     = length(google_service_account_iam_member.control_federated) == 1 && google_service_account_iam_member.control_federated[0].role == "roles/iam.workloadIdentityUser"
    error_message = "By default the federated principal impersonates the control service account."
  }
  assert {
    condition     = length(google_project_iam_member.control_group_federated) == 0 && length(google_storage_bucket_iam_member.control_objects_federated) == 0
    error_message = "An impersonating principal holds no role of its own."
  }
}

run "a_direct_federated_principal_holds_the_control_roles_itself" {
  command = plan
  variables {
    control_federated_identity = {
      issuer_uri      = "https://oidc.example.com/cluster/"
      namespace       = "opengeni"
      service_account = "opengeni-compute-control"
      impersonate     = false
    }
  }
  assert {
    condition     = length(google_service_account_iam_member.control_federated) == 0 && length(google_project_iam_member.control_group_federated) == 1 && length(google_service_account_iam_member.control_federated_acts_as_host) == 1 && length(google_storage_bucket_iam_member.control_objects_federated) == 1
    error_message = "Without impersonation the principal gets the group role, actAs on the hosts and the archive's objects."
  }
}

run "a_regional_group_spreads_over_its_zones" {
  command = plan
  variables {
    distribution_policy_zones = ["europe-west4-a", "europe-west4-b", "europe-west4-c"]
  }
  assert {
    condition     = length(google_compute_instance_group_manager.hosts) == 0 && length(google_compute_region_instance_group_manager.hosts) == 1
    error_message = "distribution_policy_zones makes one regional group."
  }
  assert {
    condition     = output.host_group == "projects/test-compute-project/regions/europe-west4/instanceGroupManagers/opengeni-compute-hosts"
    error_message = "The control service is given the regional group's path."
  }
  assert {
    condition     = contains(google_project_iam_custom_role.control.permissions, "compute.regionOperations.get")
    error_message = "A regional group's operations are the region's."
  }
  assert {
    condition     = google_compute_region_instance_group_manager.hosts[0].update_policy[0].instance_redistribution_type == "NONE"
    error_message = "The group never moves hosts between zones behind the control service's back."
  }
}

run "zones_outside_the_region_are_refused" {
  command = plan
  variables {
    distribution_policy_zones = ["us-central1-a"]
  }
  expect_failures = [var.distribution_policy_zones]
}
