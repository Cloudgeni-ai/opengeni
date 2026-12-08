-- deployment-mode: rolling
ALTER TABLE session_attempt_codemode_calls
  VALIDATE CONSTRAINT session_attempt_codemode_calls_result_storage_check;
