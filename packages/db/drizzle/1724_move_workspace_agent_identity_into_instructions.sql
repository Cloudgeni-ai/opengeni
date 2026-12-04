-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: touches only workspaces whose settings still hold sessionAgentDefaults.identity, a handful per deployment
-- The workspace agent identity ("Who the agent is",
-- settings.sessionAgentDefaults.identity) is retired: new chats no longer
-- take it, and its editor is gone (docs/workspace-instruction-policies.md).
-- Standing guidance belongs in the workspace instructions, so this moves each
-- workspace's identity text there instead of dropping it.
--
-- For every workspace whose identity is non-empty after trimming, a new
-- revision of its global workspace instructions is saved and activated the
-- way the application does it (createDraft + changeActiveRevision in
-- packages/db/src/workspace-instruction-policies.ts): the active text, a
-- blank line, then the identity. When no workspace instructions are active
-- yet (no charter or global text; a cleared '' version counts as none), the
-- earlier-settings instructions (agent_instructions without {{core}}) still
-- apply, so they come first, because an active instruction turns that older
-- form off. A result over the application's 262,144-character limit is left
-- as it is, setting included, with a notice. Then the identity key is
-- removed from every workspace's sessionAgentDefaults (an object left empty
-- is removed too, which means Opengeni's defaults), so a second run finds
-- nothing to move.
--
-- The instruction-policy tables are FORCE ROW LEVEL SECURITY and the
-- migration has no tenant settings (docs/force-rls-migration-backfills.md),
-- so each workspace's writes run with its own tenant settings. workspaces
-- itself is not row-level secured. Row locks only, like the application's
-- lockWorkspace; no table lock and no advisory lock.
--
-- Rolling: no schema change. The previous release reads the same
-- instruction tables and treats a missing identity as Opengeni's default.
-- An identity the previous release's editor saves while the rollout is still
-- under way is not moved; the setting is ignored from this release on.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $$
DECLARE
  ws record;
  head workspace_instruction_policy_heads%ROWTYPE;
  revision workspace_instruction_policy_revisions%ROWTYPE;
  identity_text text;
  base_content text;
  new_content text;
  activation bigint;
  actor constant text := 'service:migration:retire-workspace-agent-identity';
  -- What JavaScript's trim() removes here, which btrim() alone does not.
  blank constant text := E' \t\n\r\f' || chr(11);
BEGIN
  FOR ws IN
    SELECT w.id, w.account_id, w.settings, w.agent_instructions
    FROM workspaces w
    WHERE jsonb_typeof(w.settings -> 'sessionAgentDefaults') = 'object'
      AND (w.settings -> 'sessionAgentDefaults') ? 'identity'
    ORDER BY w.id
    FOR UPDATE
  LOOP
    identity_text := CASE
      WHEN jsonb_typeof(ws.settings -> 'sessionAgentDefaults' -> 'identity') = 'string'
        THEN btrim(ws.settings -> 'sessionAgentDefaults' ->> 'identity', blank)
    END;
    IF identity_text IS NOT NULL AND identity_text <> '' THEN
      PERFORM set_config('opengeni.account_id', ws.account_id::text, true);
      PERFORM set_config('opengeni.workspace_id', ws.id::text, true);
      SELECT * INTO head FROM workspace_instruction_policy_heads h
        WHERE h.account_id = ws.account_id AND h.workspace_id = ws.id
          AND h.kind = 'policy' AND h.scope = 'global' AND h.role_key IS NULL
        FOR UPDATE;
      activation := coalesce(
        head.activation_version,
        (SELECT max(d.activation_version) FROM workspace_instruction_policy_deactivation_events d
          WHERE d.account_id = ws.account_id AND d.workspace_id = ws.id
            AND d.kind = 'policy' AND d.scope = 'global' AND d.role_key IS NULL),
        0);
      base_content := NULL;
      IF head.id IS NOT NULL THEN
        SELECT r.content INTO base_content FROM workspace_instruction_policy_revisions r
          WHERE r.account_id = ws.account_id AND r.workspace_id = ws.id AND r.id = head.revision_id;
      END IF;
      -- A cleared version ('') composes nothing. With no active charter
      -- either, the earlier-settings instructions still apply; keep them
      -- ahead of the identity.
      IF base_content = '' THEN
        base_content := NULL;
      END IF;
      IF base_content IS NULL AND NOT EXISTS (
        SELECT 1 FROM workspace_instruction_policy_heads ch
        JOIN workspace_instruction_policy_revisions cr
          ON cr.account_id = ch.account_id AND cr.workspace_id = ch.workspace_id
            AND cr.id = ch.revision_id
        WHERE ch.account_id = ws.account_id AND ch.workspace_id = ws.id
          AND ch.kind = 'charter' AND ch.scope = 'global' AND cr.content <> ''
      ) THEN
        base_content := nullif(
          btrim(replace(coalesce(ws.agent_instructions, ''), '{{core}}', ''), blank), '');
      END IF;
      new_content := CASE
        WHEN base_content IS NULL THEN identity_text
        WHEN right(base_content, 2) = E'\n\n' THEN base_content || identity_text
        WHEN right(base_content, 1) = E'\n' THEN base_content || E'\n' || identity_text
        ELSE base_content || E'\n\n' || identity_text
      END;
      IF char_length(new_content) > 262144 THEN
        RAISE NOTICE 'workspace % keeps its agent identity setting: the combined instructions would exceed 262144 characters', ws.id;
        CONTINUE;
      END IF;
      INSERT INTO workspace_instruction_policy_revisions (
        account_id, workspace_id, operation_id, request_fingerprint, kind, scope, role_key,
        content, content_hash, provenance_source, provenance_source_id,
        supersedes_revision_id, created_by_subject_id)
      VALUES (
        ws.account_id, ws.id, NULL, NULL, 'policy', 'global', NULL,
        new_content, encode(sha256(convert_to(new_content, 'UTF8')), 'hex'), 'legacy_import',
        'settings.sessionAgentDefaults.identity', head.revision_id, actor)
      RETURNING * INTO revision;
      INSERT INTO workspace_instruction_policy_activation_events (
        account_id, workspace_id, operation_id, request_fingerprint, kind, scope, role_key, type,
        activation_version, old_revision_id, old_revision, old_content_hash,
        new_revision_id, new_revision, new_content_hash, actor_subject_id, reason)
      VALUES (
        ws.account_id, ws.id, NULL, NULL, 'policy', 'global', NULL, 'activate',
        activation + 1, head.revision_id, head.revision, head.content_hash,
        revision.id, revision.revision, revision.content_hash, actor,
        'Moved the retired workspace agent identity into the workspace instructions');
      IF head.id IS NULL THEN
        INSERT INTO workspace_instruction_policy_heads (
          account_id, workspace_id, kind, scope, role_key, revision_id, revision, content_hash,
          activation_version)
        VALUES (
          ws.account_id, ws.id, 'policy', 'global', NULL, revision.id, revision.revision,
          revision.content_hash, activation + 1);
      ELSE
        UPDATE workspace_instruction_policy_heads h
        SET revision_id = revision.id, revision = revision.revision,
            content_hash = revision.content_hash, activation_version = activation + 1,
            activated_at = transaction_timestamp()
        WHERE h.account_id = ws.account_id AND h.id = head.id;
      END IF;
    END IF;
    UPDATE workspaces w
    SET settings = CASE
      WHEN (ws.settings -> 'sessionAgentDefaults') - 'identity' = '{}'::jsonb
        THEN ws.settings - 'sessionAgentDefaults'
      ELSE jsonb_set(ws.settings, '{sessionAgentDefaults}',
        (ws.settings -> 'sessionAgentDefaults') - 'identity')
    END,
    updated_at = now()
    WHERE w.id = ws.id;
  END LOOP;
END $$;
