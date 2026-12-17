-- deployment-mode: rolling
-- Null identifies unstamped history, including writes by an older worker.
-- Neither the ordered item nor its file references are changed.
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '1min';

ALTER TABLE session_history_items ADD COLUMN IF NOT EXISTS pasted_text_projection jsonb;
COMMENT ON COLUMN session_history_items.pasted_text_projection IS
  'First projection by attachment index (inline, receipt, file). No file data or access rights. NULL for legacy rows.';
