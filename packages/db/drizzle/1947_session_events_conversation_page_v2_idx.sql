-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_events_conversation_page_v2_idx
ON session_events (workspace_id, session_id, sequence)
WHERE (type COLLATE "C") NOT IN ('agent.toolCall.created', 'agent.toolCall.output', 'agent.reasoning.delta', 'sandbox.command.output.delta', 'terminal.pty.output.delta', 'agent.model.request', 'agent.model.usage');
