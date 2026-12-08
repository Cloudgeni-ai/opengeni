-- deployment-mode: rolling
-- Per-turn failure analytics (docs/goals.md, "Failed automatic continuations").
--
-- A failed turn's `turn.failed` payload carries its failure `code`, and since
-- this release its `failureOrigin` (platform, customer_provider,
-- customer_plan) and `recoveryHint` (user, reset, automatic, wait). Analytics
-- consumers that read only content-free columns and never event payloads
-- (Opengeni managed analytics) read them through
-- `opengeni_host_export.host_export_claim_failure_sidecars(kind, consumer,
-- lease)`, in the same transaction as the claim, like
-- `host_export_claim_analytics_sidecars`. It returns one row per leased
-- cursor; the three columns are NULL except on `turn.failed` rows, and each
-- exports NULL unless it matches its fixed format, so free text never leaves
-- the database through them.
--
-- Additive: no table, column or trigger changes. Older binaries and
-- consumers never call it. It is a SECURITY DEFINER in the host-export
-- schema with no runtime or PUBLIC EXECUTE; existing exporter roles keep
-- parity with the analytics sidecar function's ACL.
SET LOCAL lock_timeout = '5s';

-- The function reads the data schema's tables, so the body names it; the
-- schema is filled in from the migration session like 1716 does.
DO $failure_sidecars$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE FUNCTION opengeni_host_export.host_export_claim_failure_sidecars(p_export_kind text, p_consumer_id text, p_lease_token uuid) RETURNS TABLE(export_cursor bigint, failure_code text, failure_origin text, failure_recovery text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $body$
    DECLARE
      v_consumer {{schema}}.host_export_consumers%ROWTYPE;
    BEGIN
      SELECT * INTO v_consumer
      FROM {{schema}}.host_export_consumers c
      WHERE c.export_kind = p_export_kind
        AND c.consumer_id = p_consumer_id
      FOR UPDATE;
      IF NOT FOUND
        OR v_consumer.lease_token IS DISTINCT FROM p_lease_token
        OR v_consumer.lease_from IS NULL
        OR v_consumer.lease_through IS NULL
        OR v_consumer.lease_expires_at IS NULL
        OR v_consumer.lease_expires_at <= now() THEN
        RAISE EXCEPTION 'host export lease is not current'
          USING ERRCODE = '55000';
      END IF;

      RETURN QUERY
      SELECT
        o.export_cursor,
        CASE
          WHEN o.event_type = 'turn.failed'
            AND jsonb_typeof(o.payload -> 'code') = 'string'
            AND (o.payload ->> 'code') ~ '^[a-z][a-z0-9_]{0,63}$'
          THEN o.payload ->> 'code'
        END,
        CASE
          WHEN o.event_type = 'turn.failed'
            AND jsonb_typeof(o.payload -> 'failureOrigin') = 'string'
            AND (o.payload ->> 'failureOrigin') IN (
              'none', 'platform', 'customer_provider', 'customer_plan'
            )
          THEN o.payload ->> 'failureOrigin'
        END,
        CASE
          WHEN o.event_type = 'turn.failed'
            AND jsonb_typeof(o.payload -> 'recoveryHint') = 'string'
            AND (o.payload ->> 'recoveryHint') IN ('user', 'reset', 'automatic', 'wait')
          THEN o.payload ->> 'recoveryHint'
        END
      FROM {{schema}}.host_export_outbox o
      WHERE o.export_kind = p_export_kind
        AND o.export_cursor > v_consumer.lease_from
        AND o.export_cursor <= v_consumer.lease_through
      ORDER BY o.export_cursor;
    END $body$;
$definition$, '{{schema}}', data_schema);
END
$failure_sidecars$;

REVOKE ALL ON FUNCTION opengeni_host_export.host_export_claim_failure_sidecars(text, text, uuid) FROM PUBLIC;

-- A migration-only upgrade does not re-run role provisioning: grant the new
-- companion to every role that can already call the analytics companion.
DO $$
DECLARE
  v_grantee text;
BEGIN
  FOR v_grantee IN
    SELECT DISTINCT acl.grantee::regrole::text
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
    WHERE p.oid = 'opengeni_host_export.host_export_claim_analytics_sidecars(text, text, uuid)'::regprocedure
      AND acl.privilege_type = 'EXECUTE'
      AND acl.grantee <> 0
      AND acl.grantee <> p.proowner
  LOOP
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION opengeni_host_export.host_export_claim_failure_sidecars(text, text, uuid) TO %s',
      v_grantee
    );
  END LOOP;
END $$;
