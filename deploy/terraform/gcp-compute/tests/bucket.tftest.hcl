# The hosts' bucket access with host_objects_by_prefix. Plans only,
# against mocked providers: nothing is created.

mock_provider "google" {
  override_data {
    target = data.google_compute_machine_types.host
    values = {
      machine_types = [{ memory_mb = 65536 }]
    }
  }
}

mock_provider "tls" {}

variables {
  project_id     = "example-compute-project"
  archive_bucket = "example-compute-archive"
  host_bundle = {
    url    = "gs://example-compute-releases/compute-host.tar.gz"
    sha256 = "0000000000000000000000000000000000000000000000000000000000000000"
  }
  base_image_ref         = "docker.io/library/ubuntu:24.04@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  control_url            = "https://compute-control.example.com:8443"
  control_source_ranges  = ["10.0.0.0/8"]
  host_objects_by_prefix = true
}

run "a_prefix_given_with_its_slash_names_the_same_objects" {
  command = plan

  variables {
    archive_prefix = "archive/"
  }

  assert {
    condition     = strcontains(google_storage_bucket_iam_member.host_archive_objects[0].condition[0].expression, "/objects/archive/\")")
    error_message = "the condition does not name the objects under archive/"
  }

  assert {
    condition     = !strcontains(google_storage_bucket_iam_member.host_archive_objects[0].condition[0].expression, "archive//")
    error_message = "the condition names archive//, which holds nothing"
  }
}

run "the_default_prefix_names_its_objects" {
  command = plan

  assert {
    condition     = strcontains(google_storage_bucket_iam_member.host_archive_objects[0].condition[0].expression, "/objects/archive/\")")
    error_message = "the condition does not name the objects under archive/"
  }
}

run "repeated_slashes_inside_a_prefix_name_the_objects_the_client_uses" {
  command = plan

  variables {
    archive_prefix = "/archive//staging/"
  }

  assert {
    condition     = strcontains(google_storage_bucket_iam_member.host_archive_objects[0].condition[0].expression, "/objects/archive/staging/\")")
    error_message = "the condition does not name the objects under archive/staging/"
  }
}

run "an_empty_prefix_is_refused" {
  command = plan

  variables {
    archive_prefix = "/"
  }

  expect_failures = [google_storage_bucket_iam_member.host_archive_objects]
}
