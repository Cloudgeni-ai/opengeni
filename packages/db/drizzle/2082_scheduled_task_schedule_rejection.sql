-- deployment-mode: rolling
-- A schedule reconciliation entry records the scheduler's permanent rejection
-- of the schedule it carries (rejected_entry_id = id), apart from its retry
-- deadline. A setup trigger reads as failed only from that record, never from
-- how long its entry has waited, so a long scheduler outage still reads as
-- pending. Any newer write re-keys the entry (a new id), so the record no
-- longer matches and the new schedule is tried as pending. Nullable and
-- unread by the previous release, which never rejects as permanent.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';
ALTER TABLE scheduled_task_schedule_outbox ADD COLUMN rejected_entry_id uuid;
COMMENT ON COLUMN scheduled_task_schedule_outbox.rejected_entry_id IS 'The entry id the scheduler permanently rejected; equal to id while this entry''s schedule stands rejected.';
