-- deployment-mode: rolling
-- An answer to a secret question that would go to Only me follows the person's
-- choice of vault for new secrets (docs/secrets.md, "Asking a person").
--
-- session_secrets_view, asked for one question's turn, also answers
-- "newSecretsVault": the connected vault this person chose, whether the asking
-- turn may read it, and the Private vault the turn can read, where an item that
-- exists stays. It is null unless the person answering is the one the turn
-- works for. The rest is 1555's, with the same signature, owner and grants.
--
-- A connected vault is written to before the answer is accepted, so no
-- transaction covers both. session_human_input_requests therefore says which
-- save is under way, and until when it counts: a second answer to the same
-- question waits for it instead of making a second item.
--
-- Rolling: the previous release ignores the new key and columns, and saves in
-- Private.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE session_human_input_requests
  ADD COLUMN IF NOT EXISTS saving_answer_id uuid,
  ADD COLUMN IF NOT EXISTS saving_answer_until timestamptz;

CREATE OR REPLACE FUNCTION session_secrets_view(p_session uuid, p_principal jsonb DEFAULT NULL::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  asking jsonb;
  result jsonb;
BEGIN
  PERFORM opengeni_private.vault_capability_open('read');
  context := opengeni_private.vault_context(p_principal);
  IF p_principal ->> 'humanInputTurnId' IS NOT NULL THEN
    result := pg_catalog.jsonb_build_object('secretSaveTargets',
      opengeni_private.human_input_secret_save_targets(context, p_session,
        (p_principal ->> 'humanInputTurnId')::uuid));
    asking := opengeni_private.vault_turn_context((context ->> 'accountId')::uuid,
      (context ->> 'workspaceId')::uuid, p_session, (p_principal ->> 'humanInputTurnId')::uuid);
    IF (asking ->> 'includeUser')::boolean AND context ->> 'membershipId' IS NOT NULL
      AND context ->> 'membershipId' = asking ->> 'membershipId' THEN
      result := result || pg_catalog.jsonb_build_object('newSecretsVault', (
        SELECT pg_catalog.jsonb_build_object(
          'id', chosen.id,
          'name', chosen.name,
          'mode', chosen.mode,
          'syncStatus', chosen.sync_status,
          'availableHere', chosen.allowed_workspace_ids IS NULL
            OR chosen.workspace_id = (context ->> 'workspaceId')::uuid
            OR (context ->> 'workspaceId')::uuid = ANY (chosen.allowed_workspace_ids),
          'reachable', chosen.id IN (
            SELECT reach.vault_id FROM opengeni_private.vault_reach(asking) reach),
          'privateVaultId', (
            SELECT private.id FROM vaults private
            JOIN opengeni_private.vault_reach(asking) reach ON reach.vault_id = private.id
            WHERE private.account_id = chosen.account_id AND private.owner_kind = 'user'
              AND private.owner_organization_membership_id = chosen.owner_organization_membership_id
              AND private.is_default
            LIMIT 1))
        FROM vaults chosen
        WHERE chosen.takes_new_secrets AND chosen.owner_kind = 'user'
          AND chosen.account_id = (context ->> 'accountId')::uuid
          AND chosen.owner_organization_membership_id = (context ->> 'membershipId')::uuid));
    END IF;
  ELSE
    result := opengeni_private.vault_session_view_json(context, p_session);
  END IF;
  PERFORM opengeni_private.vault_capability_close();
  RETURN result;
END
$$;

DO $secret_answers_search_path$
BEGIN
  EXECUTE format('ALTER FUNCTION session_secrets_view(uuid, jsonb) SET search_path = pg_catalog, %I, opengeni_private, pg_temp',
    current_schema());
END $secret_answers_search_path$;
