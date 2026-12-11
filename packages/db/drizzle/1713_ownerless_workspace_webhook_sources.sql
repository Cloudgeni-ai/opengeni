-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: event_sources holds a few rows per workspace, so validating in this file is instant.
-- A webhook source created by a workspace-level caller, such as an
-- organization API key, belongs to the workspace: it has no owner and is
-- shared with everyone in it, like a GitHub or Slack source. The API already
-- creates it that way, but the shape check still required an owner for every
-- webhook, so the insert failed. Only widens the check: every existing row
-- already satisfies it, and an ownerless webhook must stay shared with the
-- workspace, since nobody could see a private one.
ALTER TABLE event_sources DROP CONSTRAINT event_sources_shape_chk;
ALTER TABLE event_sources ADD CONSTRAINT event_sources_shape_chk CHECK (
  ((kind = 'webhook') = (adapter IS NOT NULL))
  AND (
    kind <> 'webhook'
    OR secret_encrypted IS NOT NULL
    OR (adapter IN ('linear', 'sentry', 'custom') AND status <> 'active')
  )
  AND ((kind = 'mcp') = (mcp_server_id IS NOT NULL))
  AND (kind NOT IN ('github', 'slack', 'gmail') OR external_key IS NOT NULL)
  AND (kind NOT IN ('gmail', 'workspace') OR owner_subject_id IS NOT NULL)
  AND (kind <> 'webhook' OR owner_subject_id IS NOT NULL OR visibility = 'workspace')
  AND (kind <> 'mcp' OR owner_subject_id IS NOT NULL OR mcp_server_url IS NOT NULL)
  AND (kind <> 'workspace' OR visibility = 'private')
  AND ((status = 'active') = (status_reason IS NULL))
) NOT VALID;
ALTER TABLE event_sources VALIDATE CONSTRAINT event_sources_shape_chk;
