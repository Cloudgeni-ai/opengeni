mock_provider "google" {}
variables {
  project_id       = "test-opengeni-project"
  deployment_phase = "bootstrap"
}
run "runtime_access_is_bound_to_the_runtime_secret" {
  command = plan
  assert {
    condition     = google_secret_manager_secret_iam_member.runtime_secret_accessor.project == var.project_id && google_secret_manager_secret_iam_member.runtime_secret_accessor.secret_id == google_secret_manager_secret.runtime.secret_id && google_secret_manager_secret_iam_member.runtime_secret_accessor.role == "roles/secretmanager.secretAccessor"
    error_message = "Runtime secret access must be scoped to this deployment's single secret."
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.runtime_readable_secrets) == 0
    error_message = "No other secret is readable unless the operator names it."
  }
}

run "operator_named_secrets_are_bound_individually" {
  command = plan
  variables { runtime_readable_secret_ids = ["opengeni-database", "opengeni-temporal"] }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.runtime_readable_secrets) == 2 && google_secret_manager_secret_iam_member.runtime_readable_secrets["opengeni-database"].secret_id == "opengeni-database" && google_secret_manager_secret_iam_member.runtime_readable_secrets["opengeni-temporal"].role == "roles/secretmanager.secretAccessor"
    error_message = "Each named secret gets its own secret-level binding."
  }
}

run "wildcard_or_resource_name_secret_ids_are_rejected" {
  command = plan
  variables { runtime_readable_secret_ids = ["projects/p/secrets/*"] }
  expect_failures = [var.runtime_readable_secret_ids]
}

run "the_runtime_secret_is_not_bound_twice" {
  command = plan
  variables { runtime_readable_secret_ids = ["opengeni-runtime"] }
  expect_failures = [var.runtime_readable_secret_ids]
}

# Orchestrator engine (docs/postgres-orchestrator.md). Defaults keep the
# Temporal wiring exactly as before; postgres with temporal.mode none carries
# no Temporal settings.
run "default_orchestrator_keeps_temporal_wiring" {
  command = plan
  assert {
    condition = (
      contains(keys(output.helm_set_values), "config.OPENGENI_TEMPORAL_HOST") &&
      output.helm_set_values["config.OPENGENI_TEMPORAL_NAMESPACE"] == "default" &&
      output.helm_set_values["config.OPENGENI_TEMPORAL_TASK_QUEUE"] == "opengeni-runs-ts" &&
      length([for key in keys(output.helm_set_values) : key if startswith(key, "orchestrator.")]) == 0
    )
    error_message = "Default plans must keep the Temporal Helm values and add no orchestrator values."
  }
}

run "postgres_orchestrator_without_temporal" {
  command = plan
  variables {
    orchestrator = { backend = "postgres" }
    temporal     = { mode = "none" }
  }
  assert {
    condition = (
      length([for key in keys(output.helm_set_values) : key if strcontains(key, "TEMPORAL")]) == 0 &&
      output.helm_set_values["orchestrator.backend"] == "postgres" &&
      !contains(keys(output.helm_set_values), "orchestrator.drain") &&
      output.temporal_host == null
    )
    error_message = "A Postgres-only plan must carry orchestrator.backend and no Temporal settings."
  }
}

run "postgres_orchestrator_can_keep_temporal_for_draining" {
  command = plan
  variables {
    orchestrator = { backend = "postgres", drain = "true" }
    temporal     = { mode = "officialChart" }
  }
  assert {
    condition = (
      output.helm_set_values["config.OPENGENI_TEMPORAL_HOST"] == "opengeni-temporal-frontend.opengeni-platform.svc.cluster.local:7233" &&
      output.helm_set_values["orchestrator.backend"] == "postgres" &&
      output.helm_set_values["orchestrator.drain"] == "true"
    )
    error_message = "A cutover plan must keep the Temporal endpoint beside the Postgres orchestrator."
  }
}

run "temporal_none_requires_the_postgres_orchestrator" {
  command = plan
  variables { temporal = { mode = "none" } }
  expect_failures = [var.temporal]
}

run "unknown_orchestrator_backend_is_rejected" {
  command = plan
  variables { orchestrator = { backend = "dbos" } }
  expect_failures = [var.orchestrator]
}
