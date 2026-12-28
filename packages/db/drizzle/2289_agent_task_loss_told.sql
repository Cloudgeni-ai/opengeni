-- deployment-mode: rolling
-- contract-step: The check on kinds only allows one more; the previous release never writes it.
-- A chat that had heard that a task was its own is told once when somebody else
-- gives the task on or drops it (docs/design/agent-tasks.md). Until now nothing
-- said whether it had been told, so some chats never were.

ALTER TABLE agent_task_told
  DROP CONSTRAINT agent_task_told_values_check,
  ADD CONSTRAINT agent_task_told_values_check CHECK (
    kind IN ('assignment', 'result', 'standstill', 'read', 'note', 'lost')
    AND (place_task_id IS NULL) = (place_epoch IS NULL)
  ) NOT VALID;
