-- deployment-mode: rolling
-- Installing a version of an organization Skill needs a live owner or admin of
-- the organization, the same people who may change it in the app. A version it
-- already has, or one that would replace a local edit, changes nothing and is
-- kept as before. Workspace Skills are unaffected.
--
-- An install may also ask to follow Agent learning (learningPolicy 'follow') or
-- to wait for approval ('review'), as a save does; it applies to organization
-- Skills only. The API sends it when an agent installs as a person.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $organization_skill_install_role$
DECLARE definition text; anchor text;
BEGIN
  definition := pg_get_functiondef(format('%I.skill_apply_lifecycle(uuid,uuid,jsonb,jsonb)', current_schema())::regprocedure);

  anchor := $a$        revision_id := head.active_revision_id; outcome := 'preserved';
      END IF;$a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'skill_apply_lifecycle install anchor drifted';
  END IF;
  definition := replace(definition, anchor, $r$        revision_id := head.active_revision_id; outcome := 'preserved';
      ELSIF head.scope='organization' THEN
        DECLARE previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle',true);
          organization_manager boolean;
        BEGIN
          PERFORM set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true);
          organization_manager:=EXISTS(SELECT 1 FROM organization_memberships m WHERE m.account_id=p_account_id
            AND m.subject_id=actor_subject AND m.status='active' AND m.role IN ('owner','admin'));
          PERFORM set_config('opengeni.organization_tenancy_lifecycle',coalesce(previous_lifecycle,''),true);
          -- A plugin's install that isn't finished yet puts nothing in use.
          IF source_effective AND NOT organization_manager THEN
            RAISE EXCEPTION 'Organization Skill changes require organization administration' USING ERRCODE='42501'; END IF;
        END;
        IF p_request->>'learningPolicy' IN ('follow','review') THEN
          learning_policy:=knowledge_learning_resolve(p_account_id,p_workspace_id,NULL,'defaults',transaction_timestamp());
          mode:=coalesce(learning_policy#>>'{effective,skills}','review_first');
          IF mode='off' THEN RAISE EXCEPTION 'Learning is Off; durable Skill changes are refused' USING ERRCODE='42501'; END IF;
          IF mode='review_first' OR p_request->>'learningPolicy'='review' THEN mode:='suggest'; END IF;
        END IF;
      END IF;$r$);

  EXECUTE definition;
END $organization_skill_install_role$;
