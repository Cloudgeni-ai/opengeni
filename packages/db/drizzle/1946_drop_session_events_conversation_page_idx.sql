-- deployment-mode: rolling
-- 1944's conversation index spelled its predicate as a plain
-- `type NOT IN (<step types>)`. Any read of one specific type implies that
-- predicate, so the planner could walk 1944's index by sequence, filtering
-- type, instead of seeking session_events_workspace_session_type_sequence_idx.
-- 1945 replaces it with the same index under COLLATE "C", which only the
-- conversation page spells. A release still reading 1944's index keeps
-- returning the same pages without it, only through the sequence index.
-- Dropping an index only changes the catalog.
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS session_events_conversation_page_idx;
