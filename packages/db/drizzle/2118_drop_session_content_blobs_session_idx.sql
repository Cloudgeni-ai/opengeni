-- deployment-mode: rolling
-- session_content_blobs_session_created_idx (2116) leads with the same column
-- and serves the same lookups, so every blob written maintains one index less.
-- The previous release's queries work with either.
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS session_content_blobs_session_idx;
