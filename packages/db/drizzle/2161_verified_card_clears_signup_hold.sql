-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: the CHECK is on a new nullable column of the small owner-only settings history table, as in 1740.
-- A verified card answers an automatic signup hold
-- (docs/signup-abuse-protection.md, "Clearing a hold with a card").
--
-- Until now every automatic rule wrote `held`, which only an operator could
-- lift: a person whose signup merely looked like a farm had no way out of
-- their own. With the new setting cardClearsHoldsMode on `enforce`:
--
-- 1. set_promotion_decision stores an automatic hold as
--    `verification_required` (same rule, evidence and actor in history). Farm
--    signals and linked-owner holds stay `held`: the first is about what the
--    organization does, the second follows a denial or a remaining hold of the
--    same person. Operator decisions and denials are stored as given.
-- 2. A card the owner verified clears it, in the transaction that records the
--    card (a trigger, so an earlier API release clears it too) or, when the
--    card came first, in the transaction that would have held the
--    organization. It becomes `eligible` with the actor
--    service:card-verification, so no rule but farm signals holds it again.
--    One card and one person clear one organization: the same claims that
--    give one Free grant per card and person (1494), taken under the same
--    locks in the same order.
-- 3. free_plan_credit_eligible tries again for an organization that has a
--    card and still waits, so a clearing that failed is not lost.
--
-- An unanswered card request never counts against other organizations: the
-- denied-network rule matches only `denied` and `held` (1375).
--
-- Off until an operator turns it on; then nothing else changes for existing
-- decisions until the operator command converts them
-- (scripts/operator/promotion-decisions.ts --card-clears-holds on).
--
-- Rolling: one nullable column, two owner-only routines and small edits to
-- known routines, whose signatures, owners and grants stay. The previous
-- release already treats `verification_required` like `held` for Free credit.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE opengeni_private.signup_network_velocity_revisions
  ADD COLUMN card_clears_holds_mode text
    CHECK (card_clears_holds_mode IS NULL OR card_clears_holds_mode IN ('off', 'enforce'));

-- Clears one organization's automatic card request when it has a verified
-- card that neither another organization nor another organization of the same
-- person used. Owner only. Returns whether it cleared. The caller's account
-- scope is restored.
CREATE FUNCTION opengeni_private.clear_promotion_hold_with_card(p_account_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE
  target text := session_tenancy_fence_target_schema()::regnamespace::text;
  prior_account text := pg_catalog.current_setting('opengeni.account_id', true);
  waiting promotion_decisions%ROWTYPE; card billing_card_verifications%ROWTYPE;
  card_key text; cleared boolean := false; asked record;
BEGIN
  SELECT * INTO waiting FROM promotion_decisions WHERE account_id = p_account_id;
  IF NOT FOUND OR waiting.decision <> 'verification_required'
    OR waiting.actor <> 'service:promotion-detector'
    OR opengeni_private.signup_network_velocity_settings(target)->>'cardClearsHoldsMode' <> 'enforce' THEN
    RETURN false;
  END IF;
  PERFORM pg_catalog.set_config('opengeni.account_id', p_account_id::text, true);
  <<clearing>>
  BEGIN
    -- The locks, in this order everywhere: the account's credit fence, then
    -- the card, then the person (free_credit_card_ok takes the last two under
    -- the first at Free issuance).
    PERFORM pg_advisory_xact_lock(hashtext(p_account_id::text));
    SELECT * INTO waiting FROM promotion_decisions WHERE account_id = p_account_id;
    SELECT * INTO card FROM billing_card_verifications WHERE account_id = p_account_id;
    EXIT clearing WHEN card.account_id IS NULL OR waiting.decision <> 'verification_required'
      OR waiting.actor <> 'service:promotion-detector';
    card_key := card.provider || ':' || card.fingerprint;
    PERFORM pg_advisory_xact_lock(hashtextextended('free-trial-card-claim:card:' || target || ':' || card_key, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('free-trial-card-claim:person:' || target || ':' || card.subject_id, 0));
    EXIT clearing WHEN EXISTS (SELECT 1 FROM opengeni_private.free_trial_card_claims claim
      WHERE claim.data_schema = target AND claim.account_id <> p_account_id
        AND ((claim.claim_kind = 'card' AND claim.claim_key = card_key)
          OR (claim.claim_kind = 'person' AND claim.claim_key = card.subject_id)));
    INSERT INTO opengeni_private.free_trial_card_claims (data_schema, claim_kind, claim_key, account_id)
      VALUES (target, 'card', card_key, p_account_id), (target, 'person', card.subject_id, p_account_id)
      ON CONFLICT DO NOTHING;
    SELECT history.policy_version, history.rule_id INTO asked
      FROM opengeni_private.promotion_decision_history history
      WHERE history.data_schema = target AND history.account_id = p_account_id
        AND history.revision = waiting.revision;
    PERFORM opengeni_private.set_promotion_decision(p_account_id, 'eligible', 'card-verification-v1',
      'card-verified-v1',
      jsonb_build_object('ruleId', 'card-verified-v1', 'clearedRevision', waiting.revision,
        'clearedPolicyVersion', asked.policy_version, 'clearedRuleId', asked.rule_id),
      'service:card-verification', waiting.revision);
    cleared := true;
  END clearing;
  PERFORM pg_catalog.set_config('opengeni.account_id', coalesce(prior_account, ''), true);
  RETURN cleared;
END $$;

-- 1368's setter, plus: while cardClearsHoldsMode is `enforce` an automatic
-- hold asks for a card, and an organization that already verified one is
-- cleared at once. Returns the decision that stands.
CREATE OR REPLACE FUNCTION opengeni_private.set_promotion_decision(
  p_account_id uuid, p_decision text, p_policy_version text, p_rule_id text,
  p_evidence jsonb, p_actor text, p_expected_revision bigint DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE prior promotion_decisions%ROWTYPE;
  result promotion_decisions%ROWTYPE;
  stored_decision text := p_decision;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_account_id::text));
  SELECT * INTO prior FROM promotion_decisions WHERE account_id=p_account_id;
  IF p_expected_revision IS NOT NULL AND p_expected_revision <> coalesce(prior.revision,0) THEN
    RAISE EXCEPTION 'Promotion decision changed' USING ERRCODE='40001';
  END IF;
  IF p_decision = 'held' AND p_actor = 'service:promotion-detector'
    AND p_policy_version NOT IN ('farm-signals-v1', 'linked-owner-v1')
    AND opengeni_private.signup_network_velocity_settings(
      session_tenancy_fence_target_schema()::regnamespace::text)->>'cardClearsHoldsMode' = 'enforce' THEN
    stored_decision := 'verification_required';
  END IF;
  INSERT INTO promotion_decisions
    (account_id, decision, revision, actor)
  VALUES (p_account_id,stored_decision,coalesce(prior.revision,0)+1,p_actor)
  ON CONFLICT (account_id) DO UPDATE SET decision=excluded.decision, revision=excluded.revision,
    actor=excluded.actor,updated_at=clock_timestamp()
  RETURNING * INTO result;
  INSERT INTO opengeni_private.promotion_decision_history
    (data_schema,account_id,revision,decision,actor,updated_at,policy_version,rule_id,evidence)
  VALUES (session_tenancy_fence_target_schema()::regnamespace::text,result.account_id,result.revision,result.decision,
    result.actor,result.updated_at,p_policy_version,p_rule_id,p_evidence);
  IF result.decision IN ('denied', 'held') THEN
    BEGIN
      PERFORM opengeni_private.capture_flagged_owner_session_networks(
        session_tenancy_fence_target_schema()::regnamespace::text, result.account_id);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'denied network capture skipped (%)', SQLSTATE;
    END;
  END IF;
  IF stored_decision = 'verification_required' AND p_actor = 'service:promotion-detector' THEN
    BEGIN
      IF opengeni_private.clear_promotion_hold_with_card(p_account_id) THEN
        SELECT * INTO result FROM promotion_decisions WHERE account_id = p_account_id;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- The request for a card stands; the next evaluation tries again.
      RAISE WARNING 'promotion hold not cleared by the verified card (%)', SQLSTATE;
    END;
  END IF;
  RETURN to_jsonb(result);
END $$;

-- Recording a card never fails because of the hold it could clear: the next
-- evaluation (free_plan_credit_eligible) tries again.
CREATE FUNCTION opengeni_private.card_verification_clears_hold() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
BEGIN
  BEGIN
    PERFORM opengeni_private.clear_promotion_hold_with_card(NEW.account_id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'promotion hold not cleared by the verified card (%)', SQLSTATE;
  END;
  RETURN NULL;
END $$;
CREATE TRIGGER card_verification_clears_hold AFTER INSERT OR UPDATE ON billing_card_verifications
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.card_verification_clears_hold();

-- Small edits to known routines. Each fragment must be there exactly once, so
-- a routine that is not the expected version fails the migration.
CREATE FUNCTION pg_temp.edit_routine(p_routine regprocedure, p_edits text[])
RETURNS void LANGUAGE plpgsql AS $edit$
DECLARE definition text := pg_catalog.pg_get_functiondef(p_routine); edit integer;
BEGIN
  FOR edit IN 1 .. array_length(p_edits, 1) LOOP
    IF (length(definition) - length(replace(definition, p_edits[edit][1], ''))) <> length(p_edits[edit][1]) THEN
      RAISE EXCEPTION 'unexpected definition of % (edit %)', p_routine, edit;
    END IF;
    definition := replace(definition, p_edits[edit][1], p_edits[edit][2]);
  END LOOP;
  EXECUTE definition;
END $edit$;

-- The setting, read and set with the others.
SELECT pg_temp.edit_routine('opengeni_private.signup_network_velocity_settings(text)'::regprocedure, ARRAY[
  ['        ''operator'', current.operator,',
   '        ''cardClearsHoldsMode'', coalesce(current.card_clears_holds_mode, ''off''),
        ''operator'', current.operator,']
]);
SELECT pg_temp.edit_routine('opengeni_private.set_signup_network_velocity(jsonb,text,text,bigint)'::regprocedure, ARRAY[
  ['''farmSignalsHoldMinSignals'',''farmSignalsExemptEmailPatterns'');',
   '''farmSignalsHoldMinSignals'',''farmSignalsExemptEmailPatterns'',''cardClearsHoldsMode'');'],
  ['  IF p_changes ? ''heedeoSignupMode'' AND (jsonb_typeof(',
   '  IF p_changes ? ''cardClearsHoldsMode'' AND (jsonb_typeof(p_changes->''cardClearsHoldsMode'') <> ''string''
    OR p_changes->>''cardClearsHoldsMode'' NOT IN (''off'', ''enforce'')) THEN
    RAISE EXCEPTION ''cardClearsHoldsMode must be off or enforce'' USING ERRCODE = ''22023'';
  END IF;
  IF p_changes ? ''heedeoSignupMode'' AND (jsonb_typeof('],
  ['    farm_signals_exempt_email_patterns, operator, reason)',
   '    farm_signals_exempt_email_patterns, card_clears_holds_mode, operator, reason)'],
  ['    ARRAY(SELECT jsonb_array_elements_text(merged->''farmSignalsExemptEmailPatterns'')),',
   '    ARRAY(SELECT jsonb_array_elements_text(merged->''farmSignalsExemptEmailPatterns'')),
    merged->>''cardClearsHoldsMode'',']
]);

-- Farm signals hold an organization that waits for a card or was cleared by
-- one: the card says who the person is, not what the organization does.
SELECT pg_temp.edit_routine('opengeni_private.evaluate_farm_signals(uuid,boolean)'::regprocedure, ARRAY[
  ['(decision_row.actor = ''service:promotion-detector'' AND decision_row.decision = ''eligible'')',
   '(decision_row.actor IN (''service:promotion-detector'', ''service:card-verification'')
          AND decision_row.decision IN (''eligible'', ''verification_required''))']
]);

-- The slow domain leg releases itself once a colleague starts working, also
-- when it asked for a card instead of holding.
SELECT pg_temp.edit_routine('opengeni_private.evaluate_signup_email_cluster(uuid)'::regprocedure, ARRAY[
  ['decision_row.decision = ''held'' AND decision_row.actor = ''service:promotion-detector''',
   'decision_row.decision IN (''held'', ''verification_required'') AND decision_row.actor = ''service:promotion-detector''']
]);

-- A card that is there but did not clear the hold is tried again. Fail open
-- for the read only: without a clearing the request for a card stands.
DO $eligibility$
BEGIN
  PERFORM pg_temp.edit_routine(format('%I.free_plan_credit_eligible(uuid)', current_schema())::regprocedure, ARRAY[
    ['  IF EXISTS (SELECT 1 FROM promotion_enforcement WHERE enabled) AND EXISTS',
     '  BEGIN
    PERFORM opengeni_private.clear_promotion_hold_with_card(p_account_id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING ''promotion hold not cleared by the verified card (%)'', SQLSTATE;
  END;
  IF EXISTS (SELECT 1 FROM promotion_enforcement WHERE enabled) AND EXISTS']
  ]);
END $eligibility$;

-- Pin the search paths and keep the routines owner-only, as 1740.
DO $install$
DECLARE data_schema text := current_schema(); routine regprocedure;
BEGIN
  FOR routine IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'opengeni_private' AND p.proname IN ('set_promotion_decision',
      'clear_promotion_hold_with_card', 'card_verification_clears_hold')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, %I, opengeni_private, pg_temp', routine, data_schema);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', routine);
  END LOOP;
END $install$;
