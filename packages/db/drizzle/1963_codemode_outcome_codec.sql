-- deployment-mode: rolling
-- Existing and previous-binary writes have NULL codec version and retain the
-- exact same size check. The new check implies the old one for every old row,
-- so there is no reason to scan the journal while holding its DDL lock.
ALTER TABLE session_attempt_codemode_calls
  ADD COLUMN outcome_codec_version integer,
  ADD CONSTRAINT session_attempt_codemode_calls_result_storage_check CHECK (
    result IS NULL OR (
      jsonb_typeof(result) = 'object'
      AND octet_length(result::text) BETWEEN 2 AND
        CASE WHEN outcome_codec_version = 1 THEN 134217728 ELSE 16777216 END
    )
  ) NOT VALID,
  DROP CONSTRAINT session_attempt_codemode_calls_result_size_check;

COMMENT ON COLUMN session_attempt_codemode_calls.outcome_codec_version IS
  'NULL preserves literal legacy bytes. Version 1 encodes the terminal result and diagnostics atomically. The versioned storage bound allows UTF-16/base64 and per-string tags; the logical result limit remains 16 MiB.';
