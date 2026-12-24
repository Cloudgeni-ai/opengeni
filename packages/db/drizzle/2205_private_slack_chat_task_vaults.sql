-- deployment-mode: rolling
-- A task vault follows its chat. A private Slack conversation (a direct
-- message with the bot, or a private shortcut) is stored as a workspace-shared
-- chat, and only slack_interactions records whose it is, so vault_reach also
-- asks that table: the vault is its owner's, like the chat.
--
-- The body is 1171's with that one condition added. Every vault routine
-- resolves what a caller reaches here, so listing, reading, revealing and
-- changing all follow it. The chat's own agent (taskMode root) and every other
-- vault are unchanged. Same signature and result, so the previous release
-- keeps working with it. The lookup uses
-- slack_interactions_workspace_reservation_uq, once per task vault.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

CREATE OR REPLACE FUNCTION opengeni_private.vault_reach(p_context jsonb) RETURNS TABLE(vault_id uuid, tier integer)
    LANGUAGE sql STABLE
    SET search_path FROM CURRENT
    AS $$
  SELECT vault.id,
    CASE vault.owner_kind WHEN 'task' THEN 0 WHEN 'user' THEN 1 WHEN 'workspace' THEN 2 ELSE 3 END
  FROM vaults vault
  WHERE vault.account_id = (p_context ->> 'accountId')::uuid
    AND (
      (vault.owner_kind = 'task'
        AND vault.workspace_id = (p_context ->> 'workspaceId')::uuid
        AND (
          (p_context ->> 'taskMode' = 'root'
            AND vault.root_session_id = (p_context ->> 'taskRoot')::uuid)
          OR (p_context ->> 'taskMode' = 'visible' AND EXISTS (
            SELECT 1 FROM sessions root_session
            WHERE root_session.workspace_id = vault.workspace_id
              AND root_session.id = vault.root_session_id
              AND (root_session.visibility = 'workspace_shared'
                OR root_session.owner_subject_id = p_context ->> 'subjectId')
              AND NOT EXISTS (
                SELECT 1 FROM slack_interactions private_slack
                WHERE private_slack.workspace_id = root_session.workspace_id
                  AND private_slack.session_reservation_id = root_session.id
                  AND private_slack.visibility = 'private'
                  AND private_slack.owning_subject_id IS DISTINCT FROM p_context ->> 'subjectId')
          ))
        ))
      OR (vault.owner_kind = 'user'
        AND (p_context ->> 'includeUser')::boolean
        AND vault.owner_organization_membership_id = (p_context ->> 'membershipId')::uuid
        AND (vault.allowed_workspace_ids IS NULL
          OR vault.workspace_id = (p_context ->> 'workspaceId')::uuid
          OR (p_context ->> 'workspaceId')::uuid = ANY (vault.allowed_workspace_ids)))
      OR (vault.owner_kind = 'workspace'
        AND (p_context ->> 'includeShared')::boolean
        AND vault.workspace_id = (p_context ->> 'workspaceId')::uuid)
      -- A Personal workspace follows the switch alone; a shared workspace
      -- follows the list (null is every workspace).
      OR (vault.owner_kind = 'organization'
        AND (p_context ->> 'includeShared')::boolean
        AND CASE WHEN (p_context ->> 'personalWorkspace')::boolean
          THEN vault.allow_personal_workspaces
          ELSE vault.allowed_workspace_ids IS NULL
            OR (p_context ->> 'workspaceId')::uuid = ANY (vault.allowed_workspace_ids)
        END)
    )
    AND (
      vault.owner_kind = 'task'
      OR pg_catalog.jsonb_typeof(p_context -> 'policyVaultIds') IS DISTINCT FROM 'array'
      OR (p_context -> 'policyVaultIds') @> pg_catalog.jsonb_build_array(vault.id::text)
    )
$$;

-- The search path the baseline gave it: catalog first.
DO $vault_reach_search_path$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.vault_reach(jsonb) SET search_path = pg_catalog, %I, opengeni_private, pg_temp',
    current_schema()
  );
END $vault_reach_search_path$;
