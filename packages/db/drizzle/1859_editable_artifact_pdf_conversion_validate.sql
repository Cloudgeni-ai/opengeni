-- deployment-mode: rolling
-- Validates 1858's source_job_id check in its own transaction, so the scan
-- holds only SHARE UPDATE EXCLUSIVE and never blocks job inserts, claims or
-- settlements. Every row written before 1858 has a NULL source_job_id, which
-- the check accepts, and 1858 already enforces it on new writes.
SET LOCAL lock_timeout = '5s';

ALTER TABLE editable_artifact_materialization_jobs
  VALIDATE CONSTRAINT editable_artifact_materialization_jobs_source_chk;
