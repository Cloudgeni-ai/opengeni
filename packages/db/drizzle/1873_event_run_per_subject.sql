-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: the check is on a column added in this same statement, so every existing row holds NULL and passes, and scheduled_task_event_settings holds one row per automation.
-- An automation's event run policy can start one run per subject (a pull
-- request, an issue, a thread) and wait for a quiet period before it does,
-- so a burst of pushes to one pull request becomes one review, while events
-- about different subjects start separate runs. A subject's next run also
-- waits while the chat of its previous run is still working.
--
--   run_per_subject  events about different subjects start separate runs
--   quiet_seconds    start a run only once no new event about it arrived for
--                    this long (at most three times this after the first);
--                    null keeps the fixed settle delay after the first event
--
-- Rolling: a NOT NULL column with a constant default and a nullable column
-- (no table rewrite, no backfill). The previous release never reads them and
-- keeps batching every pending event into one run, which is what the defaults
-- mean.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE scheduled_task_event_settings
  ADD COLUMN run_per_subject boolean NOT NULL DEFAULT false,
  ADD COLUMN quiet_seconds integer
    CONSTRAINT scheduled_task_event_settings_quiet_seconds_check
    CHECK (quiet_seconds IS NULL OR (quiet_seconds >= 0 AND quiet_seconds <= 900));

COMMENT ON COLUMN scheduled_task_event_settings.run_per_subject IS
  'Events about different subjects start separate runs; a subject waits while its previous run''s chat works.';
COMMENT ON COLUMN scheduled_task_event_settings.quiet_seconds IS
  'Start a run once no new event about it arrived for this many seconds; null keeps the fixed settle delay.';
