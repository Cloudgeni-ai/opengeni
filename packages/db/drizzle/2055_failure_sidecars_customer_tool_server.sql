-- deployment-mode: rolling
-- The failure companion (1748) exports a failed turn's `failureOrigin` only
-- when it is one of a fixed set of values. `turn.failed` now records
-- `customer_tool_server` (a required tool server the customer attached could
-- not be set up), the same origin the turns metric already reports, so the
-- set gains it; before, such a turn exported `platform`, and without this it
-- would export NULL. The function is replaced in place with the same
-- signature, owner and grants (CREATE OR REPLACE keeps its ACL); its lease
-- check, code and recovery columns are unchanged, and any other value still
-- exports NULL. Older binaries and consumers are unaffected: the column was
-- already text, and they never wrote this value.
SET LOCAL lock_timeout = '5s';

DO $failure_sidecars_tool_server$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_host_export.host_export_claim_failure_sidecars(p_export_kind text, p_consumer_id text, p_lease_token uuid) RETURNS TABLE(export_cursor bigint, failure_code text, failure_origin text, failure_recovery text)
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
              'none', 'platform', 'customer_provider', 'customer_plan', 'customer_tool_server'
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
$failure_sidecars_tool_server$;
