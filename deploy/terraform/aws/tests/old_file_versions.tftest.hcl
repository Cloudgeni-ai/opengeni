mock_provider "aws" {
  mock_resource "aws_eks_cluster" {
    override_during = plan
    defaults = {
      identity   = [{ oidc = [{ issuer = "https://oidc.eks.us-east-1.amazonaws.com/id/test" }] }]
      vpc_config = { cluster_security_group_id = "sg-0c1a5e7c1a5e7c1a5" }
    }
  }
  mock_resource "aws_db_instance" {
    override_during = plan
    defaults        = { backup_retention_period = 10 }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
}
mock_provider "tls" {
  mock_data "tls_certificate" {
    defaults = { certificates = [{ sha1_fingerprint = "0000000000000000000000000000000000000000" }] }
  }
}
variables {
  deployment_phase = "bootstrap"
  postgres         = { mode = "managed" }
}

run "old_versions_are_kept_by_default" {
  command = plan
  assert {
    condition     = length(aws_s3_bucket_lifecycle_configuration.files[0].rule) == 1 && aws_s3_bucket_lifecycle_configuration.files[0].rule[0].id == "abort-incomplete-multipart-uploads" && length(aws_s3_bucket_lifecycle_configuration.files[0].rule[0].noncurrent_version_expiration) == 0
    error_message = "An upgrade must not start removing old file versions."
  }
}

run "the_old_unused_input_still_removes_nothing" {
  command = plan
  variables { object_storage = { mode = "managed", noncurrent_expiration_days = 30 } }
  assert {
    condition     = length(aws_s3_bucket_lifecycle_configuration.files[0].rule) == 1 && aws_s3_bucket_lifecycle_configuration.files[0].rule[0].id == "abort-incomplete-multipart-uploads" && length(aws_s3_bucket_lifecycle_configuration.files[0].rule[0].noncurrent_version_expiration) == 0
    error_message = "noncurrent_expiration_days never had an effect and must not start deleting files."
  }
  expect_failures = [check.noncurrent_expiration_days_has_no_effect]
}

run "a_window_expires_old_versions_only" {
  command = plan
  variables { object_storage = { mode = "managed", old_version_retention_days = 14 } }
  assert {
    condition     = length(aws_s3_bucket_lifecycle_configuration.files[0].rule) == 2 && aws_s3_bucket_lifecycle_configuration.files[0].rule[1].status == "Enabled" && one(aws_s3_bucket_lifecycle_configuration.files[0].rule[1].noncurrent_version_expiration).noncurrent_days == 14
    error_message = "The setting must expire old versions after the window."
  }
  assert {
    condition     = length(aws_s3_bucket_lifecycle_configuration.files[0].rule[1].filter) == 1 && length(aws_s3_bucket_lifecycle_configuration.files[0].rule[1].filter[0].tag) == 0 && length(aws_s3_bucket_lifecycle_configuration.files[0].rule[1].filter[0].and) == 0
    error_message = "The rule must not be limited to tagged files."
  }
  assert {
    condition     = one(aws_s3_bucket_lifecycle_configuration.files[0].rule[1].expiration).expired_object_delete_marker
    error_message = "The rule must also clear a delete marker that has no old version left."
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
  expect_failures = [aws_db_instance.postgres]
}

run "an_external_database_does_not_limit_the_window" {
  command = plan
  variables {
    object_storage = { mode = "managed", old_version_retention_days = 8 }
    postgres       = { mode = "external", external_database_url = "postgres://localhost/opengeni" }
  }
  assert {
    condition     = length(aws_s3_bucket_lifecycle_configuration.files[0].rule) == 2
    error_message = "Terraform cannot read an external database's retention, so the window applies as set."
  }
}
