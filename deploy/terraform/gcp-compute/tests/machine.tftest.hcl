# The host template by machine type: a nested host keeps the template it
# had; a bare-metal host leaves out what bare-metal machine types reject
# (advanced machine features, Shielded VM, a minimum CPU platform) and boots
# from Hyperdisk; threads per core is set on either kind when asked for; and
# a shared machine names its sandboxes' share of memory.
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
  base_image_ref        = "docker.io/library/ubuntu:24.04@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  control_url           = "https://compute-control.example.com:8443"
  control_source_ranges = ["10.0.0.0/8"]
}

run "a_nested_host_keeps_its_template" {
  command = plan
  assert {
    condition     = length(google_compute_instance_template.host.advanced_machine_features) == 1 && google_compute_instance_template.host.advanced_machine_features[0].enable_nested_virtualization == true
    error_message = "A nested host turns nested virtualization on."
  }
  assert {
    condition     = google_compute_instance_template.host.advanced_machine_features[0].threads_per_core == null
    error_message = "Without threads_per_core the machine type's default stands."
  }
  assert {
    condition     = length(google_compute_instance_template.host.shielded_instance_config) == 1 && google_compute_instance_template.host.min_cpu_platform == "Intel Cascade Lake"
    error_message = "A nested host is still a Shielded VM on its minimum CPU platform."
  }
  assert {
    condition     = [for disk in google_compute_instance_template.host.disk : disk.disk_type if disk.boot] == ["pd-balanced"]
    error_message = "The boot disk stays pd-balanced by default."
  }
  assert {
    condition     = google_compute_instance_template.host.metadata["compute-machine"] == "dedicated" && google_compute_instance_template.host.metadata["compute-memory-total-mib"] == ""
    error_message = "By default compute has the machine and all of its memory."
  }
}

run "a_nested_host_can_turn_simultaneous_multithreading_off" {
  command = plan
  variables {
    threads_per_core = 1
  }
  assert {
    condition     = google_compute_instance_template.host.advanced_machine_features[0].enable_nested_virtualization == true && google_compute_instance_template.host.advanced_machine_features[0].threads_per_core == 1
    error_message = "A nested host with threads_per_core = 1 sets both."
  }
}

run "a_bare_metal_host_leaves_out_what_bare_metal_rejects" {
  command = plan
  variables {
    machine_type     = "c4d-highmem-384-metal"
    nested           = false
    min_cpu_platform = ""
    shielded_vm      = false
    boot_disk_type   = "hyperdisk-balanced"
  }
  assert {
    condition     = length(google_compute_instance_template.host.advanced_machine_features) == 0
    error_message = "A bare-metal host without threads_per_core writes no advanced machine features."
  }
  assert {
    condition     = length(google_compute_instance_template.host.shielded_instance_config) == 0
    error_message = "A bare-metal host is not a Shielded VM."
  }
  assert {
    condition     = google_compute_instance_template.host.min_cpu_platform == null
    error_message = "An empty min_cpu_platform names none."
  }
  assert {
    condition     = [for disk in google_compute_instance_template.host.disk : disk.disk_type if disk.boot] == ["hyperdisk-balanced"]
    error_message = "The boot disk takes boot_disk_type."
  }
}

run "a_host_that_does_not_nest_can_still_set_threads_per_core" {
  command = plan
  variables {
    nested           = false
    threads_per_core = 1
  }
  assert {
    condition     = length(google_compute_instance_template.host.advanced_machine_features) == 1 && google_compute_instance_template.host.advanced_machine_features[0].enable_nested_virtualization == false && google_compute_instance_template.host.advanced_machine_features[0].threads_per_core == 1
    error_message = "threads_per_core writes the block with nested virtualization off."
  }
}

run "a_shared_machine_names_its_memory_share" {
  command = plan
  variables {
    machine          = "shared"
    memory_total_mib = 2400000
  }
  assert {
    condition     = google_compute_instance_template.host.metadata["compute-machine"] == "shared" && google_compute_instance_template.host.metadata["compute-memory-total-mib"] == "2400000"
    error_message = "A shared machine's template names it and the sandboxes' share of memory."
  }
}

run "a_shared_machine_needs_a_memory_share" {
  command = plan
  variables {
    machine = "shared"
  }
  expect_failures = [google_compute_instance_template.host]
}
