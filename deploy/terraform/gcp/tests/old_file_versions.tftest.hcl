mock_provider "google" {
  mock_resource "google_sql_database_instance" {
    override_during = plan
    defaults        = { settings = { backup_configuration = { transaction_log_retention_days = 10 } } }
  }
}
variables {
  project_id       = "test-opengeni-project"
  deployment_phase = "bootstrap"
  postgres         = { mode = "managed" }
}

run "old_versions_are_kept_by_default" {
  command = plan
  assert {
    condition     = length(google_storage_bucket.files[0].lifecycle_rule) == 0
    error_message = "An upgrade must not start removing old file versions."
  }
}

run "a_window_expires_old_versions_only" {
  command = plan
  variables { object_storage = { mode = "managed", old_version_retention_days = 14 } }
  assert {
    condition     = one(one(google_storage_bucket.files[0].lifecycle_rule).action).type == "Delete" && one(one(google_storage_bucket.files[0].lifecycle_rule).condition).days_since_noncurrent_time == 14
    error_message = "The setting must expire old versions after the window."
  }
  assert {
    condition     = one(one(google_storage_bucket.files[0].lifecycle_rule).condition).with_state == "ARCHIVED"
    error_message = "The rule must never match live files."
  }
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
  expect_failures = [google_sql_database_instance.postgres]
}

run "an_external_database_does_not_limit_the_window" {
  command = plan
  variables {
    object_storage = { mode = "managed", old_version_retention_days = 8 }
    postgres       = { mode = "external", external_database_url = "postgres://localhost/opengeni" }
  }
  assert {
    condition     = length(google_storage_bucket.files[0].lifecycle_rule) == 1
    error_message = "Terraform cannot read an external database's retention, so the window applies as set."
  }
}
