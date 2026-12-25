-- deployment-mode: rolling
-- An agent may save a change to an existing organization Skill for a person
-- who may manage it: a live owner or admin of the organization, the same
-- people who may change it in the app. Until now every such save was refused.
--
-- The change waits for that approval as under Review first, unless the host
-- names the person as having given this chat full access and sent this turn's
-- message themselves (opengeni.skill_full_access_subject, set for the one
-- transaction and never from tool arguments). Agent learning still applies:
-- Off refuses, Review first always waits. Creating, moving, restoring and
-- removing an organization Skill stay outside an agent's reach, and so do
-- approving and rejecting any Skill.
--
-- Answering "Save this Skill?" in the chat for an organization Skill with Save
-- now also needs that person to still be an owner or admin; anyone may still
-- answer Don't save. No such proposal could exist before.
--
-- A person's save may also ask to wait for approval (learningPolicy 'review'):
-- the API sends it when an agent changes an organization Skill as that person
-- while they aren't present. A binary from before this names nobody, so its agents' changes
-- always wait.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $agent_organization_skill_change$
DECLARE definition text; anchor text;
BEGIN
  definition := pg_get_functiondef(format('%I.skill_apply_lifecycle(uuid,uuid,jsonb,jsonb)', current_schema())::regprocedure);

  -- 1. Whoever the change is made for must administer the organization now.
  anchor := $a$  IF FOUND THEN
    IF p_actor->>'kind'='agent' AND head.scope<>scope THEN$a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'skill_apply_lifecycle organization head anchor drifted';
  END IF;
  definition := replace(definition, anchor, $r$  IF FOUND THEN
    IF head.scope='organization' AND ((p_actor->>'kind'='agent' AND operation='save')
      OR (original_operation='confirm_response' AND operation='approve')) THEN
      DECLARE previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle',true);
        organization_manager boolean;
      BEGIN
        PERFORM set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true);
        organization_manager:=EXISTS(SELECT 1 FROM organization_memberships m WHERE m.account_id=p_account_id
          AND m.subject_id=CASE WHEN p_actor->>'kind'='agent' THEN learning_actor->>'subjectId' ELSE actor_subject END
          AND m.status='active' AND m.role IN ('owner','admin'));
        PERFORM set_config('opengeni.organization_tenancy_lifecycle',coalesce(previous_lifecycle,''),true);
        IF NOT organization_manager THEN
          RAISE EXCEPTION 'Organization Skill changes require organization administration' USING ERRCODE='42501'; END IF;
      END;
    END IF;
    IF p_actor->>'kind'='agent' AND head.scope<>scope THEN$r$);

  -- 2. An edit reaches an organization Skill; a removal or restore does not.
  anchor := $a$      ELSIF operation='remove' OR NOT ((head.scope='workspace' AND scope='user')$a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'skill_apply_lifecycle organization scope anchor drifted';
  END IF;
  definition := replace(definition, anchor, $r$      ELSIF operation='remove' OR NOT ((head.scope='organization' AND operation='save')
        OR (head.scope='workspace' AND scope='user')$r$);

  -- 3. A private chat's edit follows the stricter of its own and the
  -- workspace's Skills mode, as for a workspace Skill.
  anchor := $a$  IF p_actor->>'kind'='agent' AND learning_actor->>'defaultScope'='personal' AND scope='workspace' THEN$a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'skill_apply_lifecycle organization learning anchor drifted';
  END IF;
  definition := replace(definition, anchor, $r$  IF p_actor->>'kind'='agent' AND learning_actor->>'defaultScope'='personal' AND scope IN ('workspace','organization') THEN$r$);

  -- 4. Without that person's own full access the change waits for approval.
  anchor := $a$  -- Marked proposals are never ordinary approvals/restores. The reviewer must$a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'skill_apply_lifecycle organization approval anchor drifted';
  END IF;
  definition := replace(definition, anchor, $r$  IF p_actor->>'kind'='agent' AND scope='organization'
    AND nullif(current_setting('opengeni.skill_full_access_subject',true),'') IS DISTINCT FROM learning_actor->>'subjectId' THEN
    mode:='suggest';
  END IF;

$r$ || anchor);

  -- 5. A save made for a person who isn't present waits, also under Automatic.
  anchor := $a$ AND p_request->>'learningPolicy'='follow' THEN$a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'skill_apply_lifecycle learning policy anchor drifted';
  END IF;
  definition := replace(definition, anchor, $r$ AND p_request->>'learningPolicy' IN ('follow','review') THEN$r$);
  anchor := $a$    mode:=coalesce(learning_policy#>>'{effective,skills}','review_first');
    IF mode='review_first' THEN mode:='suggest'; END IF;$a$;
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'skill_apply_lifecycle learning mode anchor drifted';
  END IF;
  definition := replace(definition, anchor, $r$    mode:=coalesce(learning_policy#>>'{effective,skills}','review_first');
    IF mode='review_first' OR (mode='automatic' AND p_request->>'learningPolicy'='review') THEN mode:='suggest'; END IF;$r$);

  EXECUTE definition;
END $agent_organization_skill_change$;
