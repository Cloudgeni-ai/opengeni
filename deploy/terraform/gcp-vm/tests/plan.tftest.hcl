# Checks with a mocked provider: no Google Cloud project needed.
#   terraform test
mock_provider "google" {
  mock_resource "google_compute_address" {
    defaults = { address = "198.51.100.7" }
  }
  mock_resource "google_service_account" {
    defaults = { email = "machine@my-project.iam.gserviceaccount.com", member = "serviceAccount:machine@my-project.iam.gserviceaccount.com" }
  }
}

variables {
  project       = "my-project"
  region        = "europe-west4"
  zone          = "europe-west4-a"
  allowed_cidrs = ["203.0.113.10/32"]
  admin_email   = "admin@example.com"
  host_count    = 2
  host_bundle   = { path = "tests/plan.tftest.hcl", sha256 = "0000000000000000000000000000000000000000000000000000000000000000" }
  opengeni_ref  = "9c7a53250764babc178d31eb90f50c14f2d2bd73"
  images = {
    opengeni_tag        = "canary"
    compute_control_tag = "sha-test"
    sandbox             = "ghcr.io/cloudgeni-ai/opengeni-sandbox@sha256:00"
    desktop             = "ghcr.io/cloudgeni-ai/opengeni-desktop@sha256:00"
    host_base           = "docker.io/library/ubuntu:24.04@sha256:00"
  }
}

run "hosts_get_nested_virtualization_and_their_own_identity" {
  command = apply

  assert {
    condition     = alltrue([for h in google_compute_instance.host : h.advanced_machine_features[0].enable_nested_virtualization])
    error_message = "every host must launch with nested virtualization"
  }
  assert {
    condition     = length(google_service_account.host) == 2 && google_compute_instance.host[0].service_account[0].email == google_service_account.host[0].email && google_compute_instance.host[1].service_account[0].email == google_service_account.host[1].email
    error_message = "each host runs as its own service account"
  }
  assert {
    condition     = [for m in google_secret_manager_secret_iam_member.host : m.member] == [for a in google_service_account.host : a.member] && [for m in google_secret_manager_secret_iam_member.host : m.secret_id] == [for s in google_secret_manager_secret.host : s.id]
    error_message = "each host reads only its own certificate secret"
  }
  assert {
    condition     = alltrue([for h in google_compute_instance.host : h.metadata["enable-guest-attributes"] == "TRUE" && h.zone == "europe-west4-a"])
    error_message = "hosts record their boots in guest attributes, in the chosen zone"
  }
}

run "refuses_open_access" {
  command = plan

  variables {
    allowed_cidrs = ["0.0.0.0/0"]
  }

  expect_failures = [var.allowed_cidrs]
}

run "stack_takes_config_from_the_bucket" {
  command = apply

  assert {
    condition     = length(google_compute_instance.stack.advanced_machine_features) == 0 && length(google_compute_instance.stack.attached_disk) == 0 && strcontains(local.user_data["stack"], "export CONFIG='stack/opengeni-vm.env bootstrap/opengeni-vm.sh'\n")
    error_message = "a stack that runs no sandboxes has no state disk and no nested virtualization"
  }
  assert {
    condition     = google_storage_bucket_object.stack_env.name == "stack/opengeni-vm.env" && strcontains(google_storage_bucket_object.stack_env.content, "export SETUP_CODE_SECRET='${google_secret_manager_secret.setup_code.id}'") && google_storage_bucket_object.opengeni_vm_script.name == "bootstrap/opengeni-vm.sh"
    error_message = "the stack's configuration and install script are delivered through the bucket"
  }
  assert {
    condition     = strcontains(google_storage_bucket_object.stack_env.content, "export ARCHIVE='gs://opengeni-deploy-") && strcontains(google_storage_bucket_object.stack_env.content, "export DOMAIN='198-51-100-7.sslip.io'")
    error_message = "the stack archives to the bucket and serves under its address's sslip.io name"
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.stack) == 6 && alltrue([for m in google_secret_manager_secret_iam_member.stack : contains(concat(google_secret_manager_secret.host[*].id, google_secret_manager_secret.setup_code[*].id), m.secret_id)])
    error_message = "the stack reads and replaces exactly the hosts' certificates and the setup code"
  }
  assert {
    condition     = strcontains(google_storage_bucket_object.stack_env.content, "export ADMIN_EMAIL='admin@example.com'")
    error_message = "the stack lets admin_email create the first account"
  }
  assert {
    condition     = output.setup_code_command == "gcloud secrets versions access latest --project my-project --secret opengeni-setup-code"
    error_message = "the operator can read the setup code"
  }
}

run "refuses_more_than_one_admin_email" {
  command = plan

  variables {
    admin_email = "a@example.com,b@example.com"
  }

  expect_failures = [var.admin_email]
}

# The app refuses internationalized addresses at startup, so Terraform does.
run "refuses_an_admin_email_the_app_refuses" {
  command = plan

  variables {
    admin_email = "ädmin@example.com"
  }

  expect_failures = [var.admin_email]
}

run "refuses_no_admin_email" {
  command = plan

  variables {
    admin_email = ""
  }

  expect_failures = [var.admin_email]
}

run "each_machine_reads_only_its_own_settings" {
  command = apply

  assert {
    condition     = strcontains(google_storage_bucket_iam_member.reads["opengeni-host-1"].condition[0].expression, "/objects/hosts/opengeni-host-1.env\"") && !strcontains(google_storage_bucket_iam_member.reads["opengeni-host-1"].condition[0].expression, "opengeni-host-2")
    error_message = "a host reads only its own settings"
  }
  assert {
    condition     = alltrue([for r in google_storage_bucket_iam_member.reads : strcontains(r.condition[0].expression, "/objects/bootstrap/sync.sh\"") && strcontains(r.condition[0].expression, "/objects/bootstrap/cloud/gcp.sh\"")]) && keys(google_storage_bucket_object.runner) == ["bootstrap/cloud/gcp.sh", "bootstrap/sync.sh"]
    error_message = "every machine reads the runner and the adapter, which the bucket holds"
  }
  assert {
    condition     = !strcontains(google_storage_bucket_iam_member.reads["stack"].condition[0].expression, "hosts/") && strcontains(google_storage_bucket_iam_member.reads["stack"].condition[0].expression, "/objects/stack/opengeni-vm.env\"")
    error_message = "a stack that runs no sandboxes reads no host's settings"
  }
  assert {
    condition     = keys(google_storage_bucket_iam_member.archive) == ["opengeni-host-1", "opengeni-host-2", "stack"] && alltrue([for m in google_storage_bucket_iam_member.archive : strcontains(m.condition[0].expression, "/objects/fleet/\")") && m.role == "roles/storage.objectUser"])
    error_message = "the hosts and the stack use the archive, and only the archive"
  }
  assert {
    condition     = google_storage_bucket.main.uniform_bucket_level_access && google_storage_bucket.main.public_access_prevention == "enforced"
    error_message = "the bucket takes conditions (uniform access) and is never public"
  }
}

run "hosts_upgrade_in_place_from_the_bucket" {
  command = apply

  assert {
    condition     = [for o in google_storage_bucket_object.host_env : o.name] == ["hosts/opengeni-host-1.env", "hosts/opengeni-host-2.env"] && strcontains(google_storage_bucket_object.host_env[0].content, "export HOST_NAME='opengeni-host-1'") && strcontains(google_storage_bucket_object.host_env[0].content, "export CONTROL_URL='https://10.80.0.10:30843'") && google_storage_bucket_object.sandbox_host_script.name == "bootstrap/sandbox-host.sh"
    error_message = "each host's settings and the install script are delivered through the bucket"
  }
  assert {
    condition     = strcontains(google_storage_bucket_object.host_env[0].content, "export ADVERTISE='private'") && strcontains(google_storage_bucket_object.host_env[0].content, "export PUBLIC_IP='198.51.100.7'") && strcontains(google_storage_bucket_object.host_env[0].content, "export SHARED=''")
    error_message = "hosts behind the stack are dialled privately, block their own public address to guests and own their machine"
  }
  assert {
    condition     = alltrue([for o in google_storage_bucket_object.host_env : !strcontains(o.content, "HOST_ARGS")])
    error_message = "without host_args the hosts get no HOST_ARGS"
  }
}

run "host_args_reach_every_host" {
  command   = apply
  state_key = "reach"

  variables {
    host_count                 = 1
    opengeni_vm_runs_sandboxes = true
    stack_instance_type        = "n2-standard-8"
    host_args                  = "--reach api.internal.example.com:443 --reach 10.80.5.20:5432"
  }

  assert {
    condition     = alltrue([for o in concat(google_storage_bucket_object.host_env, google_storage_bucket_object.vm_host_env) : endswith(o.content, "export SHARED='${o.name == "hosts/opengeni-vm.env" ? "1" : ""}'\nexport HOST_ARGS='--reach api.internal.example.com:443 --reach 10.80.5.20:5432'\n")]) && length(google_storage_bucket_object.vm_host_env) == 1
    error_message = "every host's settings, the stack machine's own included, carry host_args as HOST_ARGS"
  }
}

run "refuses_host_args_with_shell_characters" {
  command = plan

  variables {
    host_args = "--reach x:443'; reboot; '"
  }

  expect_failures = [var.host_args]
}

run "refuses_host_args_repeating_an_install_flag" {
  command = plan

  variables {
    host_args = "--reach api.internal.example.com:443 --memory-profile bare-metal"
  }

  expect_failures = [var.host_args]
}

run "identity_documents_open_https_to_everyone" {
  command = plan

  variables {
    public_identity_documents = true
  }

  assert {
    condition     = google_compute_firewall.stack_https.source_ranges == toset(["0.0.0.0/0"])
    error_message = "the identity documents need HTTPS open to everyone (Caddy still limits the rest)"
  }
}

run "a_new_model_key_reaches_the_stack" {
  command = apply

  variables {
    model = { base_url = "https://models.example/v1", name = "m", api_key = "k" }
  }

  assert {
    condition     = strcontains(google_storage_bucket_object.stack_env.content, "export MODEL_SECRET_VERSION='${google_secret_manager_secret_version.model[0].secret_data_wo_version}'") && strcontains(google_storage_bucket_object.stack_env.content, "export MODEL_SECRET='${google_secret_manager_secret.model[0].id}'")
    error_message = "the key's version is in the stack's settings, so a new key is applied"
  }
  assert {
    condition     = google_secret_manager_secret_iam_member.stack_model[0].role == "roles/secretmanager.secretAccessor"
    error_message = "the stack reads the model key"
  }
}

run "a_changed_model_key_is_known_at_plan" {
  command = plan

  variables {
    model = { base_url = "https://models.example/v1", name = "m", api_key = "k2" }
  }

  assert {
    condition     = strcontains(google_storage_bucket_object.stack_env.content, "export MODEL_SECRET_VERSION='${parseint(substr(sha256("k2"), 0, 8), 16)}'")
    error_message = "a new key's settings are known at plan, so one apply converges"
  }
}

run "company_domain_and_microsoft_sign_up_reach_the_stack" {
  command = apply

  variables {
    allowed_email_domains = ["example.com"]
    microsoft_sign_in     = { client_id = "00000000-0000-0000-0000-000000000001", client_secret = "s", only_microsoft_sign_up = true }
  }

  assert {
    condition     = strcontains(google_storage_bucket_object.stack_env.content, "export ALLOWED_EMAIL_DOMAINS='example.com'") && strcontains(google_storage_bucket_object.stack_env.content, "export MICROSOFT_CLIENT_ID='00000000-0000-0000-0000-000000000001'") && strcontains(google_storage_bucket_object.stack_env.content, "export MICROSOFT_TENANT_ID=''") && strcontains(google_storage_bucket_object.stack_env.content, "export MICROSOFT_SIGNUP_ONLY='true'")
    error_message = "the domains and Microsoft settings are in the stack's settings"
  }
  assert {
    condition     = strcontains(google_storage_bucket_object.stack_env.content, "export MICROSOFT_SECRET='${google_secret_manager_secret.microsoft[0].id}'") && strcontains(google_storage_bucket_object.stack_env.content, "export MICROSOFT_SECRET_VERSION='${google_secret_manager_secret_version.microsoft[0].secret_data_wo_version}'")
    error_message = "the client secret stays in its secret; its version is in the settings, so a new one is applied"
  }
  assert {
    condition     = google_secret_manager_secret_iam_member.stack_microsoft[0].role == "roles/secretmanager.secretAccessor"
    error_message = "the stack reads the Microsoft client secret"
  }
}

run "refuses_a_wildcard_domain" {
  command = plan

  variables {
    allowed_email_domains = ["*.example.com"]
  }

  expect_failures = [var.allowed_email_domains]
}

run "refuses_a_domain_without_microsoft_sign_in" {
  command = plan

  variables {
    allowed_email_domains = ["example.com"]
  }

  expect_failures = [var.allowed_email_domains]
}

run "a_shell_without_a_public_ssh_port" {
  command = apply

  assert {
    condition     = google_compute_firewall.ssh.source_ranges == toset(["35.235.240.0/20"]) && strcontains(output.shell_commands["stack"], "--tunnel-through-iap") && length(output.shell_commands) == 3
    error_message = "without a key SSH is open only to Identity-Aware Proxy, and every machine has a shell command"
  }
  assert {
    condition     = alltrue([for i in concat([google_compute_instance.stack], google_compute_instance.host) : i.metadata["enable-oslogin"] == "TRUE" && i.metadata["block-project-ssh-keys"] == "TRUE" && i.shielded_instance_config[0].enable_secure_boot && i.shielded_instance_config[0].enable_vtpm])
    error_message = "every machine boots with Shielded VM and takes shells through OS Login, never the project's SSH keys"
  }
  assert {
    condition     = google_compute_address.stack_internal.address_type == "INTERNAL" && google_compute_address.stack_internal.address == "10.80.0.10" && google_compute_instance.stack.network_interface[0].network_ip == google_compute_address.stack_internal.address
    error_message = "the stack's private address (the hosts' control URL) is reserved"
  }
}

run "an_ssh_key_opens_ssh_to_allowed_cidrs" {
  command   = apply
  state_key = "ssh"

  variables {
    ssh_public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyForTestsOnly operator"
  }

  assert {
    condition     = contains(google_compute_firewall.ssh.source_ranges, "203.0.113.10/32") && google_compute_instance.stack.metadata["ssh-keys"] == "ubuntu:ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyForTestsOnly operator"
    error_message = "the key is installed for ubuntu and SSH opens to allowed_cidrs"
  }
  assert {
    condition     = google_compute_instance.stack.metadata["enable-oslogin"] == "FALSE" && google_compute_instance.stack.metadata["block-project-ssh-keys"] == "TRUE"
    error_message = "the operator's key replaces OS Login; the project's keys stay blocked"
  }
}

run "refuses_a_new_zone_after_the_first_apply" {
  command = plan

  variables {
    zone = "europe-west4-b"
  }

  expect_failures = [terraform_data.fixed]
}

run "refuses_a_zone_outside_the_region" {
  command = plan

  variables {
    zone = "us-central1-a"
  }

  expect_failures = [var.zone]
}

run "refuses_a_new_name_prefix_after_the_first_apply" {
  command = plan

  variables {
    name_prefix = "renamed"
  }

  expect_failures = [terraform_data.fixed]
}

run "refuses_a_new_host_disk_size_after_the_first_apply" {
  command = plan

  variables {
    host_state_disk_gb = 150
  }

  expect_failures = [terraform_data.fixed]
}

run "refuses_a_stack_with_nowhere_to_run_sandboxes" {
  command = plan

  variables {
    host_count = 0
  }

  expect_failures = [google_compute_instance.stack]
}

run "one_machine_runs_opengeni_and_its_sandboxes" {
  command   = apply
  state_key = "one_vm"

  variables {
    host_count                 = 0
    opengeni_vm_runs_sandboxes = true
    stack_instance_type        = "n2-standard-8"
  }

  assert {
    condition     = length(google_compute_instance.host) == 0 && google_compute_instance.stack.advanced_machine_features[0].enable_nested_virtualization && google_compute_disk.vm_host_state[0].size == 100 && google_compute_instance.stack.attached_disk[0].device_name == "state"
    error_message = "the stack machine gets nested virtualization and a state disk"
  }
  assert {
    condition     = google_storage_bucket_object.vm_host_env[0].name == "hosts/opengeni-vm.env" && strcontains(google_storage_bucket_object.vm_host_env[0].content, "export PUBLIC_IP=''") && strcontains(google_storage_bucket_object.vm_host_env[0].content, "export HUGE_PCT='45'") && strcontains(google_storage_bucket_object.vm_host_env[0].content, "export CONTROL_URL='https://10.80.0.10:30843'") && strcontains(google_storage_bucket_object.vm_host_env[0].content, "export SHARED='1'")
    error_message = "its own host joins the local compute-control, keeps Opengeni's public address reachable, shares the machine and leaves memory to Opengeni"
  }
  assert {
    condition     = endswith(google_storage_bucket_object.vm_host_env[0].content, "export SHARED='1'\n")
    error_message = "without host_args its own host gets no HOST_ARGS"
  }
  assert {
    condition     = strcontains(google_storage_bucket_object.stack_env.content, "export HOST_SECRETS='opengeni-vm=${google_secret_manager_secret.vm_host[0].id}'")
    error_message = "the stack issues its own host's first certificate"
  }
  assert {
    condition     = strcontains(google_storage_bucket_iam_member.reads["stack"].condition[0].expression, "/objects/hosts/opengeni-vm.env\"") && strcontains(google_storage_bucket_iam_member.reads["stack"].condition[0].expression, "/objects/bundles/plan.tftest.hcl\"")
    error_message = "the stack reads its own host's settings, script and bundle"
  }
  assert {
    condition     = contains(google_compute_firewall.stack_https.source_ranges, "198.51.100.7/32") && google_compute_instance.stack.metadata["enable-guest-attributes"] == "TRUE"
    error_message = "sandboxes reach Opengeni's public names from the machine's own address"
  }
  assert {
    condition     = output.host_names == ["opengeni-vm"] && strcontains(local.user_data["stack"], "export CONFIG='stack/opengeni-vm.env bootstrap/opengeni-vm.sh,hosts/opengeni-vm.env bootstrap/sandbox-host.sh'")
    error_message = "the one host is the stack machine, which applies both roles"
  }
}

run "every_machine_gets_the_google_adapter" {
  command   = apply
  state_key = "one_vm"

  variables {
    host_count                 = 1
    opengeni_vm_runs_sandboxes = true
    stack_instance_type        = "n2-standard-8"
  }

  assert {
    condition     = alltrue([for u in values(local.user_data) : strcontains(u, "cat >/etc/opengeni/cloud.sh <<'OPENGENI_CLOUD'\n# Cloud adapter: Google Cloud.") && strcontains(u, "export BUCKET='opengeni-deploy-")])
    error_message = "every machine gets the Google Cloud adapter and its bucket"
  }
  assert {
    condition     = length(google_compute_instance.host) == 1 && output.host_names == ["opengeni-host-1", "opengeni-vm"] && strcontains(local.user_data["opengeni-host-1"], "export CONFIG='hosts/opengeni-host-1.env bootstrap/sandbox-host.sh'")
    error_message = "the stack machine can run sandboxes next to separate hosts"
  }
}

run "refuses_too_much_of_the_stack_for_sandboxes" {
  command   = plan
  state_key = "one_vm"

  variables {
    opengeni_vm_runs_sandboxes     = true
    opengeni_vm_huge_pages_percent = 85
  }

  expect_failures = [var.opengeni_vm_huge_pages_percent]
}
