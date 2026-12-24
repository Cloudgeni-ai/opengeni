-- deployment-mode: rolling
-- A person's approval, or answer to an MCP server's question, starts a paused
-- call in a later attempt. When that attempt ends before the call's result is
-- stored, the next one must know that the call may have run. A nullable column
-- without default or check is a catalog-only change; the previous release never
-- writes it.
ALTER TABLE session_pending_tool_calls
  ADD COLUMN IF NOT EXISTS resume_started_at timestamptz;
COMMENT ON COLUMN session_pending_tool_calls.resume_started_at IS
  'When an attempt started this paused call after its approval or answer, written before the call runs. A call with this set and no result is never started again; its outcome is unknown.';
