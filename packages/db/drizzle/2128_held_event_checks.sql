-- deployment-mode: rolling
-- Validate 2127's checks. Reads and writes of both tables go on meanwhile.
ALTER TABLE scheduled_task_event_inbox
  VALIDATE CONSTRAINT scheduled_task_event_inbox_status_check;
ALTER TABLE scheduled_task_event_inbox
  VALIDATE CONSTRAINT scheduled_task_event_inbox_held_check;
ALTER TABLE scheduled_task_event_occurrences
  VALIDATE CONSTRAINT scheduled_task_event_occurrences_returned_check;
