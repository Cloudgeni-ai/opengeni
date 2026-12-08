-- deployment-mode: rolling
-- Where credits go: every credit debit records the source of the work that
-- spent it, so the usage view can split spend into interactive chats,
-- schedules and automations, apps (API keys, embedding and Sites) and other
-- work, with spend by workers (child sessions) as a separate dimension.
--
--   spend_source  interactive  a person in a chat (web, Slack, voice)
--                 schedule     a scheduled task or event-triggered automation
--                 app          an API key, SDK or embedding host, MCP client,
--                              Site, or a Site's platform usage
--                 other        Opengeni's own maintenance work, or anything
--                              whose origin was not recorded
--   spend_worker  the debit was spent in a child session (a worker another
--                 session started); its source is still the root origin, so
--                 a worker of a scheduled task counts as schedule
--
-- The source is the origin of the root request. A scheduled or automation
-- run is its own root (it keeps its creator's chain for authority only).
-- Otherwise the root comes from the debit turn's causal chain
-- (initiator_context via) or, for a worker turn without one, the chain its
-- worker session was created with: the latest scheduled or automation turn
-- in it, else the first visible turn; for a worker with neither, the first
-- turn of its root session; otherwise the turn itself. A root is classified
-- by the surface frozen on it; turns without a surface fall back to the
-- scheduled run, funding origin, Site and initiator they were admitted with. A debit
-- that names only its chat (metadata sessionId, or agentSessionId for a
-- model call an agent made through the API, which names its turn as
-- agentTurnId when it knows it) starts from that chat's
-- root; a debit without either falls back to its Site, funding origin and
-- initiating person. Credits keep NULL; accounting movements (negative but
-- not spend) are stamped too and spend readers exclude them by type.
--
-- The database stamps both columns on insert (a writer cannot choose them),
-- so every binary, the previous release included, records them without code
-- changes. They are immutable once set. An UPDATE that names spend_source on
-- a row that has none asks the database to classify it (the 1883 backfill);
-- other updates do not run the trigger. The stamping reads the debit's turn
-- and session under the writer's own tenant scope, like
-- model_debit_site_attribution: a row it cannot see falls back as above, and
-- it never raises for one (it reads sessions only under the runtime protocol
-- marker that the sessions policy requires). Readers treat a NULL debit as
-- other.
--
-- credit_spend_source_backfill_* let the owner alone read and classify
-- unclassified debits while the 1883 backfill sets its own transaction-local
-- marker (packages/db/src/migrate.ts), as
-- docs/force-rls-migration-backfills.md describes. The runtime role never
-- evaluates them.
--
-- Rolling: two nullable columns (no rewrite), a NOT VALID check, a BEFORE
-- trigger that only fills the new columns, two owner-only policies, and an
-- index-friendly body for stamp_model_debit_site with the same result. The
-- previous release never reads or writes the columns.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- The check stays NOT VALID: every row that predates it is NULL, which it
-- admits, and validating would only scan the whole ledger to confirm that.
ALTER TABLE credit_ledger_entries
  ADD COLUMN spend_source text,
  ADD COLUMN spend_worker boolean,
  ADD CONSTRAINT credit_ledger_spend_source_check CHECK (
    spend_source IS NULL OR spend_source IN ('interactive', 'schedule', 'app', 'other')
  ) NOT VALID;
COMMENT ON COLUMN credit_ledger_entries.spend_source IS 'Root origin of the work a debit paid for (interactive, schedule, app, other); stamped by the database on every negative entry (accounting movements such as refunds and expiry too; spend readers exclude them by type), NULL on credits and on debits not yet classified.';
COMMENT ON COLUMN credit_ledger_entries.spend_worker IS 'Whether the debit was spent in a child session (a worker); stamped with spend_source.';

DO $migration$
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE FUNCTION stamp_credit_spend_source() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', {{schema}}, 'pg_temp'
    AS $body$
DECLARE
  uuid_shape constant text :=
    '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  turn_key text;
  session_key text;
  turn_uuid uuid;
  turn_chain jsonb;
  session_chain jsonb;
  chain jsonb;
  hop_ids uuid[];
  facts record;
  root_facts record;
  deleted_facts record;
  session_facts record;
  live boolean := false;
  deleted boolean := false;
  root_session uuid;
  worker boolean := false;
  scheduled boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.spend_source IS NOT NULL THEN
      IF NEW.spend_source IS DISTINCT FROM OLD.spend_source
        OR NEW.spend_worker IS DISTINCT FROM OLD.spend_worker THEN
        RAISE EXCEPTION 'Credit spend source is immutable' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.spend_source IS NULL THEN
      NEW.spend_worker := OLD.spend_worker;
      RETURN NEW;
    END IF;
  END IF;
  NEW.spend_source := NULL;
  NEW.spend_worker := NULL;
  IF NEW.amount_micros >= 0 THEN
    RETURN NEW;
  END IF;

  IF NEW.source_type = 'site_platform' THEN
    NEW.spend_source := 'app';
    NEW.spend_worker := false;
    RETURN NEW;
  END IF;

  turn_key := coalesce(NEW.metadata->>'turnId', NEW.metadata->>'agentTurnId');
  IF turn_key IS NULL AND NEW.source_type = 'model_response' THEN
    turn_key := split_part(NEW.source_id, ':', 1);
  END IF;

  -- Under row security, reading sessions needs the runtime protocol marker
  -- every app writer and the 1883 backfill set (the
  -- sessions_variable_set_attachments_protocol_v1 policy raises without it);
  -- such a writer without it falls back to the debit's own attribution
  -- instead of failing the debit.
  session_key := coalesce(NEW.metadata->>'sessionId', NEW.metadata->>'agentSessionId');
  IF NEW.workspace_id IS NOT NULL AND (turn_key ~ uuid_shape OR session_key ~ uuid_shape)
    AND (pg_catalog.current_setting('opengeni.session_variable_set_attachments_v1', true) = '1'
      OR pg_catalog.current_setting('application_name', true)
        = 'opengeni-lossless-v1-session-variable-sets-v1'
      OR NOT pg_catalog.row_security_active('sessions')) THEN
    IF turn_key ~ uuid_shape THEN
      SELECT turn.surface, turn.source, turn.billing_origin, turn.initiator_kind,
          turn.initiating_human_subject_id AS human, turn.initiator_context AS context,
          session.site_id, session.root_session_id, session.root_session_id <> session.id AS worker,
          session.created_by_context AS session_context
        INTO facts
        FROM session_turns turn
        JOIN sessions session
          ON session.workspace_id = turn.workspace_id AND session.id = turn.session_id
        WHERE turn.workspace_id = NEW.workspace_id AND turn.account_id = NEW.account_id
          AND turn.id = turn_key::uuid;
      live := FOUND;
    END IF;
    IF live THEN
      turn_uuid := turn_key::uuid;
      worker := coalesce(facts.worker, false);
      -- A scheduled or automation turn starts its own request: it keeps its
      -- creator's chain for authority, not as the origin of its spend
      -- (surface-less legacy runs by the same signals the classifier uses).
      IF (facts.surface IN ('scheduled', 'automation')
          OR (facts.surface IS NULL AND (facts.source = 'scheduled_task'
            OR (jsonb_typeof(facts.context) = 'object' AND facts.context ? 'scheduledRunIds'))))
          IS NOT TRUE THEN
        IF worker THEN
          root_session := facts.root_session_id;
          IF jsonb_typeof(facts.session_context) = 'object'
            AND jsonb_typeof(facts.session_context->'via') = 'array' THEN
            session_chain := facts.session_context->'via';
          END IF;
        END IF;
        IF jsonb_typeof(facts.context) = 'object' AND jsonb_typeof(facts.context->'via') = 'array' THEN
          turn_chain := facts.context->'via';
        END IF;
      END IF;
    ELSIF turn_key ~ uuid_shape THEN
      -- A turn of a chat deleted before the debit settled (1871).
      SELECT deleted_turn.billing_origin, deleted_turn.initiating_human_subject_id AS human,
          deleted_session.site_id, deleted_session.root_session_id,
          deleted_session.root_session_id <> deleted_session.session_id AS worker
        INTO deleted_facts
        FROM deleted_session_turns deleted_turn
        JOIN deleted_sessions deleted_session
          ON deleted_session.workspace_id = deleted_turn.workspace_id
          AND deleted_session.session_id = deleted_turn.session_id
        WHERE deleted_turn.workspace_id = NEW.workspace_id
          AND deleted_turn.account_id = NEW.account_id
          AND deleted_turn.turn_id = turn_key::uuid;
      IF FOUND THEN
        deleted := true;
        worker := coalesce(deleted_facts.worker, false);
        IF worker THEN
          root_session := deleted_facts.root_session_id;
        END IF;
      END IF;
    END IF;

    -- A debit that names its chat but no turn (a model call an agent made
    -- through the API) starts from that chat.
    IF NOT live AND NOT deleted AND session_key ~ uuid_shape THEN
      SELECT session.root_session_id, session.root_session_id <> session.id AS worker,
          session.created_by_context AS session_context
        INTO session_facts
        FROM sessions session
        WHERE session.workspace_id = NEW.workspace_id AND session.account_id = NEW.account_id
          AND session.id = session_key::uuid;
      IF FOUND THEN
        worker := coalesce(session_facts.worker, false);
        root_session := session_facts.root_session_id;
        IF worker AND jsonb_typeof(session_facts.session_context) = 'object'
          AND jsonb_typeof(session_facts.session_context->'via') = 'array' THEN
          session_chain := session_facts.session_context->'via';
        END IF;
      END IF;
    END IF;

    -- The root request comes from the debit turn's causal chain or, for a
    -- worker turn whose own chain names none (goal continuations, internal
    -- updates), the chain its worker session was created with: the latest
    -- scheduled or automation turn in it (a run starts a new request, even
    -- one created by another chat's agent or inside a person's chat), else
    -- the first visible turn. Chains hold at most 32 hops; one index probe
    -- per hop.
    FOREACH chain IN ARRAY ARRAY[turn_chain, session_chain] LOOP
      CONTINUE WHEN chain IS NULL;
      hop_ids := ARRAY(
        SELECT CASE WHEN jsonb_typeof(hop.value) = 'object' AND hop.value->>'turnId' ~ uuid_shape
          THEN (hop.value->>'turnId')::uuid END
        FROM jsonb_array_elements(chain) WITH ORDINALITY AS hop(value, position)
        ORDER BY hop.position);
      SELECT turn.surface, turn.source, turn.billing_origin, turn.initiator_kind,
          turn.initiating_human_subject_id AS human, turn.initiator_context AS context,
          session.site_id, session.root_session_id, session.root_session_id <> session.id AS worker,
          session.created_by_context AS session_context
        INTO root_facts
        FROM session_turns turn
        JOIN sessions session
          ON session.workspace_id = turn.workspace_id AND session.id = turn.session_id
        WHERE turn.workspace_id = NEW.workspace_id AND turn.account_id = NEW.account_id
          AND turn.id = ANY (hop_ids) AND turn.id IS DISTINCT FROM turn_uuid
        ORDER BY (turn.surface IN ('scheduled', 'automation')
            OR (turn.surface IS NULL AND (turn.source = 'scheduled_task'
              OR (jsonb_typeof(turn.initiator_context) = 'object'
                AND turn.initiator_context ? 'scheduledRunIds')))) IS TRUE DESC,
          CASE WHEN (turn.surface IN ('scheduled', 'automation')
              OR (turn.surface IS NULL AND (turn.source = 'scheduled_task'
                OR (jsonb_typeof(turn.initiator_context) = 'object'
                  AND turn.initiator_context ? 'scheduledRunIds')))) IS TRUE
            THEN -array_position(hop_ids, turn.id) ELSE array_position(hop_ids, turn.id) END
        LIMIT 1;
      IF FOUND THEN
        facts := root_facts;
        live := true;
        root_session := NULL;
        EXIT;
      END IF;
    END LOOP;

    -- A worker whose chains name no visible root (from before via hops, a
    -- deleted worker), or a debit with only its chat: the root session's
    -- first turn is the request that started the tree.
    IF root_session IS NOT NULL THEN
      SELECT turn.surface, turn.source, turn.billing_origin, turn.initiator_kind,
          turn.initiating_human_subject_id AS human, turn.initiator_context AS context,
          session.site_id, session.root_session_id, false AS worker,
          session.created_by_context AS session_context
        INTO root_facts
        FROM session_turns turn
        JOIN sessions session
          ON session.workspace_id = turn.workspace_id AND session.id = turn.session_id
        WHERE turn.workspace_id = NEW.workspace_id AND turn.account_id = NEW.account_id
          AND turn.session_id = root_session
        ORDER BY turn.position
        LIMIT 1;
      IF FOUND THEN
        facts := root_facts;
        live := true;
      END IF;
    END IF;

    IF live THEN
      scheduled := facts.source = 'scheduled_task'
        OR (jsonb_typeof(facts.context) = 'object' AND facts.context ? 'scheduledRunIds');
      NEW.spend_source := CASE
        WHEN facts.surface IN ('web', 'slack', 'voice') THEN 'interactive'
        WHEN facts.surface IN ('scheduled', 'automation') THEN 'schedule'
        WHEN facts.surface IN ('api_key', 'embedded', 'site', 'mcp') THEN 'app'
        WHEN facts.surface = 'system' THEN 'other'
        WHEN scheduled THEN 'schedule'
        WHEN facts.site_id IS NOT NULL OR facts.billing_origin = 'api' OR facts.source = 'api'
          THEN 'app'
        WHEN facts.human IS NOT NULL OR facts.initiator_kind = 'subject' THEN 'interactive'
        ELSE 'other'
      END;
      NEW.spend_worker := worker;
      RETURN NEW;
    END IF;
    IF deleted THEN
      NEW.spend_source := CASE
        WHEN deleted_facts.site_id IS NOT NULL OR deleted_facts.billing_origin = 'api' THEN 'app'
        WHEN deleted_facts.human IS NOT NULL THEN 'interactive'
        ELSE 'other'
      END;
      NEW.spend_worker := worker;
      RETURN NEW;
    END IF;
  END IF;

  -- No visible turn: the debit's own attribution.
  NEW.spend_source := CASE
    WHEN NEW.site_id IS NOT NULL
      OR coalesce(NEW.usage_origin, NEW.metadata->>'billingOrigin') = 'api' THEN 'app'
    WHEN NEW.metadata->>'initiatingHumanSubjectId' IS NOT NULL THEN 'interactive'
    ELSE 'other'
  END;
  NEW.spend_worker := false;
  RETURN NEW;
END
$body$;
$definition$, '{{schema}}', pg_catalog.quote_ident(current_schema()));
END
$migration$;
REVOKE ALL ON FUNCTION stamp_credit_spend_source() FROM PUBLIC;

-- model_debit_site_attribution, which runs on every model debit before the
-- stamping above, found its session by id::text, which no index serves (a
-- workspace's sessions were filtered one by one). The same lookup through
-- sessions_pkey; a sessionId that is not a lowercase uuid matched no session
-- before and still matches none.
DO $migration$
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION stamp_model_debit_site() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', {{schema}}, 'pg_temp'
    AS $body$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.site_id:=NULL;
    IF NEW.type='model_usage_debit' AND NEW.source_type='model_response'
      AND NEW.metadata->>'sessionId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT s.site_id INTO NEW.site_id FROM sessions s
        WHERE s.account_id=NEW.account_id AND s.workspace_id=NEW.workspace_id
          AND s.id=(NEW.metadata->>'sessionId')::uuid;
    END IF;
  ELSIF NEW.site_id IS DISTINCT FROM OLD.site_id THEN
    RAISE EXCEPTION 'Model debit Site attribution is immutable' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END
$body$;
$definition$, '{{schema}}', pg_catalog.quote_ident(current_schema()));
END
$migration$;

-- Named to run after model_debit_site_attribution (BEFORE triggers fire in
-- name order), so a classified row sees its final site_id.
CREATE TRIGGER spend_source_attribution
  BEFORE INSERT OR UPDATE OF spend_source, spend_worker ON credit_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION stamp_credit_spend_source();

DO $migration$
DECLARE
  target constant regclass := 'credit_ledger_entries'::regclass;
  owner_role name;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(relation.relowner) INTO STRICT owner_role
  FROM pg_catalog.pg_class relation WHERE relation.oid = target;
  EXECUTE pg_catalog.format(
    'CREATE POLICY credit_spend_source_backfill_read ON %s FOR SELECT TO %I '
    'USING (CURRENT_USER = %L::name AND pg_catalog.current_setting(%L, true) = %L)',
    target, owner_role, owner_role, 'opengeni.credit_spend_source_backfill',
    '1883_credit_spend_source_backfill.sql');
  EXECUTE pg_catalog.format(
    'CREATE POLICY credit_spend_source_backfill_classify ON %s FOR UPDATE TO %I '
    'USING (CURRENT_USER = %L::name AND pg_catalog.current_setting(%L, true) = %L) '
    'WITH CHECK (CURRENT_USER = %L::name AND pg_catalog.current_setting(%L, true) = %L)',
    target, owner_role, owner_role, 'opengeni.credit_spend_source_backfill',
    '1883_credit_spend_source_backfill.sql', owner_role,
    'opengeni.credit_spend_source_backfill', '1883_credit_spend_source_backfill.sql');
END
$migration$;
