-- deployment-mode: rolling
-- online-safety-exception: nonconcurrent-index: billing_card_verifications holds one row per organization with a verified card, and the policy below takes the same short lock.
-- The signup rules run in the service (docs/signup-abuse-protection.md, "Where
-- the rules run"): network velocity, denied network and email clusters move
-- from SQL to packages/db/src/signup-rules.ts, and the mail domain lists to
-- signup-mail-domains.ts. The database keeps the facts, the decisions and the
-- order in which they are made.
--
-- 1. signup_rule_facts_v1 returns what the rules need about one organization,
--    or null when there is nothing to decide. record_signup_rule_matches_v1
--    stores the matches as the SQL rules did: the same observations, and a
--    hold through set_promotion_decision, never over another decision.
-- 2. An evaluation is kept (signup_rule_evaluations) and stands for at most 6
--    hours. It ends at once when anything it depends on changes: another
--    signup, sign-in, denial or hold with the same network or mail domain, a
--    first model call of a colleague, the owner's own newer sign-in, or a
--    changed setting. Changes are appended to signup_rule_changes with their
--    transaction id, and an evaluation remembers the snapshot it read. A change
--    that snapshot could not see ends it, in whichever order the two commit.
--    Nothing here updates another organization's row, so no locks are added.
-- 3. free_plan_credit_eligible skips the three SQL rules while the
--    organization's evaluation stands, and runs them otherwise. The previous
--    release, a failed evaluation and every caller inside the database
--    therefore decide as before. The next release but one removes them.
-- 4. The setup trigger takes the class of the owner's mail domain from the
--    service when it hands one over for exactly that domain.
-- 5. A card that is recorded on a denied organization clears no hold (2161),
--    whoever adds it. This is in the routine that clears, not in the service,
--    so it also holds for the previous release and before the grant below.
--
-- Both definers are withheld from the runtime roles (the previous release would
-- refuse to start with a definer it does not know). Until a later release
-- grants them, no evaluation is kept and everything runs as before.
--
-- Rolling: two new owner-only tables, new owner-only routines and small edits
-- to known routines, whose signatures, owners and grants stay.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE opengeni_private.signup_rule_evaluations (
  data_schema text NOT NULL,
  account_id uuid NOT NULL,
  evaluated_at timestamptz NOT NULL,
  settings_revision bigint NOT NULL,
  seen pg_snapshot NOT NULL,
  PRIMARY KEY (data_schema, account_id)
);
COMMENT ON TABLE opengeni_private.signup_rule_evaluations IS 'When the service last evaluated the signup rules for an organization, and the snapshot it read (2163).';
CREATE INDEX signup_rule_evaluations_expiry
  ON opengeni_private.signup_rule_evaluations (evaluated_at);

CREATE TABLE opengeni_private.signup_rule_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  data_schema text NOT NULL,
  group_key text NOT NULL,
  account_id uuid NOT NULL,
  change_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
COMMENT ON TABLE opengeni_private.signup_rule_changes IS 'Append only, kept 8 hours: which network and mail domain groups got a new signup, sign-in, denial, hold or first use (2163). Keyed hashes only.';
CREATE INDEX signup_rule_changes_group
  ON opengeni_private.signup_rule_changes (data_schema, group_key, changed_at);
CREATE INDEX signup_rule_changes_expiry
  ON opengeni_private.signup_rule_changes (changed_at);
REVOKE ALL ON opengeni_private.signup_rule_evaluations, opengeni_private.signup_rule_changes FROM PUBLIC;

-- The groups an organization belongs to, as the rules compare them.
CREATE FUNCTION opengeni_private.signup_rule_groups(p_data_schema text, p_account_id uuid)
RETURNS SETOF text LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT 'signup:' || s.address_hash FROM opengeni_private.signup_network_sources s
    WHERE s.data_schema = p_data_schema AND s.account_id = p_account_id
  UNION ALL SELECT 'prefix:' || s.prefix_hash FROM opengeni_private.signup_network_sources s
    WHERE s.data_schema = p_data_schema AND s.account_id = p_account_id
  UNION ALL SELECT 'sign-in:' || a.address_hash FROM opengeni_private.signup_network_owner_addresses a
    WHERE a.data_schema = p_data_schema AND a.account_id = p_account_id
  UNION ALL SELECT 'domain:' || m.domain_hash FROM opengeni_private.signup_owner_email_domains m
    WHERE m.data_schema = p_data_schema AND m.account_id = p_account_id AND m.domain_hash IS NOT NULL
  UNION ALL SELECT 'provider:' || m.provider_hash FROM opengeni_private.signup_owner_email_domains m
    WHERE m.data_schema = p_data_schema AND m.account_id = p_account_id AND m.provider_hash IS NOT NULL
$$;

-- Something about this organization changed that the rules read for others.
CREATE FUNCTION opengeni_private.note_signup_rule_change(p_data_schema text, p_account_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO opengeni_private.signup_rule_changes (data_schema, group_key, account_id)
    SELECT p_data_schema, own.group_key, p_account_id
    FROM opengeni_private.signup_rule_groups(p_data_schema, p_account_id) AS own(group_key);
  DELETE FROM opengeni_private.signup_rule_changes expired WHERE expired.id IN (
    SELECT old.id FROM opengeni_private.signup_rule_changes old
      WHERE old.changed_at < clock_timestamp() - interval '8 hours'
      ORDER BY old.changed_at LIMIT 200 FOR UPDATE SKIP LOCKED);
END $$;

-- The revision of an automatic hold of the slow domain rule, which ends once a
-- colleague works; else null.
CREATE FUNCTION opengeni_private.signup_slow_domain_hold(p_data_schema text, p_account_id uuid)
RETURNS bigint LANGUAGE sql STABLE SECURITY INVOKER SET search_path FROM CURRENT AS $$
  SELECT d.revision FROM promotion_decisions d
    JOIN opengeni_private.promotion_decision_history h
      ON h.data_schema = p_data_schema AND h.account_id = d.account_id AND h.revision = d.revision
    WHERE d.account_id = p_account_id AND d.decision IN ('held', 'verification_required')
      AND d.actor = 'service:promotion-detector'
      AND h.policy_version = 'email-cluster-v1' AND h.rule_id = 'email-slow-domain-v1'
$$;

-- Whether the kept evaluation of the current account still stands. Records the
-- organization's first model call on the way, as the SQL rule does.
CREATE FUNCTION opengeni_private.signup_rule_evaluation_stands(p_account_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE
  target text := session_tenancy_fence_target_schema()::regnamespace::text;
  kept opengeni_private.signup_rule_evaluations%ROWTYPE; owner_user text;
BEGIN
  IF p_account_id IS DISTINCT FROM opengeni_private.current_account_id() THEN RETURN false; END IF;
  SELECT * INTO kept FROM opengeni_private.signup_rule_evaluations
    WHERE data_schema = target AND account_id = p_account_id;
  IF NOT FOUND THEN RETURN false; END IF;
  IF pg_catalog.current_setting('opengeni.signup_usage_admission', true) = 'on' THEN
    UPDATE opengeni_private.signup_owner_email_domains
      SET first_admitted_at = statement_timestamp()
      WHERE data_schema = target AND account_id = p_account_id AND first_admitted_at IS NULL;
    IF FOUND THEN
      PERFORM opengeni_private.note_signup_rule_change(target, p_account_id);
      RETURN false;
    END IF;
  END IF;
  IF kept.evaluated_at < clock_timestamp() - interval '6 hours' THEN RETURN false; END IF;
  IF kept.settings_revision IS DISTINCT FROM (SELECT coalesce(max(r.revision), 0)
      FROM opengeni_private.signup_network_velocity_revisions r WHERE r.data_schema = target) THEN
    RETURN false;
  END IF;
  -- A setup or sign-in takes seconds, so an hour covers any that was still
  -- uncommitted when the evaluation read.
  IF EXISTS (SELECT 1 FROM opengeni_private.signup_rule_groups(target, p_account_id) AS own(group_key)
      JOIN opengeni_private.signup_rule_changes change
        ON change.data_schema = target AND change.group_key = own.group_key
      WHERE change.changed_at > kept.evaluated_at - interval '1 hour'
        AND change.account_id <> p_account_id
        AND NOT pg_visible_in_snapshot(change.change_xid, kept.seen)) THEN
    RETURN false;
  END IF;
  owner_user := opengeni_private.signup_rule_owner(target, p_account_id);
  RETURN owner_user IS NULL OR NOT EXISTS (SELECT 1 FROM auth_sessions s
    WHERE s.user_id = owner_user AND s.ip_address IS NOT NULL
      AND s.created_at > kept.evaluated_at - interval '1 minute');
EXCEPTION WHEN OTHERS THEN
  -- The SQL rules decide then.
  RAISE WARNING 'kept signup evaluation not used (%)', SQLSTATE;
  RETURN false;
END $$;

-- The signup's owner: the setup record's, else the account's.
CREATE FUNCTION opengeni_private.signup_rule_owner(p_data_schema text, p_account_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path FROM CURRENT AS $$
  SELECT coalesce(
    (SELECT s.owner_auth_user_id FROM opengeni_private.signup_network_sources s
      WHERE s.data_schema = p_data_schema AND s.account_id = p_account_id),
    (SELECT a.external_id FROM managed_accounts a
      WHERE a.id = p_account_id AND a.external_source = 'better-auth:user'))
$$;

-- One stored signup as signup-rules.ts reads it. Hashes are cut to the 16
-- digits evidence shows. p_sign_ins limits the sign-in networks (null: all).
CREATE FUNCTION opengeni_private.signup_rule_record(
  p_data_schema text, p_account_id uuid, p_sign_ins text[]
) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path FROM CURRENT AS $$
  SELECT jsonb_build_object(
    'accountId', p_account_id,
    'network', (SELECT jsonb_build_object('addressHash', left(s.address_hash, 16),
        'prefixHash', left(s.prefix_hash, 16), 'setUpAt', (extract(epoch FROM s.set_up_at) * 1000000)::bigint)
      FROM opengeni_private.signup_network_sources s
      WHERE s.data_schema = p_data_schema AND s.account_id = p_account_id),
    'ownerSetUpAt', (SELECT (extract(epoch FROM o.set_up_at) * 1000000)::bigint
      FROM opengeni_private.signup_network_owner_setups o
      WHERE o.data_schema = p_data_schema AND o.account_id = p_account_id),
    'signIns', coalesce((SELECT jsonb_agg(jsonb_build_object('addressHash', left(a.address_hash, 16),
        'firstSeenAt', (extract(epoch FROM a.first_seen_at) * 1000000)::bigint,
        'lastSeenAt', (extract(epoch FROM a.last_seen_at) * 1000000)::bigint))
      FROM opengeni_private.signup_network_owner_addresses a
      WHERE a.data_schema = p_data_schema AND a.account_id = p_account_id
        AND (p_sign_ins IS NULL OR a.address_hash = ANY (p_sign_ins))), '[]'::jsonb),
    'mail', (SELECT jsonb_build_object(
        'ownerAuthUserId', left(encode(sha256(convert_to(m.owner_auth_user_id, 'UTF8')), 'hex'), 16),
        'kind', m.domain_kind, 'domainHash', left(m.domain_hash, 16),
        'providerHash', left(m.provider_hash, 16), 'signal', m.mail_signal,
        'setUpAt', (extract(epoch FROM m.set_up_at) * 1000000)::bigint,
        'firstAdmittedAt', (extract(epoch FROM m.first_admitted_at) * 1000000)::bigint)
      FROM opengeni_private.signup_owner_email_domains m
      WHERE m.data_schema = p_data_schema AND m.account_id = p_account_id),
    -- An open automatic card request counts like the hold it stands for (2161).
    'decision', (SELECT jsonb_build_object('decision',
        CASE WHEN d.decision = 'verification_required' AND d.actor = 'service:promotion-detector'
          THEN 'held' ELSE d.decision END, 'policyVersion', h.policy_version)
      FROM promotion_decisions d JOIN opengeni_private.promotion_decision_history h
        ON h.data_schema = p_data_schema AND h.account_id = d.account_id AND h.revision = d.revision
      WHERE d.account_id = p_account_id))
$$;

-- What the rules need to decide about the current account, or null when nothing
-- is to be decided. p_admission: this is a model call (as the setting
-- opengeni.signup_usage_admission, which it sets for the transaction). Every
-- read has the bounds of the SQL rules. Never fails: without an answer the SQL
-- rules decide.
CREATE FUNCTION opengeni_private.signup_rule_facts_v1(p_account_id uuid, p_admission boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE
  target text; settings jsonb; seen pg_snapshot; slow_hold bigint;
  source opengeni_private.signup_network_sources%ROWTYPE;
  mail opengeni_private.signup_owner_email_domains%ROWTYPE;
  setup_time timestamptz; owner_user text; recorded_until timestamptz;
  velocity interval; domain_reach interval; slow_reach interval; burst_reach interval; denied_reach interval;
  signs_in text[]; near_sign_ins text[]; peers jsonb;
  velocity_on boolean; sign_in_on boolean; denied_on boolean; mail_on boolean;
BEGIN
  IF p_admission THEN
    PERFORM pg_catalog.set_config('opengeni.signup_usage_admission', 'on', true);
  END IF;
  IF p_account_id IS DISTINCT FROM opengeni_private.current_account_id() THEN RETURN NULL; END IF;
  target := session_tenancy_fence_target_schema()::regnamespace::text;
  -- Read before the facts: what commits in between ends the evaluation.
  seen := pg_current_snapshot();
  IF opengeni_private.signup_rule_evaluation_stands(p_account_id) THEN RETURN NULL; END IF;
  IF pg_catalog.current_setting('opengeni.signup_usage_admission', true) = 'on' THEN
    UPDATE opengeni_private.signup_owner_email_domains
      SET first_admitted_at = statement_timestamp()
      WHERE data_schema = target AND account_id = p_account_id AND first_admitted_at IS NULL;
    IF FOUND THEN
      PERFORM opengeni_private.note_signup_rule_change(target, p_account_id);
    END IF;
  END IF;
  SELECT * INTO source FROM opengeni_private.signup_network_sources
    WHERE data_schema = target AND account_id = p_account_id;
  SELECT * INTO mail FROM opengeni_private.signup_owner_email_domains
    WHERE data_schema = target AND account_id = p_account_id;
  setup_time := coalesce(source.set_up_at, (SELECT o.set_up_at FROM opengeni_private.signup_network_owner_setups o
    WHERE o.data_schema = target AND o.account_id = p_account_id));
  slow_hold := opengeni_private.signup_slow_domain_hold(target, p_account_id);
  IF slow_hold IS NULL AND coalesce(greatest(setup_time, mail.set_up_at), '-infinity'::timestamptz)
      < statement_timestamp() - interval '7 days' THEN
    RETURN NULL;
  END IF;
  settings := opengeni_private.signup_network_velocity_settings(target);
  velocity_on := settings->>'mode' <> 'off';
  sign_in_on := settings->>'signInNetworkMode' <> 'off';
  denied_on := settings->>'deniedNetworkMode' <> 'off';
  mail_on := slow_hold IS NOT NULL OR settings->>'emailDomainMode' <> 'off' OR settings->>'burstMode' <> 'off'
    OR settings->>'deniedDomainMode' <> 'off' OR settings->>'disposableMailMode' <> 'off'
    OR settings->>'slowDomainMode' <> 'off';
  IF NOT (velocity_on OR sign_in_on OR denied_on OR mail_on) THEN RETURN NULL; END IF;

  -- The owner's sign-ins since the networks were last recorded (1375).
  IF sign_in_on OR denied_on THEN
    owner_user := opengeni_private.signup_rule_owner(target, p_account_id);
    SELECT max(known.last_seen_at) INTO recorded_until FROM opengeni_private.signup_network_owner_addresses known
      WHERE known.data_schema = target AND known.account_id = p_account_id;
    IF owner_user IS NOT NULL AND EXISTS (SELECT 1 FROM auth_sessions s
        WHERE s.user_id = owner_user AND s.ip_address IS NOT NULL
          AND s.created_at > coalesce(recorded_until, '-infinity'::timestamptz)
          AND s.created_at >= clock_timestamp() - interval '90 days') THEN
      PERFORM opengeni_private.record_signup_owner_session_networks(target, p_account_id, owner_user);
    END IF;
  END IF;

  velocity := make_interval(hours => (settings->>'windowHours')::integer);
  domain_reach := make_interval(mins => (settings->>'emailDomainWindowMinutes')::integer);
  slow_reach := make_interval(hours => (settings->>'slowDomainWindowHours')::integer);
  burst_reach := make_interval(secs => (settings->>'burstWindowSeconds')::integer);
  denied_reach := make_interval(days => (settings->>'deniedDomainLookbackDays')::integer);
  SELECT coalesce(array_agg(a.address_hash), '{}') INTO signs_in
    FROM opengeni_private.signup_network_owner_addresses a
    WHERE a.data_schema = target AND a.account_id = p_account_id;
  SELECT coalesce(array_agg(near.address_hash), '{}') INTO near_sign_ins FROM (
    SELECT a.address_hash FROM opengeni_private.signup_network_owner_addresses a
      WHERE sign_in_on AND a.data_schema = target AND a.account_id = p_account_id
        AND a.first_seen_at <= setup_time + velocity AND a.last_seen_at >= setup_time - velocity
      ORDER BY a.last_seen_at DESC, a.address_hash LIMIT 5) near;

  WITH member AS (
    (SELECT s.account_id FROM opengeni_private.signup_network_sources s
      WHERE velocity_on AND s.data_schema = target AND s.address_hash = source.address_hash
        AND s.set_up_at BETWEEN setup_time - velocity AND setup_time + velocity
      ORDER BY s.set_up_at LIMIT 501)
    UNION (SELECT s.account_id FROM opengeni_private.signup_network_sources s
      WHERE velocity_on AND s.data_schema = target AND s.prefix_hash = source.prefix_hash
        AND s.set_up_at BETWEEN setup_time - velocity AND setup_time + velocity LIMIT 501)
    UNION (SELECT candidate.account_id FROM unnest(near_sign_ins) AS network(address_hash)
      CROSS JOIN LATERAL (SELECT a.account_id FROM opengeni_private.signup_network_owner_addresses a
        WHERE a.data_schema = target AND a.address_hash = network.address_hash
          AND a.last_seen_at >= setup_time - 2 * velocity AND a.first_seen_at <= setup_time + 2 * velocity
        ORDER BY a.last_seen_at DESC LIMIT 200) candidate)
    UNION (SELECT flagged.account_id FROM (
        SELECT s.account_id, s.set_up_at AS used_at FROM opengeni_private.signup_network_sources s
          WHERE denied_on AND s.data_schema = target AND s.address_hash = source.address_hash
            AND s.set_up_at BETWEEN setup_time - interval '90 days' AND setup_time
        UNION ALL
        SELECT a.account_id, least(a.last_seen_at, setup_time) FROM opengeni_private.signup_network_owner_addresses a
          WHERE denied_on AND a.data_schema = target AND a.address_hash = ANY (signs_in)
            AND a.first_seen_at <= setup_time AND a.last_seen_at >= setup_time - interval '90 days'
      ) flagged
      JOIN promotion_decisions d ON d.account_id = flagged.account_id AND (d.decision IN ('denied', 'held')
        OR (d.decision = 'verification_required' AND d.actor = 'service:promotion-detector'))
      WHERE flagged.account_id <> p_account_id
        AND (d.decision = 'denied' OR NOT EXISTS (SELECT 1 FROM opengeni_private.promotion_decision_history h
          WHERE h.data_schema = target AND h.account_id = d.account_id AND h.revision = d.revision
            AND h.policy_version = 'denied-network-v1'))
      GROUP BY flagged.account_id ORDER BY max(flagged.used_at) DESC, flagged.account_id LIMIT 501)
    UNION (SELECT m.account_id FROM opengeni_private.signup_owner_email_domains m
      WHERE mail_on AND m.data_schema = target AND m.domain_hash = mail.domain_hash
        AND m.set_up_at BETWEEN mail.set_up_at - domain_reach AND mail.set_up_at + domain_reach
      ORDER BY m.set_up_at LIMIT 501)
    UNION (SELECT m.account_id FROM opengeni_private.signup_owner_email_domains m
      WHERE mail_on AND m.data_schema = target AND m.domain_hash = mail.domain_hash
        AND m.set_up_at BETWEEN mail.set_up_at - slow_reach AND mail.set_up_at + slow_reach
      ORDER BY m.set_up_at LIMIT 501)
    UNION (SELECT m.account_id FROM opengeni_private.signup_owner_email_domains m
      JOIN promotion_decisions d ON d.account_id = m.account_id AND d.decision = 'denied'
      WHERE mail_on AND m.data_schema = target AND m.domain_hash = mail.domain_hash
        AND m.account_id <> p_account_id
        AND m.set_up_at BETWEEN mail.set_up_at - denied_reach AND mail.set_up_at LIMIT 51)
    UNION (SELECT m.account_id FROM opengeni_private.signup_owner_email_domains m
      WHERE mail_on AND m.data_schema = target AND m.domain_kind <> 'reserved'
        AND m.set_up_at BETWEEN mail.set_up_at - burst_reach AND mail.set_up_at + burst_reach
      ORDER BY m.set_up_at LIMIT 501)
  )
  SELECT coalesce(jsonb_agg(opengeni_private.signup_rule_record(target, member.account_id, signs_in)), '[]'::jsonb)
    INTO peers FROM member WHERE member.account_id <> p_account_id;
  RETURN jsonb_build_object(
    'now', (extract(epoch FROM clock_timestamp()) * 1000000)::bigint,
    'seen', seen::text,
    'settings', settings - ARRAY['operator', 'changedAt', 'rateLimitEnabled', 'rateLimitMax',
      'rateLimitWindowHours', 'farmSignalsMode', 'farmSignalsHoldMinSignals', 'farmSignalsExemptEmailPatterns'],
    'slowDomainHold', slow_hold IS NOT NULL,
    'own', opengeni_private.signup_rule_record(target, p_account_id, NULL),
    'peers', peers);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'signup rule facts not read (%)', SQLSTATE;
  -- The handler undid the setting above; the SQL rules need it.
  IF p_admission THEN
    PERFORM pg_catalog.set_config('opengeni.signup_usage_admission', 'on', true);
  END IF;
  RETURN NULL;
END $$;

-- Stores what the rules found for the current account and keeps the
-- evaluation. p_matches: [{policyVersion, ruleId, hold, evidence}] in the order
-- of the rules. p_slow_domain_release: the evidence with which a slow domain
-- hold ends, else null.
CREATE FUNCTION opengeni_private.record_signup_rule_matches_v1(
  p_account_id uuid, p_seen text, p_settings_revision bigint, p_matches jsonb, p_slow_domain_release jsonb
) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE
  target text := session_tenancy_fence_target_schema()::regnamespace::text;
  match record; decision_row promotion_decisions%ROWTYPE; slow_hold bigint;
BEGIN
  IF p_account_id IS NULL OR p_account_id IS DISTINCT FROM opengeni_private.current_account_id() THEN
    RAISE EXCEPTION 'Signup rule scope mismatch' USING ERRCODE = '42501';
  END IF;
  FOR match IN SELECT item.position, item.value->>'policyVersion' AS policy_version,
      item.value->>'ruleId' AS rule_id, (item.value->>'hold')::boolean AS hold, item.value->'evidence' AS evidence
    FROM jsonb_array_elements(p_matches) WITH ORDINALITY AS item(value, position) ORDER BY item.position
  LOOP
    IF match.policy_version NOT IN ('ip-velocity-v1', 'denied-network-v1', 'email-cluster-v1')
      OR match.policy_version IS NULL OR coalesce(match.rule_id, '') = ''
      OR match.hold IS NULL OR jsonb_typeof(match.evidence) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Signup rule match is not valid' USING ERRCODE = '22023';
    END IF;
    -- Unchanged evidence writes nothing.
    INSERT INTO opengeni_private.promotion_detector_observations(data_schema, account_id, policy_version, evidence)
      VALUES (target, p_account_id, match.policy_version, match.evidence)
      ON CONFLICT (data_schema, account_id, policy_version) DO UPDATE
        SET evidence = excluded.evidence, last_seen_at = clock_timestamp()
        WHERE promotion_detector_observations.evidence IS DISTINCT FROM excluded.evidence;
    IF match.hold THEN
      -- Another decision stands, also an operator's release and a card's.
      SELECT * INTO decision_row FROM promotion_decisions WHERE account_id = p_account_id;
      IF NOT FOUND OR (decision_row.actor = 'service:promotion-detector' AND decision_row.decision = 'eligible') THEN
        PERFORM opengeni_private.set_promotion_decision(p_account_id, 'held', match.policy_version,
          match.rule_id, match.evidence, 'service:promotion-detector', coalesce(decision_row.revision, 0));
      END IF;
    END IF;
  END LOOP;
  IF p_slow_domain_release IS NOT NULL THEN
    slow_hold := opengeni_private.signup_slow_domain_hold(target, p_account_id);
    IF slow_hold IS NOT NULL THEN
      PERFORM opengeni_private.set_promotion_decision(p_account_id, 'eligible', 'email-cluster-v1',
        'email-slow-domain-released-v1', p_slow_domain_release, 'service:promotion-detector', slow_hold);
      -- Not kept: another rule may hold the organization now.
      RETURN;
    END IF;
  END IF;
  INSERT INTO opengeni_private.signup_rule_evaluations AS kept
      (data_schema, account_id, evaluated_at, settings_revision, seen)
    VALUES (target, p_account_id, clock_timestamp(), p_settings_revision, p_seen::pg_snapshot)
    ON CONFLICT (data_schema, account_id) DO UPDATE SET evaluated_at = excluded.evaluated_at,
      settings_revision = excluded.settings_revision, seen = excluded.seen;
  DELETE FROM opengeni_private.signup_rule_evaluations expired WHERE (expired.data_schema, expired.account_id) IN (
    SELECT old.data_schema, old.account_id FROM opengeni_private.signup_rule_evaluations old
      WHERE old.evaluated_at < clock_timestamp() - interval '8 days'
      ORDER BY old.evaluated_at LIMIT 20 FOR UPDATE SKIP LOCKED);
END $$;

-- Small edits to known routines, as in 2161: each fragment must be there
-- exactly once, so a routine that is not the expected version fails.
CREATE FUNCTION pg_temp.edit_signup_routine(p_routine regprocedure, p_edits text[])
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

-- New sign-in networks: at setup, at a later evaluation, and when an owner is
-- captured because the organization was denied or held.
SELECT pg_temp.edit_signup_routine('opengeni_private.record_signup_owner_session_networks(text,uuid,text)'::regprocedure, ARRAY[
  ['  RETURN recorded;',
   '  IF recorded > 0 THEN
    PERFORM opengeni_private.note_signup_rule_change(p_data_schema, p_account_id);
  END IF;
  RETURN recorded;']
]);

-- A new signup, and the mail domain's class from the service.
SELECT pg_temp.edit_signup_routine('opengeni_private.record_signup_owner_email_domain()'::regprocedure, ARRAY[
  ['  provider_value text; mail_signal_value text;',
   '  provider_value text; provider_name text; classified jsonb; mail_signal_value text;'],
  ['    IF kind IN (''relay'', ''personal_relay'', ''academic'', ''company'') THEN',
   '    provider_name := opengeni_private.signup_email_domain_provider(mail_domain);
    -- Used only for exactly this domain; otherwise the lists here decide.
    classified := CASE WHEN pg_catalog.current_setting(''opengeni.signup_owner_mail_domain'', true) ~ ''^\{.*\}$''
      THEN pg_catalog.current_setting(''opengeni.signup_owner_mail_domain'', true)::jsonb END;
    IF classified->>''domainSha256'' = encode(sha256(convert_to(mail_domain, ''UTF8'')), ''hex'')
      AND classified->>''kind'' IN (''public'', ''relay'', ''personal_relay'', ''academic'', ''company'', ''reserved'', ''unknown'')
      AND (classified->>''kind'' NOT IN (''relay'', ''personal_relay'') OR classified->>''provider'' <> '''') THEN
      kind := classified->>''kind'';
      provider_name := classified->>''provider'';
    END IF;
    IF kind IN (''relay'', ''personal_relay'', ''academic'', ''company'') THEN'],
  ['        opengeni_private.signup_email_domain_provider(mail_domain));', '        provider_name);'],
  ['    settings := opengeni_private.signup_network_velocity_settings(NEW.data_schema);',
   '    PERFORM opengeni_private.note_signup_rule_change(NEW.data_schema, NEW.account_id);
    settings := opengeni_private.signup_network_velocity_settings(NEW.data_schema);']
]);

-- A denial or hold counts against others from now on.
SELECT pg_temp.edit_signup_routine(
  'opengeni_private.set_promotion_decision(uuid,text,text,text,jsonb,text,bigint)'::regprocedure, ARRAY[
  ['      RAISE WARNING ''denied network capture skipped (%)'', SQLSTATE;
    END;',
   '      RAISE WARNING ''denied network capture skipped (%)'', SQLSTATE;
    END;
    PERFORM opengeni_private.note_signup_rule_change(
      session_tenancy_fence_target_schema()::regnamespace::text, result.account_id);']
]);

-- A colleague's first model call.
SELECT pg_temp.edit_signup_routine('opengeni_private.evaluate_signup_email_cluster(uuid)'::regprocedure, ARRAY[
  ['      WHERE data_schema = target AND account_id = p_account_id AND first_admitted_at IS NULL;',
   '      WHERE data_schema = target AND account_id = p_account_id AND first_admitted_at IS NULL;
    IF FOUND THEN
      PERFORM opengeni_private.note_signup_rule_change(target, p_account_id);
    END IF;']
]);

-- The SQL rules decide unless the service's evaluation stands.
DO $eligibility$
BEGIN
  PERFORM pg_temp.edit_signup_routine(format('%I.free_plan_credit_eligible(uuid)', current_schema())::regprocedure, ARRAY[
    ['  -- Fail open: an unexpected rule failure never blocks admission or Free',
     '  IF NOT opengeni_private.signup_rule_evaluation_stands(p_account_id) THEN
  -- Fail open: an unexpected rule failure never blocks admission or Free'],
    ['    RAISE WARNING ''signup email cluster evaluation skipped (%)'', SQLSTATE;
  END;',
     '    RAISE WARNING ''signup email cluster evaluation skipped (%)'', SQLSTATE;
  END;
  END IF;']
  ]);
END $eligibility$;

-- A denied organization's card clears nothing elsewhere. Only the owner reads
-- cards across organizations, inside the read capability the routine opens.
CREATE INDEX billing_card_verifications_fingerprint
  ON billing_card_verifications (provider, fingerprint);
DO $denied_card$
BEGIN
  EXECUTE format('CREATE POLICY denied_card_read ON billing_card_verifications FOR SELECT TO %I '
    'USING ((SELECT opengeni_private.lifecycle_backfill_read_active()))', current_user);
END $denied_card$;
SELECT pg_temp.edit_signup_routine('opengeni_private.clear_promotion_hold_with_card(uuid)'::regprocedure, ARRAY[
  ['      INTO barred;',
   '      INTO barred;
    -- Nor does a card that is recorded on a denied organization, for anyone.
    barred := barred OR EXISTS (
      SELECT 1 FROM billing_card_verifications same
      JOIN promotion_decisions decided ON decided.account_id = same.account_id
      WHERE same.provider = card.provider AND same.fingerprint = card.fingerprint
        AND same.account_id <> p_account_id AND decided.decision = ''denied'');']
]);

-- Pin the search paths and keep the new routines owner-only, as 1740.
DO $install$
DECLARE data_schema text := current_schema(); routine regprocedure;
BEGIN
  FOR routine IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'opengeni_private' AND p.proname IN ('signup_slow_domain_hold',
      'signup_rule_evaluation_stands', 'signup_rule_owner', 'signup_rule_record', 'signup_rule_facts_v1',
      'record_signup_rule_matches_v1')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, %I, opengeni_private, pg_temp', routine, data_schema);
  END LOOP;
  FOR routine IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'opengeni_private' AND p.proname IN ('signup_rule_groups', 'note_signup_rule_change',
      'signup_slow_domain_hold', 'signup_rule_evaluation_stands', 'signup_rule_owner', 'signup_rule_record',
      'signup_rule_facts_v1', 'record_signup_rule_matches_v1')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', routine);
  END LOOP;
END $install$;
