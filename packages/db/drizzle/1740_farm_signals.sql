-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: the CHECKs are on new nullable columns of the small owner-only settings history table, as in 1489.
-- Farm signals (docs/signup-abuse-protection.md, "Farm signals"; rule
-- farm-signals-v1). Flags Free self-serve organizations that show the signs
-- of an account-pool or proxy farm:
--
--   frequent_schedule           an active agent-turn schedule repeating more
--                               often than hourly (interval under 3600 s;
--                               calendar schedules fire at most daily);
--   tunnel_endpoint             an OpenAI-compatible model connection whose
--                               endpoint is a quick tunnel (trycloudflare.com,
--                               ngrok, sslip.io, nip.io, loca.lt, serveo,
--                               pinggy);
--   pool_proxy_bridge_name      such a connection whose label or endpoint
--                               host says pool, bridge or proxy;
--   foreign_opengeni_workspace  such a connection whose endpoint is this
--                               deployment's direct model API of a workspace
--                               of another organization, which only that
--                               organization's Opengeni API key opens.
--
-- Paid organizations (a paid or Enterprise plan, a Stripe subscription or
-- bought credit), organizations a host provisioned (embedded) and owners
-- whose email matches an operator-set exemption pattern are never flagged.
--
-- 1. Settings: three nullable columns on the existing, append-only signup
--    network velocity revisions, read by signup_network_velocity_settings
--    and set by the audited, revision-fenced set_signup_network_velocity:
--    farmSignalsMode (off until set, observe or enforce),
--    farmSignalsHoldMinSignals (signal kinds needed to hold, 1-4, default 2)
--    and farmSignalsExemptEmailPatterns (lowercase LIKE patterns). Setting
--    any of them while the mode is not off sweeps every candidate now and
--    returns the counts (farmSignalsSweep; no account ids).
-- 2. Evaluation: free_plan_credit_eligible (Free issuance and every model
--    call admission) evaluates the organization at most every 6 hours, fail
--    open. A change to a schedule or a compatible model connection clears the
--    organization's evaluation stamp (farm_signal_evaluations), so its next
--    admission evaluates again at once.
-- 3. Observe records each match in promotion_detector_observations
--    (policy_version farm-signals-v1) with masked evidence: 8-character
--    schedule and connection ids, intervals, masked hosts and labels. A match
--    that no longer holds stays with active false. Enforce also holds Free
--    credit through set_promotion_decision (actor service:promotion-detector)
--    when no decision exists or the detector itself left the organization
--    eligible; manual decisions, denials and operator releases are kept.
--
-- Rolling: additive columns, one new private table in the securely shaped
-- form (FORCE RLS, account scoped), new owner-only SECURITY INVOKER routines
-- (an invoker trigger function among them) and CREATE OR REPLACE of known
-- routines with the same signatures. The previous release never reads the
-- new columns or the table; with the mode off (the default) every routine
-- behaves as before.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE opengeni_private.signup_network_velocity_revisions
  ADD COLUMN farm_signals_mode text
    CHECK (farm_signals_mode IS NULL OR farm_signals_mode IN ('off', 'observe', 'enforce')),
  ADD COLUMN farm_signals_hold_min_signals integer
    CHECK (farm_signals_hold_min_signals IS NULL OR farm_signals_hold_min_signals BETWEEN 1 AND 4),
  ADD COLUMN farm_signals_exempt_email_patterns text[]
    CHECK (farm_signals_exempt_email_patterns IS NULL OR cardinality(farm_signals_exempt_email_patterns) <= 50);

-- When each organization was last evaluated. Runtime roles only delete their
-- own organization's row (a changed schedule or connection); the owner
-- writes it during evaluation under the same account scope.
CREATE TABLE opengeni_private.farm_signal_evaluations (
  account_id uuid NOT NULL,
  data_schema text NOT NULL,
  evaluated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, data_schema)
);
COMMENT ON TABLE opengeni_private.farm_signal_evaluations IS 'farm-signals-v1: when each organization was last evaluated (re-evaluated after 6 hours or when a schedule or model connection changes).';
REVOKE ALL ON opengeni_private.farm_signal_evaluations FROM PUBLIC;
ALTER TABLE opengeni_private.farm_signal_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE opengeni_private.farm_signal_evaluations FORCE ROW LEVEL SECURITY;
CREATE POLICY account_scope ON opengeni_private.farm_signal_evaluations
  USING (account_id = opengeni_private.current_account_id())
  WITH CHECK (account_id = opengeni_private.current_account_id());

-- The tunnel service an endpoint host belongs to, or null.
CREATE FUNCTION opengeni_private.farm_signal_tunnel_suffix(p_host text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT (pg_catalog.regexp_match(pg_catalog.lower(p_host),
    '(?:^|\.)(trycloudflare\.com|ngrok\.io|ngrok\.app|ngrok\.dev|ngrok-free\.app|ngrok-free\.dev|ngrok\.pizza|sslip\.io|nip\.io|loca\.lt|serveo\.net|serveousercontent\.com|pinggy\.link|pinggy\.online|pinggy\.io)$'))[1]
$$;

-- The lowercase host of an http(s) endpoint, or null.
CREATE FUNCTION opengeni_private.farm_signal_endpoint_host(p_endpoint text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT (pg_catalog.regexp_match(pg_catalog.lower(p_endpoint),
    '^[a-z][a-z0-9+.-]*://(?:[^/?#@]*@)?(\[[^]]*\]|[^/?#:]+)'))[1]
$$;

-- An endpoint host shown in evidence: the tunnel service, or the last two
-- labels of the host; never an address.
CREATE FUNCTION opengeni_private.farm_signal_masked_host(p_endpoint text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN host IS NULL THEN 'unknown'
    WHEN host ~ '^\[' OR host ~ '^[0-9]+(\.[0-9]+){3}$' THEN 'ip-address'
    WHEN opengeni_private.farm_signal_tunnel_suffix(host) IS NOT NULL
      THEN '*.' || opengeni_private.farm_signal_tunnel_suffix(host)
    WHEN host ~ '[^.]+\.[^.]+\.[^.]+$' THEN '*.' || (pg_catalog.regexp_match(host, '([^.]+\.[^.]+)$'))[1]
    ELSE host END
  FROM (SELECT opengeni_private.farm_signal_endpoint_host(p_endpoint) AS host) AS parsed
$$;

-- Which connection signals an endpoint and label show (sorted).
CREATE FUNCTION opengeni_private.farm_signal_connection_matches(p_endpoint text, p_label text)
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(pg_catalog.array_agg(reason ORDER BY reason), '{}')
  FROM (SELECT opengeni_private.farm_signal_endpoint_host(p_endpoint) AS host,
      pg_catalog.lower(coalesce(p_label, '')) AS label) AS parsed,
    LATERAL (VALUES
      ('tunnel_endpoint', opengeni_private.farm_signal_tunnel_suffix(parsed.host) IS NOT NULL),
      ('pool_proxy_bridge_name', parsed.label ~ '\m(pool|bridge|proxy)\M'
        OR coalesce(parsed.host, '') ~ '\m(pool|bridge|proxy)\M')
    ) AS signal(reason, hit)
  WHERE signal.hit
$$;

-- The interval of an active agent-turn schedule repeating more often than
-- hourly, or null. Calendar schedules fire at most once a day; knowledge and
-- app syncs are not agent turns.
CREATE FUNCTION opengeni_private.farm_signal_schedule_seconds(p_schedule jsonb, p_action jsonb)
RETURNS numeric LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN p_schedule->>'type' = 'interval' AND jsonb_typeof(p_schedule->'everySeconds') = 'number'
      AND coalesce(p_action->>'kind', 'agent_turn') = 'agent_turn'
    THEN CASE WHEN (p_schedule->>'everySeconds')::numeric > 0 AND (p_schedule->>'everySeconds')::numeric < 3600
      THEN (p_schedule->>'everySeconds')::numeric END
  END
$$;

-- Evaluates one organization (owner only: free_plan_credit_eligible and the
-- operator sweep, both SECURITY DEFINER, call it). Not forced, it evaluates
-- at most every 6 hours and skips while another transaction evaluates the
-- organization. Returns off, not_due, excluded, clear, matched or held. The
-- caller's account and workspace scope are restored.
CREATE FUNCTION opengeni_private.evaluate_farm_signals(p_account_id uuid, p_force boolean)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE
  target text := session_tenancy_fence_target_schema()::regnamespace::text;
  prior_account text := pg_catalog.current_setting('opengeni.account_id', true);
  prior_workspace text := pg_catalog.current_setting('opengeni.workspace_id', true);
  settings jsonb; farm_mode text; min_signals integer; exempt text[];
  opened boolean; source text; exclusion text; schedule_count integer := 0;
  schedules jsonb := '[]'; connections jsonb := '[]'; signals text[] := '{}';
  connection record; reasons text[]; workspace_ref text; key_owner uuid;
  facts jsonb; decision_row promotion_decisions%ROWTYPE; outcome text;
BEGIN
  settings := opengeni_private.signup_network_velocity_settings(target);
  farm_mode := coalesce(settings->>'farmSignalsMode', 'off');
  IF farm_mode = 'off' OR p_account_id IS NULL THEN RETURN 'off'; END IF;
  min_signals := coalesce((settings->>'farmSignalsHoldMinSignals')::integer, 2);
  SELECT coalesce(pg_catalog.array_agg(pattern), '{}') INTO exempt
    FROM jsonb_array_elements_text(coalesce(settings->'farmSignalsExemptEmailPatterns', '[]')) AS pattern;
  PERFORM pg_catalog.set_config('opengeni.account_id', p_account_id::text, true);
  PERFORM pg_catalog.set_config('opengeni.workspace_id', '', true);
  <<evaluation>>
  BEGIN
    IF NOT p_force AND (EXISTS (SELECT 1 FROM opengeni_private.farm_signal_evaluations stamp
        WHERE stamp.account_id = p_account_id AND stamp.data_schema = target
          AND stamp.evaluated_at > clock_timestamp() - interval '6 hours')
      OR NOT pg_try_advisory_xact_lock(hashtextextended('farm-signals:' || target || ':' || p_account_id::text, 0))) THEN
      outcome := 'not_due';
      EXIT evaluation;
    END IF;
    INSERT INTO opengeni_private.farm_signal_evaluations (account_id, data_schema, evaluated_at)
      VALUES (p_account_id, target, clock_timestamp())
      ON CONFLICT (account_id, data_schema) DO UPDATE SET evaluated_at = excluded.evaluated_at;

    SELECT a.external_source INTO source FROM managed_accounts a WHERE a.id = p_account_id;
    IF source IS NULL OR source NOT IN ('better-auth:user', 'opengeni:additional-organization') THEN
      exclusion := 'not_self_serve';
    ELSIF EXISTS (SELECT 1 FROM organization_plans plan WHERE plan.account_id = p_account_id
        AND (plan.stripe_subscription_id IS NOT NULL OR plan.plan_key = 'enterprise'
          OR (plan.plan_key <> 'free' AND plan.status IN ('active', 'trialing', 'past_due')))) THEN
      exclusion := 'paid';
    END IF;

    -- Transaction-local capability for this evaluation only (as migration
    -- 1286): it opens the SELECT-only source policies of schedules, model
    -- connections, memberships and the credit ledger. Removed below; an
    -- error rolls it back with the caller's savepoint.
    INSERT INTO opengeni_private.lifecycle_backfill_read_capabilities (backend_pid, transaction_id)
      VALUES (pg_backend_pid(), pg_current_xact_id()) ON CONFLICT DO NOTHING
      RETURNING true INTO opened;
    IF exclusion IS NULL AND EXISTS (SELECT 1 FROM credit_ledger_entries entry
        WHERE entry.account_id = p_account_id AND entry.type = 'credit_topup' AND entry.amount_micros > 0) THEN
      exclusion := 'paid';
    END IF;
    IF exclusion IS NULL THEN
      SELECT count(*)::integer INTO schedule_count
        FROM workspaces w JOIN scheduled_tasks task ON task.workspace_id = w.id AND task.account_id = w.account_id
        WHERE w.account_id = p_account_id AND task.status = 'active' AND task.deleted_at IS NULL
          AND opengeni_private.farm_signal_schedule_seconds(task.schedule, task.action) IS NOT NULL;
      IF schedule_count > 0 THEN
        signals := signals || 'frequent_schedule'::text;
        SELECT jsonb_agg(jsonb_build_object('task', left(frequent.id::text, 8), 'everySeconds', frequent.seconds)
            ORDER BY frequent.seconds, frequent.id) INTO schedules
          FROM (SELECT task.id, opengeni_private.farm_signal_schedule_seconds(task.schedule, task.action) AS seconds
            FROM workspaces w JOIN scheduled_tasks task ON task.workspace_id = w.id AND task.account_id = w.account_id
            WHERE w.account_id = p_account_id AND task.status = 'active' AND task.deleted_at IS NULL
              AND opengeni_private.farm_signal_schedule_seconds(task.schedule, task.action) IS NOT NULL
            ORDER BY 2, 1 LIMIT 5) AS frequent;
      END IF;
      FOR connection IN SELECT c.id, c.provider_kind, c.endpoint, c.label
          FROM organization_model_provider_connections c
          WHERE c.account_id = p_account_id AND c.status = 'active' AND c.provider_kind = 'openai_compatible'
            AND c.endpoint IS NOT NULL
          ORDER BY c.created_at, c.id LIMIT 50
      LOOP
        reasons := opengeni_private.farm_signal_connection_matches(connection.endpoint, connection.label);
        key_owner := NULL;
        workspace_ref := (pg_catalog.regexp_match(connection.endpoint,
          '/v1/workspaces/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:[/?#]|$)'))[1];
        IF workspace_ref IS NOT NULL THEN
          SELECT w.account_id INTO key_owner FROM workspaces w WHERE w.id = workspace_ref::uuid;
          IF key_owner IS NOT NULL AND key_owner <> p_account_id THEN
            reasons := reasons || 'foreign_opengeni_workspace'::text;
          ELSE
            key_owner := NULL;
          END IF;
        END IF;
        IF cardinality(reasons) > 0 THEN
          signals := signals || reasons;
          IF jsonb_array_length(connections) < 5 THEN
            connections := connections || jsonb_build_array(jsonb_build_object(
              'connection', left(connection.id::text, 8),
              'providerKind', connection.provider_kind,
              'host', opengeni_private.farm_signal_masked_host(connection.endpoint),
              'label', left(connection.label, 60),
              'matched', to_jsonb(reasons),
              'keyOwnerAccount', left(key_owner::text, 8)));
          END IF;
        END IF;
      END LOOP;
      SELECT coalesce(pg_catalog.array_agg(DISTINCT signal ORDER BY signal), '{}') INTO signals
        FROM unnest(signals) AS signal;
      -- Operator-set exemptions (for example the deployment's own test
      -- accounts), matched against the owners' email addresses.
      IF cardinality(signals) > 0 AND cardinality(exempt) > 0 AND EXISTS (
          SELECT 1 FROM auth_users u
          WHERE u.id IN (
              SELECT a.external_id FROM managed_accounts a
                WHERE a.id = p_account_id AND a.external_source = 'better-auth:user'
              UNION
              SELECT substr(m.subject_id, 6) FROM organization_memberships m
                WHERE m.account_id = p_account_id AND m.role = 'owner' AND m.status = 'active'
                  AND m.subject_id LIKE 'user:%')
            AND lower(u.email) LIKE ANY (exempt)) THEN
        exclusion := 'exempt';
      END IF;
    END IF;
    IF opened THEN
      DELETE FROM opengeni_private.lifecycle_backfill_read_capabilities capability
        WHERE capability.backend_pid = pg_backend_pid() AND capability.transaction_id = pg_current_xact_id();
    END IF;

    IF exclusion IS NOT NULL OR cardinality(signals) = 0 THEN
      -- A match that no longer holds stays visible, marked inactive.
      UPDATE opengeni_private.promotion_detector_observations observation
        SET evidence = observation.evidence || jsonb_build_object('active', false,
            'clearedBecause', coalesce(exclusion, 'no_signals'),
            'clearedAt', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
          last_seen_at = clock_timestamp()
        WHERE observation.data_schema = target AND observation.account_id = p_account_id
          AND observation.policy_version = 'farm-signals-v1'
          AND coalesce(observation.evidence->>'active', 'true') = 'true';
      outcome := CASE WHEN exclusion IS NOT NULL THEN 'excluded' ELSE 'clear' END;
      EXIT evaluation;
    END IF;

    facts := jsonb_build_object(
      'ruleId', 'farm-signals-v1',
      'active', true,
      'reason', 'Free organization with account-pool or proxy farm signals',
      'signals', to_jsonb(signals),
      'signalCount', cardinality(signals),
      'frequentSchedules', schedule_count,
      'schedules', schedules,
      'connections', connections,
      'mode', farm_mode,
      'holdMinSignals', min_signals,
      'settingsRevision', (settings->>'revision')::bigint);
    INSERT INTO opengeni_private.promotion_detector_observations (data_schema, account_id, policy_version, evidence)
      VALUES (target, p_account_id, 'farm-signals-v1', facts)
      ON CONFLICT (data_schema, account_id, policy_version) DO UPDATE
        SET evidence = excluded.evidence, last_seen_at = clock_timestamp();
    outcome := 'matched';
    IF farm_mode = 'enforce' AND cardinality(signals) >= min_signals THEN
      SELECT * INTO decision_row FROM promotion_decisions WHERE account_id = p_account_id;
      -- Manual decisions (an operator release included) and denials are never
      -- overwritten, and an existing hold is kept.
      IF decision_row.account_id IS NULL
        OR (decision_row.actor = 'service:promotion-detector' AND decision_row.decision = 'eligible') THEN
        PERFORM opengeni_private.set_promotion_decision(p_account_id, 'held', 'farm-signals-v1',
          'farm-signals-v1', facts, 'service:promotion-detector', coalesce(decision_row.revision, 0));
        outcome := 'held';
      END IF;
    END IF;
  END evaluation;
  PERFORM pg_catalog.set_config('opengeni.account_id', coalesce(prior_account, ''), true);
  PERFORM pg_catalog.set_config('opengeni.workspace_id', coalesce(prior_workspace, ''), true);
  RETURN outcome;
END $$;

-- Evaluates every candidate now (owner only; the settings setter calls it):
-- self-serve organizations with a frequent schedule or a matching compatible
-- connection, and those with an active farm-signals observation. Each one in
-- its own savepoint; failures are counted, never raised. Counts only.
CREATE FUNCTION opengeni_private.sweep_farm_signals(p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
DECLARE
  target text := session_tenancy_fence_target_schema()::regnamespace::text;
  opened boolean; candidates uuid[]; candidate uuid; outcome text; total integer;
  evaluated integer := 0; matched integer := 0; held integer := 0; excluded_count integer := 0;
  cleared integer := 0; failed integer := 0;
BEGIN
  INSERT INTO opengeni_private.lifecycle_backfill_read_capabilities (backend_pid, transaction_id)
    VALUES (pg_backend_pid(), pg_current_xact_id()) ON CONFLICT DO NOTHING
    RETURNING true INTO opened;
  SELECT coalesce(pg_catalog.array_agg(found.account_id ORDER BY found.account_id), '{}') INTO candidates
  FROM (
    SELECT source.account_id FROM (
      SELECT task.account_id FROM scheduled_tasks task
        WHERE task.status = 'active' AND task.deleted_at IS NULL
          AND opengeni_private.farm_signal_schedule_seconds(task.schedule, task.action) IS NOT NULL
      UNION
      SELECT c.account_id FROM organization_model_provider_connections c
        WHERE c.status = 'active' AND c.provider_kind = 'openai_compatible' AND c.endpoint IS NOT NULL
          AND (cardinality(opengeni_private.farm_signal_connection_matches(c.endpoint, c.label)) > 0
            OR c.endpoint ~ '/v1/workspaces/[0-9a-fA-F-]{36}')
      UNION
      SELECT observation.account_id FROM opengeni_private.promotion_detector_observations observation
        WHERE observation.data_schema = target AND observation.policy_version = 'farm-signals-v1'
          AND coalesce(observation.evidence->>'active', 'true') = 'true'
    ) AS source
    JOIN managed_accounts a ON a.id = source.account_id
      AND a.external_source IN ('better-auth:user', 'opengeni:additional-organization')
    ORDER BY source.account_id LIMIT greatest(p_limit, 1) + 1
  ) AS found;
  IF opened THEN
    DELETE FROM opengeni_private.lifecycle_backfill_read_capabilities capability
      WHERE capability.backend_pid = pg_backend_pid() AND capability.transaction_id = pg_current_xact_id();
  END IF;
  total := cardinality(candidates);
  FOREACH candidate IN ARRAY candidates[1:greatest(p_limit, 1)] LOOP
    BEGIN
      outcome := opengeni_private.evaluate_farm_signals(candidate, true);
      evaluated := evaluated + 1;
      IF outcome = 'matched' THEN matched := matched + 1;
      ELSIF outcome = 'held' THEN matched := matched + 1; held := held + 1;
      ELSIF outcome = 'excluded' THEN excluded_count := excluded_count + 1;
      ELSIF outcome = 'clear' THEN cleared := cleared + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      failed := failed + 1;
      RAISE WARNING 'farm signals evaluation skipped (%)', SQLSTATE;
    END;
  END LOOP;
  RETURN jsonb_build_object('candidates', least(total, greatest(p_limit, 1)), 'evaluated', evaluated,
    'matched', matched, 'held', held, 'excluded', excluded_count, 'clear', cleared, 'failed', failed,
    'truncated', total > greatest(p_limit, 1));
END $$;

-- A changed schedule or compatible model connection clears its
-- organization's evaluation stamp, so the next admission evaluates at once.
-- Runs as the writing role, limited to the current organization by RLS;
-- never blocks the write.
CREATE FUNCTION opengeni_private.farm_signal_source_changed()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  BEGIN
    DELETE FROM opengeni_private.farm_signal_evaluations stamp WHERE stamp.account_id = NEW.account_id;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'farm signals re-evaluation not requested (%)', SQLSTATE;
  END;
  RETURN NULL;
END $$;

CREATE TRIGGER farm_signal_schedule_created AFTER INSERT ON scheduled_tasks
  FOR EACH ROW WHEN (NEW.status = 'active' AND NEW.schedule->>'type' = 'interval')
  EXECUTE FUNCTION opengeni_private.farm_signal_source_changed();
CREATE TRIGGER farm_signal_schedule_changed AFTER UPDATE OF schedule, status, deleted_at, action ON scheduled_tasks
  FOR EACH ROW WHEN ((OLD.schedule->>'type' = 'interval' OR NEW.schedule->>'type' = 'interval')
    AND (OLD.schedule IS DISTINCT FROM NEW.schedule OR OLD.status IS DISTINCT FROM NEW.status
      OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.action IS DISTINCT FROM NEW.action))
  EXECUTE FUNCTION opengeni_private.farm_signal_source_changed();
CREATE TRIGGER farm_signal_connection_created AFTER INSERT ON organization_model_provider_connections
  FOR EACH ROW WHEN (NEW.provider_kind = 'openai_compatible')
  EXECUTE FUNCTION opengeni_private.farm_signal_source_changed();
CREATE TRIGGER farm_signal_connection_changed
  AFTER UPDATE OF endpoint, label, status, provider_kind ON organization_model_provider_connections
  FOR EACH ROW WHEN ((OLD.provider_kind = 'openai_compatible' OR NEW.provider_kind = 'openai_compatible')
    AND (OLD.endpoint IS DISTINCT FROM NEW.endpoint OR OLD.label IS DISTINCT FROM NEW.label
      OR OLD.status IS DISTINCT FROM NEW.status OR OLD.provider_kind IS DISTINCT FROM NEW.provider_kind))
  EXECUTE FUNCTION opengeni_private.farm_signal_source_changed();

DO $farm_signals$
DECLARE data_schema text := current_schema();
BEGIN
  -- 1566's settings plus the farm signals settings (off until set).
  EXECUTE format($create$
    CREATE OR REPLACE FUNCTION opengeni_private.signup_network_velocity_settings(p_data_schema text)
    RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $body$
      SELECT jsonb_build_object(
        'revision', coalesce(current.revision, 0),
        'mode', coalesce(current.mode, 'off'),
        'windowHours', coalesce(current.window_hours, 24),
        'exactHoldThreshold', coalesce(current.exact_hold_threshold, 3),
        'prefixHoldThreshold', CASE WHEN current.revision IS NULL THEN NULL ELSE current.prefix_hold_threshold END,
        'rateLimitEnabled', coalesce(current.rate_limit_enabled, false),
        'rateLimitMax', coalesce(current.rate_limit_max, 5),
        'rateLimitWindowHours', 1,
        'deniedNetworkMode', coalesce(current.denied_network_mode, 'off'),
        'deniedNetworkLookbackDays', 90,
        'signInNetworkMode', coalesce(current.sign_in_network_mode, 'off'),
        'emailDomainMode', coalesce(current.email_domain_mode, 'observe'),
        'emailDomainHoldThreshold', coalesce(current.email_domain_hold_threshold, 3),
        'emailDomainWindowMinutes', coalesce(current.email_domain_window_minutes, 60),
        'burstMode', coalesce(current.burst_mode, 'enforce'),
        'burstHoldThreshold', coalesce(current.burst_hold_threshold, 4),
        'burstWindowSeconds', coalesce(current.burst_window_seconds, 10),
        'deniedDomainMode', coalesce(current.denied_domain_mode, 'enforce'),
        'deniedDomainHoldThreshold', coalesce(current.denied_domain_hold_threshold, 2),
        'deniedDomainLookbackDays', coalesce(current.denied_domain_lookback_days, 30),
        'disposableMailMode', coalesce(current.disposable_mail_mode, 'enforce'),
        'slowDomainMode', coalesce(current.slow_domain_mode, 'enforce'),
        'slowDomainHoldThreshold', coalesce(current.slow_domain_hold_threshold, 3),
        'slowDomainWindowHours', coalesce(current.slow_domain_window_hours, 24),
        'cardVerificationMode', CASE WHEN coalesce((SELECT gate.enabled FROM %1$I.card_verification_gate_revisions gate
          ORDER BY gate.revision DESC LIMIT 1), false) THEN 'enforce' ELSE 'off' END,
        'heedeoSignupMode', coalesce((SELECT heedeo.mode FROM opengeni_private.signup_heedeo_mode_revisions heedeo
          WHERE heedeo.data_schema = p_data_schema ORDER BY heedeo.revision DESC LIMIT 1), 'off'),
        'farmSignalsMode', coalesce(current.farm_signals_mode, 'off'),
        'farmSignalsHoldMinSignals', coalesce(current.farm_signals_hold_min_signals, 2),
        'farmSignalsExemptEmailPatterns', to_jsonb(coalesce(current.farm_signals_exempt_email_patterns, '{}'::text[])),
        'operator', current.operator,
        'changedAt', current.changed_at)
      FROM (SELECT 1) AS one
      LEFT JOIN LATERAL (
        SELECT * FROM opengeni_private.signup_network_velocity_revisions r
        WHERE r.data_schema = p_data_schema ORDER BY r.revision DESC LIMIT 1
      ) AS current ON true
    $body$;
  $create$, data_schema);
  REVOKE ALL ON FUNCTION opengeni_private.signup_network_velocity_settings(text) FROM PUBLIC;
END $farm_signals$;

-- 1566's setter, plus farmSignalsMode ('off', 'observe' or 'enforce'),
-- farmSignalsHoldMinSignals (1-4) and farmSignalsExemptEmailPatterns (up to
-- 50 lowercase LIKE patterns of 3-200 characters, each with at least 3
-- characters that are not wildcards). Changing any of them while the mode is
-- not off sweeps every candidate now; the result carries the counts.
CREATE OR REPLACE FUNCTION opengeni_private.set_signup_network_velocity(
  p_changes jsonb, p_operator text, p_reason text, p_expected_revision bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE target text := session_tenancy_fence_target_schema()::regnamespace::text;
  previous jsonb; merged jsonb; unknown_keys text[]; result opengeni_private.signup_network_velocity_revisions%ROWTYPE;
  outcome jsonb;
BEGIN
  IF p_expected_revision IS NULL OR p_changes IS NULL OR jsonb_typeof(p_changes) <> 'object' THEN
    RAISE EXCEPTION 'Signup network velocity settings need a change object and the expected revision'
      USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(key) INTO unknown_keys FROM jsonb_object_keys(p_changes) AS key
    WHERE key NOT IN ('mode','windowHours','exactHoldThreshold','prefixHoldThreshold','rateLimitEnabled',
      'rateLimitMax','deniedNetworkMode','signInNetworkMode','emailDomainMode','emailDomainHoldThreshold',
      'emailDomainWindowMinutes','burstMode','burstHoldThreshold','burstWindowSeconds','deniedDomainMode',
      'deniedDomainHoldThreshold','deniedDomainLookbackDays','disposableMailMode','slowDomainMode',
      'slowDomainHoldThreshold','slowDomainWindowHours','cardVerificationMode','heedeoSignupMode',
      'farmSignalsMode','farmSignalsHoldMinSignals','farmSignalsExemptEmailPatterns');
  IF unknown_keys IS NOT NULL THEN
    RAISE EXCEPTION 'Unknown signup network velocity settings: %', array_to_string(unknown_keys, ', ')
      USING ERRCODE = '22023';
  END IF;
  IF p_changes ? 'cardVerificationMode' AND (jsonb_typeof(p_changes->'cardVerificationMode') <> 'string'
    OR p_changes->>'cardVerificationMode' NOT IN ('off', 'enforce')) THEN
    RAISE EXCEPTION 'cardVerificationMode must be off or enforce' USING ERRCODE = '22023';
  END IF;
  IF p_changes ? 'heedeoSignupMode' AND (jsonb_typeof(p_changes->'heedeoSignupMode') <> 'string'
    OR p_changes->>'heedeoSignupMode' NOT IN ('off', 'shadow', 'enforce')) THEN
    RAISE EXCEPTION 'heedeoSignupMode must be off, shadow or enforce' USING ERRCODE = '22023';
  END IF;
  IF p_changes ? 'farmSignalsMode' AND (jsonb_typeof(p_changes->'farmSignalsMode') <> 'string'
    OR p_changes->>'farmSignalsMode' NOT IN ('off', 'observe', 'enforce')) THEN
    RAISE EXCEPTION 'farmSignalsMode must be off, observe or enforce' USING ERRCODE = '22023';
  END IF;
  IF p_changes ? 'farmSignalsHoldMinSignals' AND (jsonb_typeof(p_changes->'farmSignalsHoldMinSignals') <> 'number'
    OR (p_changes->>'farmSignalsHoldMinSignals')::numeric NOT IN (1, 2, 3, 4)) THEN
    RAISE EXCEPTION 'farmSignalsHoldMinSignals must be 1, 2, 3 or 4' USING ERRCODE = '22023';
  END IF;
  IF p_changes ? 'farmSignalsExemptEmailPatterns' AND (jsonb_typeof(p_changes->'farmSignalsExemptEmailPatterns') <> 'array'
    OR jsonb_array_length(p_changes->'farmSignalsExemptEmailPatterns') > 50
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_changes->'farmSignalsExemptEmailPatterns') AS pattern
      WHERE jsonb_typeof(pattern) <> 'string' OR char_length(pattern #>> '{}') NOT BETWEEN 3 AND 200
        OR pattern #>> '{}' <> lower(btrim(pattern #>> '{}'))
        OR char_length(replace(replace(pattern #>> '{}', '%', ''), '_', '')) < 3)) THEN
    RAISE EXCEPTION 'farmSignalsExemptEmailPatterns must be up to 50 lowercase LIKE patterns of 3-200 characters'
      USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('signup-network-velocity:' || target, 0));
  previous := opengeni_private.signup_network_velocity_settings(target);
  IF p_expected_revision <> (previous->>'revision')::bigint THEN
    RAISE EXCEPTION 'Signup network velocity settings changed' USING ERRCODE = '40001';
  END IF;
  merged := previous || p_changes;
  INSERT INTO opengeni_private.signup_network_velocity_revisions(data_schema, revision, mode, window_hours,
    exact_hold_threshold, prefix_hold_threshold, rate_limit_enabled, rate_limit_max, denied_network_mode,
    sign_in_network_mode, email_domain_mode, email_domain_hold_threshold, email_domain_window_minutes,
    burst_mode, burst_hold_threshold, burst_window_seconds, denied_domain_mode, denied_domain_hold_threshold,
    denied_domain_lookback_days, disposable_mail_mode, slow_domain_mode, slow_domain_hold_threshold,
    slow_domain_window_hours, farm_signals_mode, farm_signals_hold_min_signals,
    farm_signals_exempt_email_patterns, operator, reason)
  VALUES (target, (previous->>'revision')::bigint + 1, merged->>'mode', (merged->>'windowHours')::integer,
    (merged->>'exactHoldThreshold')::integer, (merged->>'prefixHoldThreshold')::integer,
    (merged->>'rateLimitEnabled')::boolean, (merged->>'rateLimitMax')::integer,
    merged->>'deniedNetworkMode', merged->>'signInNetworkMode', merged->>'emailDomainMode',
    (merged->>'emailDomainHoldThreshold')::integer, (merged->>'emailDomainWindowMinutes')::integer,
    merged->>'burstMode', (merged->>'burstHoldThreshold')::integer, (merged->>'burstWindowSeconds')::integer,
    merged->>'deniedDomainMode', (merged->>'deniedDomainHoldThreshold')::integer,
    (merged->>'deniedDomainLookbackDays')::integer, merged->>'disposableMailMode', merged->>'slowDomainMode',
    (merged->>'slowDomainHoldThreshold')::integer, (merged->>'slowDomainWindowHours')::integer,
    merged->>'farmSignalsMode', (merged->>'farmSignalsHoldMinSignals')::integer,
    ARRAY(SELECT jsonb_array_elements_text(merged->'farmSignalsExemptEmailPatterns')),
    p_operator, p_reason)
  RETURNING * INTO result;
  IF p_changes ? 'cardVerificationMode'
    AND (p_changes->>'cardVerificationMode') IS DISTINCT FROM (previous->>'cardVerificationMode') THEN
    INSERT INTO card_verification_gate_revisions (enabled, changed_by, reason)
      VALUES (p_changes->>'cardVerificationMode' = 'enforce', btrim(p_operator), btrim(p_reason));
  END IF;
  IF p_changes ? 'heedeoSignupMode'
    AND (p_changes->>'heedeoSignupMode') IS DISTINCT FROM (previous->>'heedeoSignupMode') THEN
    INSERT INTO opengeni_private.signup_heedeo_mode_revisions (data_schema, revision, mode, changed_by, reason)
      VALUES (target, coalesce((SELECT max(heedeo.revision) FROM opengeni_private.signup_heedeo_mode_revisions heedeo
          WHERE heedeo.data_schema = target), 0) + 1,
        p_changes->>'heedeoSignupMode', btrim(p_operator), btrim(p_reason));
  END IF;
  outcome := jsonb_build_object('previous', previous - 'operator' - 'changedAt',
    'current', opengeni_private.signup_network_velocity_settings(target));
  IF p_changes ?| ARRAY['farmSignalsMode', 'farmSignalsHoldMinSignals', 'farmSignalsExemptEmailPatterns']
    AND merged->>'farmSignalsMode' <> 'off' THEN
    BEGIN
      outcome := outcome || jsonb_build_object('farmSignalsSweep', opengeni_private.sweep_farm_signals(2000));
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'farm signals sweep skipped (%)', SQLSTATE;
      outcome := outcome || jsonb_build_object('farmSignalsSweep', jsonb_build_object('error', SQLSTATE));
    END;
  END IF;
  RETURN outcome;
END $$;
REVOKE ALL ON FUNCTION opengeni_private.set_signup_network_velocity(jsonb,text,text,bigint) FROM PUBLIC;

-- 1494's eligibility, plus farm signals (fail open, evaluated at most every
-- 6 hours, only under the organization's own scope).
CREATE OR REPLACE FUNCTION free_plan_credit_eligible(p_account_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $body$
DECLARE signup_not_before timestamptz;
BEGIN
  PERFORM opengeni_private.evaluate_promotion_abuse(p_account_id);
  -- Fail open: an unexpected rule failure never blocks admission or Free
  -- issuance; the next evaluation retries.
  BEGIN
    PERFORM opengeni_private.evaluate_signup_network_velocity(p_account_id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'signup network velocity evaluation skipped (%)', SQLSTATE;
  END;
  BEGIN
    PERFORM opengeni_private.evaluate_signup_denied_network(p_account_id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'signup denied network evaluation skipped (%)', SQLSTATE;
  END;
  BEGIN
    PERFORM opengeni_private.evaluate_signup_email_cluster(p_account_id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'signup email cluster evaluation skipped (%)', SQLSTATE;
  END;
  IF p_account_id = opengeni_private.current_account_id() THEN
    BEGIN
      PERFORM opengeni_private.evaluate_farm_signals(p_account_id, false);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'farm signals evaluation skipped (%)', SQLSTATE;
      -- Keep the 6-hour cadence after a failure: the savepoint rolled back
      -- the evaluation's own stamp, and an organization that keeps failing
      -- must not be evaluated again on every model call.
      BEGIN
        INSERT INTO opengeni_private.farm_signal_evaluations (account_id, data_schema, evaluated_at)
          VALUES (p_account_id, session_tenancy_fence_target_schema()::regnamespace::text, clock_timestamp())
          ON CONFLICT (account_id, data_schema) DO UPDATE SET evaluated_at = excluded.evaluated_at;
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
    END;
  END IF;
  IF p_account_id IS DISTINCT FROM opengeni_private.current_account_id() THEN
    RAISE EXCEPTION 'Plan account scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM promotion_enforcement WHERE enabled) AND EXISTS
    (SELECT 1 FROM promotion_decisions WHERE account_id=p_account_id AND decision <> 'eligible') THEN
    RETURN false;
  END IF;
  SELECT cutoff.not_before INTO signup_not_before FROM opengeni_private.free_credit_signup_cutoff_revisions cutoff
    WHERE cutoff.data_schema = session_tenancy_fence_target_schema()::regnamespace::text
    ORDER BY cutoff.revision DESC LIMIT 1;
  IF NOT EXISTS (SELECT 1 FROM credit_ledger_entries trial WHERE trial.account_id = p_account_id
    AND trial.type = 'grant' AND trial.source_type = 'verified_signup_trial'
    AND trial.idempotency_key = 'verified-signup-trial:v1:' || trial.source_id AND trial.amount_micros >= 0
    AND (signup_not_before IS NULL OR EXISTS (SELECT 1 FROM auth_users signup_owner
      WHERE signup_owner.id = trial.source_id AND signup_owner.created_at >= signup_not_before))) THEN
    RETURN false;
  END IF;
  -- Only Free issuance claims the card (packages/db/src/subscription-plans.ts).
  RETURN opengeni_private.free_credit_card_ok(p_account_id,
    coalesce(pg_catalog.current_setting('opengeni.free_credit_card_claim', true), '') = 'on');
END $body$;

-- CREATE OR REPLACE keeps owners and ACLs. Pin the search paths, as 1494,
-- keep the new routines owner-only, and grant the runtime roles their table
-- privileges (provisioning converges the same grants when the roles are
-- created later).
DO $install$
DECLARE data_schema text := current_schema(); routine regprocedure; application_role text;
BEGIN
  FOR routine IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname = data_schema AND p.proname = 'free_plan_credit_eligible')
      OR (n.nspname = 'opengeni_private' AND p.proname IN ('set_signup_network_velocity',
        'evaluate_farm_signals', 'sweep_farm_signals'))
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, %I, opengeni_private, pg_temp', routine, data_schema);
  END LOOP;
  FOR routine IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'opengeni_private' AND p.proname IN ('farm_signal_tunnel_suffix',
      'farm_signal_endpoint_host', 'farm_signal_masked_host', 'farm_signal_connection_matches',
      'farm_signal_schedule_seconds', 'evaluate_farm_signals', 'sweep_farm_signals', 'farm_signal_source_changed')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', routine);
  END LOOP;
  FOR application_role IN
    SELECT role_value.rolname
    FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_catalog.pg_roles role_value ON role_value.rolname = configured.value
    UNION SELECT 'opengeni_app'
      WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('GRANT SELECT, DELETE ON TABLE opengeni_private.farm_signal_evaluations TO %I', application_role);
  END LOOP;
END $install$;
