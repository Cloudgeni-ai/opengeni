-- deployment-mode: rolling
-- Previous writers omit this nullable column. No old epoch records how its
-- instructions were split, so only the next fenced request can adopt a layout.
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '1min';

ALTER TABLE session_prompt_epochs ADD COLUMN anthropic_system_split integer;
COMMENT ON COLUMN session_prompt_epochs.anthropic_system_split IS
  'Claude Messages instruction split (UTF-16 code units); 0 means one block. NULL for other wires and epochs with no recorded layout.';
