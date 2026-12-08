# The authority hosts trust, as the instance template carries it. Plans
# only, against mocked providers: nothing is created.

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
  base_image_ref        = "docker.io/library/ubuntu:24.04@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  control_url           = "https://compute-control.example.com:8443"
  control_source_ranges = ["10.0.0.0/8"]
  # Certificates given without their last newline, as a variable often is.
  host_authority_pem          = "-----BEGIN CERTIFICATE-----\nCURRENT\n-----END CERTIFICATE-----"
  previous_host_authority_pem = "-----BEGIN CERTIFICATE-----\nPREVIOUS\n-----END CERTIFICATE-----"
}

run "two_authorities_are_trusted_each_on_lines_of_its_own" {
  command = plan

  assert {
    condition     = google_compute_instance_template.host.metadata["compute-host-authority"] == "-----BEGIN CERTIFICATE-----\nCURRENT\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nPREVIOUS\n-----END CERTIFICATE-----\n"
    error_message = "the trust bundle runs two certificates together"
  }
}

run "one_authority_is_trusted_as_given" {
  command = plan

  variables {
    previous_host_authority_pem = ""
  }

  assert {
    condition     = google_compute_instance_template.host.metadata["compute-host-authority"] == "-----BEGIN CERTIFICATE-----\nCURRENT\n-----END CERTIFICATE-----\n"
    error_message = "the trust bundle is not the one certificate"
  }
}

run "a_key_is_never_taken_for_the_authority" {
  command = plan

  variables {
    host_authority_pem = "-----BEGIN CERTIFICATE-----\nCURRENT\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n"
  }

  expect_failures = [var.host_authority_pem]
}
