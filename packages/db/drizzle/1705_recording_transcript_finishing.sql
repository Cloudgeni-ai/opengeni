-- deployment-mode: rolling
-- A meeting transcript can be replaced while it is still being made. The
-- worker sets finishing_at right before it charges and saves a version, and a
-- replace never supersedes a version with it set, so a version that was
-- charged is always kept.
--
-- Rolling: a nullable column without a default (no table rewrite). The
-- previous release never reads it, and refuses every replace of a pending
-- version anyway.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE recording_transcript_versions
  ADD COLUMN finishing_at timestamptz;

COMMENT ON COLUMN recording_transcript_versions.finishing_at IS
  'When the worker began charging and saving this version; a version with it set is never replaced.';
