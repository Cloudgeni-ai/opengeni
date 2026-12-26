-- deployment-mode: rolling
-- The 14-day usage history behind a subscription pool forecast took seconds to
-- read for busy accounts: it read every raw reading and call, millions of rows,
-- to return the few tens of thousands the forecast uses (1099).
--
-- Which rows it returns depends only on one UTC hour at a time: a window's first
-- reading in an hour always opens a five-minute slot, so it is always returned,
-- and a call total never spans two hours. So maintenance now stores that answer
-- once per finished hour, and the read takes stored hours instead of raw rows.
-- The answer is exactly the same. These hours are still read raw:
-- - those not stored yet, which always includes the last one to two hours
-- - the part of an hour where the 14 days start
-- - an hour that holds a window's newest reading, which is returned even when
--   the hour alone would leave it out, and splits the call total around it
-- - an hour that changed after it was stored, until it is stored again
--
-- * `subscription_usage_hours`: the stored answer for a connection's hour, as
--   the finished JSON objects with their times to order by. An hour without a
--   row had no readings or calls.
-- * `subscription_usage_fold`: one row. Every hour before `folded_until` is
--   stored. Its row lock lets one process at a time store hours.
-- * `subscription_usage_late_hours`: hours that a write changed more than 15
--   minutes after the time it records. Rows are only appended, in the same
--   transaction as the write, so a read sees both or neither and no writer
--   waits. Hours are stored one hour after they end, so a write this doesn't
--   note has 45 minutes to commit.
--
-- The two owner-only functions that write the raw tables note late hours.
-- `prune_subscription_usage_history()`, which the worker already runs when
-- `subscription_usage_history_prune_due()` says so, stores hours for about half
-- a second at a time. Until the first two weeks are stored, reads take the raw
-- rows of the rest, as before.
--
-- Rolling: same signatures, grants and answers, and new private tables that
-- only these routines use. The previous release runs all of them unchanged.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE opengeni_private.subscription_usage_hours (
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL REFERENCES subscription_connections(id) ON DELETE CASCADE,
  hour timestamptz NOT NULL,
  reading_at timestamptz[] NOT NULL,
  readings jsonb[] NOT NULL,
  call_at timestamptz[] NOT NULL,
  calls jsonb[] NOT NULL,
  PRIMARY KEY (connection_id, hour, account_id)
);
CREATE INDEX subscription_usage_hours_hour ON opengeni_private.subscription_usage_hours (hour);
CREATE TABLE opengeni_private.subscription_usage_fold (
  singleton boolean PRIMARY KEY CHECK (singleton),
  folded_until timestamptz NOT NULL
);
INSERT INTO opengeni_private.subscription_usage_fold VALUES (true, '-infinity');
-- No foreign key: deleting a connection notes the hours of its deleted calls.
CREATE TABLE opengeni_private.subscription_usage_late_hours (
  connection_id uuid NOT NULL,
  hour timestamptz NOT NULL
);
CREATE INDEX subscription_usage_late_hours_connection
  ON opengeni_private.subscription_usage_late_hours (connection_id, hour);
CREATE INDEX subscription_usage_late_hours_hour
  ON opengeni_private.subscription_usage_late_hours (hour);
REVOKE ALL ON opengeni_private.subscription_usage_hours,
  opengeni_private.subscription_usage_fold,
  opengeni_private.subscription_usage_late_hours FROM PUBLIC;

DO $routines$
DECLARE data_schema text := current_schema();
BEGIN
  EXECUTE format($create$
    CREATE OR REPLACE FUNCTION opengeni_subscription_internal.append_usage_reading(
      p_account uuid, p_connection uuid, reading jsonb)
    RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE item jsonb; observed timestamptz; used double precision;
    BEGIN
      IF reading IS NULL OR jsonb_typeof(reading->'windows') IS DISTINCT FROM 'array' THEN RETURN; END IF;
      observed := to_timestamp((reading->>'observedAt')::double precision / 1000);
      IF observed IS NULL OR NOT isfinite(observed) OR observed < clock_timestamp() - interval '30 days'
        OR observed > clock_timestamp() + interval '5 minutes' THEN RETURN; END IF;
      FOR item IN SELECT value FROM jsonb_array_elements(reading->'windows') LOOP
        IF coalesce(jsonb_typeof(item->'usedPercent'), '') NOT IN ('number', 'null') OR nullif(item->>'id', '') IS NULL THEN CONTINUE; END IF;
        used := (item->>'usedPercent')::double precision;
        IF used < 0 OR used >= 'Infinity'::double precision THEN CONTINUE; END IF;
        INSERT INTO opengeni_private.subscription_usage_readings
          (account_id, connection_id, window_id, observed_at, used_percent, resets_at)
        VALUES (p_account, p_connection, item->>'id', observed, used,
          CASE WHEN jsonb_typeof(item->'resetsAt') = 'number'
            THEN to_timestamp((item->>'resetsAt')::double precision / 1000) ELSE NULL END)
        ON CONFLICT DO NOTHING;
      END LOOP;
      -- Always appended, never skipped because the hour is noted already: that
      -- note may be on its way out with an hour stored before this write.
      IF observed < clock_timestamp() - interval '15 minutes'
        AND observed > clock_timestamp() - interval '15 days' THEN
        INSERT INTO opengeni_private.subscription_usage_late_hours (connection_id, hour)
        VALUES (p_connection, date_bin('1 hour', observed, timestamptz 'epoch'));
      END IF;
    END $body$;
  $create$, data_schema);

  EXECUTE format($create$
    CREATE OR REPLACE FUNCTION opengeni_subscription_internal.capture_usage_call()
    RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO pg_catalog, %1$I, pg_temp
    AS $body$
    BEGIN
      IF TG_OP <> 'INSERT' THEN
        DELETE FROM opengeni_private.subscription_usage_calls WHERE fact_id = OLD.id;
        IF OLD.connection_id IS NOT NULL
          AND OLD.occurred_at < clock_timestamp() - interval '15 minutes'
          AND OLD.occurred_at > clock_timestamp() - interval '15 days' THEN
          INSERT INTO opengeni_private.subscription_usage_late_hours (connection_id, hour)
          VALUES (OLD.connection_id, date_bin('1 hour', OLD.occurred_at, timestamptz 'epoch'));
        END IF;
      END IF;
      IF TG_OP <> 'DELETE' AND NEW.connection_id IS NOT NULL
        AND NEW.estimated_provider_cost_micros IS NOT NULL
        AND NEW.occurred_at >= clock_timestamp() - interval '30 days' THEN
        INSERT INTO opengeni_private.subscription_usage_calls
          (fact_id, account_id, connection_id, occurred_at, units)
        VALUES (NEW.id, NEW.account_id, NEW.connection_id, NEW.occurred_at, NEW.estimated_provider_cost_micros)
        ON CONFLICT (fact_id) DO UPDATE SET connection_id = EXCLUDED.connection_id,
          occurred_at = EXCLUDED.occurred_at, units = EXCLUDED.units;
        IF NEW.occurred_at < clock_timestamp() - interval '15 minutes'
          AND NEW.occurred_at > clock_timestamp() - interval '15 days' THEN
          INSERT INTO opengeni_private.subscription_usage_late_hours (connection_id, hour)
          VALUES (NEW.connection_id, date_bin('1 hour', NEW.occurred_at, timestamptz 'epoch'));
        END IF;
      END IF;
      RETURN NULL;
    END $body$;
  $create$, data_schema);

  EXECUTE format($create$
    CREATE OR REPLACE FUNCTION opengeni_private.subscription_usage_history_prune_due()
    RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO pg_catalog, %1$I, opengeni_private, pg_temp
    AS $body$
      SELECT EXISTS (SELECT 1 FROM opengeni_private.subscription_usage_fold f
        WHERE f.folded_until < date_bin('1 hour', statement_timestamp(), timestamptz 'epoch') - interval '1 hour'
          OR EXISTS (SELECT 1 FROM opengeni_private.subscription_usage_late_hours l
            WHERE l.hour < f.folded_until))
        OR EXISTS (SELECT 1 FROM opengeni_private.subscription_usage_readings
        WHERE observed_at < statement_timestamp() - interval '30 days')
        OR EXISTS (SELECT 1 FROM opengeni_private.subscription_usage_calls
        WHERE occurred_at < statement_timestamp() - interval '30 days')
    $body$;
  $create$, data_schema);

  EXECUTE format($create$
    CREATE OR REPLACE FUNCTION opengeni_private.prune_subscription_usage_history()
    RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO pg_catalog, %1$I, opengeni_private, pg_temp
    AS $body$
    DECLARE
      n integer;
      total integer;
      started timestamptz := clock_timestamp();
      until_hour timestamptz;
      frontier timestamptz;
      this_hour timestamptz;
      -- The connections to store again; NULL stores every connection's hour.
      changed uuid[];
    BEGIN
      DELETE FROM opengeni_private.subscription_usage_readings WHERE ctid IN (
        SELECT ctid FROM opengeni_private.subscription_usage_readings
        WHERE observed_at < statement_timestamp() - interval '30 days' ORDER BY observed_at LIMIT 10000
        FOR UPDATE SKIP LOCKED);
      GET DIAGNOSTICS total = ROW_COUNT;
      DELETE FROM opengeni_private.subscription_usage_calls WHERE fact_id IN (
        SELECT fact_id FROM opengeni_private.subscription_usage_calls
        WHERE occurred_at < statement_timestamp() - interval '30 days' ORDER BY occurred_at LIMIT 10000
        FOR UPDATE SKIP LOCKED);
      GET DIAGNOSTICS n = ROW_COUNT;
      total := total + n;

      SELECT f.folded_until INTO frontier FROM opengeni_private.subscription_usage_fold f
        FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN RETURN total; END IF;
      until_hour := date_bin('1 hour', statement_timestamp(), timestamptz 'epoch') - interval '1 hour';
      -- No read reaches further back than the hour this starts at.
      frontier := greatest(frontier, until_hour + interval '1 hour' - interval '14 days');
      WHILE clock_timestamp() < started + interval '500 milliseconds' LOOP
        SELECT min(l.hour) INTO this_hour FROM opengeni_private.subscription_usage_late_hours l
          WHERE l.hour < frontier;
        -- The notes go in an earlier statement than the one that reads the raw
        -- rows, so every write whose note is removed here is in the stored hour.
        IF this_hour IS NOT NULL THEN
          WITH gone AS (
            DELETE FROM opengeni_private.subscription_usage_late_hours l
            WHERE l.hour = this_hour RETURNING l.connection_id
          ) SELECT array_agg(DISTINCT g.connection_id) INTO changed FROM gone g;
        ELSE
          EXIT WHEN frontier >= until_hour;
          this_hour := frontier;
          changed := NULL;
          DELETE FROM opengeni_private.subscription_usage_late_hours l WHERE l.hour = this_hour;
          frontier := frontier + interval '1 hour';
          UPDATE opengeni_private.subscription_usage_fold SET folded_until = frontier;
          DELETE FROM opengeni_private.subscription_usage_hours h
            WHERE h.hour < frontier - interval '15 days';
        END IF;
        DELETE FROM opengeni_private.subscription_usage_hours h
          WHERE h.hour = this_hour AND (changed IS NULL OR h.connection_id = ANY(changed));
        INSERT INTO opengeni_private.subscription_usage_hours
          (account_id, connection_id, hour, reading_at, readings, call_at, calls)
        WITH ordered AS (
          SELECT r.account_id, r.connection_id, r.window_id, r.observed_at, r.used_percent, r.resets_at,
            lag(r.observed_at) OVER w AS previous_at,
            lag(r.used_percent) OVER w AS previous_used,
            lag(r.resets_at) OVER w AS previous_resets
          FROM opengeni_private.subscription_usage_readings r
          WHERE r.observed_at >= this_hour AND r.observed_at < this_hour + interval '1 hour'
            AND (changed IS NULL OR r.connection_id = ANY(changed))
          WINDOW w AS (PARTITION BY r.account_id, r.connection_id, r.window_id ORDER BY r.observed_at)
        ), readings AS (
          SELECT o.* FROM ordered o
          WHERE o.previous_at IS NULL
            OR (o.used_percent, o.resets_at) IS DISTINCT FROM (o.previous_used, o.previous_resets)
            OR date_bin('5 minutes', o.observed_at, timestamptz 'epoch')
              <> date_bin('5 minutes', o.previous_at, timestamptz 'epoch')
        ), stream AS (
          -- A call at a reading's own time belongs to the stretch that reading ends.
          SELECT s.account_id, s.connection_id, s.at, s.units, s.reading,
            count(*) FILTER (WHERE s.reading) OVER (PARTITION BY s.account_id, s.connection_id
              ORDER BY s.at, s.reading ROWS UNBOUNDED PRECEDING) AS stretch
          FROM (
            SELECT r.account_id, r.connection_id, r.observed_at AS at, NULL::bigint AS units, true AS reading
            FROM readings r
            UNION ALL
            SELECT c.account_id, c.connection_id, c.occurred_at, c.units, false
            FROM opengeni_private.subscription_usage_calls c
            WHERE c.occurred_at >= this_hour AND c.occurred_at < this_hour + interval '1 hour'
              AND (changed IS NULL OR c.connection_id = ANY(changed))
          ) s
        ), call_totals AS (
          SELECT s.account_id, s.connection_id, max(s.at) AS at, sum(s.units) AS units, count(*) AS count
          FROM stream s
          WHERE NOT s.reading
          GROUP BY s.account_id, s.connection_id, s.stretch
        ), hour_readings AS (
          SELECT r.account_id, r.connection_id, array_agg(r.observed_at) AS at,
            array_agg(jsonb_build_object(
              'connectionId', r.connection_id, 'window', r.window_id,
              'usedPercent', r.used_percent, 'resetsAt', extract(epoch FROM r.resets_at) * 1000,
              'observedAt', extract(epoch FROM r.observed_at) * 1000)) AS items
          FROM readings r GROUP BY r.account_id, r.connection_id
        ), hour_calls AS (
          SELECT t.account_id, t.connection_id, array_agg(t.at) AS at,
            array_agg(jsonb_build_object(
              'connectionId', t.connection_id, 'at', extract(epoch FROM t.at) * 1000,
              'units', t.units, 'count', t.count)) AS items
          FROM call_totals t GROUP BY t.account_id, t.connection_id
        )
        SELECT account_id, connection_id, this_hour, coalesce(r.at, '{}'), coalesce(r.items, '{}'),
          coalesce(c.at, '{}'), coalesce(c.items, '{}')
        FROM hour_readings r FULL JOIN hour_calls c USING (account_id, connection_id);
      END LOOP;
      RETURN total;
    END
    $body$;
  $create$, data_schema);

  EXECUTE format($create$
    CREATE OR REPLACE FUNCTION opengeni_private.read_subscription_usage_history(
      p_account uuid, p_workspace uuid, p_subject text, p_provider text, p_connections uuid[])
    RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO pg_catalog, %1$I, opengeni_private, pg_temp
    SET random_page_cost TO 0
    SET seq_page_cost TO 0
    SET jit TO off
    AS $body$
    -- Page costs of zero make the planner count rows alone. The raw tables are in
    -- time order on disk, so it would otherwise take the index on time and read
    -- every connection's rows of a span instead of one connection's.
    DECLARE
      visible uuid[];
      since timestamptz := statement_timestamp() - interval '14 days';
      -- Stored hours are used from the first whole hour up to this one.
      first_hour timestamptz := date_bin('1 hour', since - interval '1 microsecond', timestamptz 'epoch')
        + interval '1 hour';
      stored_until timestamptz;
      result jsonb;
    BEGIN
      IF p_account IS DISTINCT FROM nullif(current_setting('opengeni.account_id', true), '')::uuid
        OR p_workspace IS DISTINCT FROM nullif(current_setting('opengeni.workspace_id', true), '')::uuid
        OR p_subject IS DISTINCT FROM nullif(current_setting('opengeni.subject_id', true), '')
        OR cardinality(p_connections) > 1000 THEN
        RAISE EXCEPTION 'Subscription history scope mismatch' USING ERRCODE = '42501';
      END IF;
      -- RLS on the canonical account row is still the authority. The owner-only
      -- reader is the same seam the personal Models listing uses.
      SELECT array_agg(id) INTO visible FROM (
        SELECT c.id FROM %1$I.subscription_connections c
          WHERE c.account_id = p_account AND c.provider = p_provider
            AND c.id = ANY(p_connections) AND c.disconnected_at IS NULL
            AND c.ownership = 'shared'
        UNION
        SELECT c.id FROM opengeni_private.subscription_core_personal_connections(
          p_provider, p_account, p_workspace, p_subject) c
          WHERE p_workspace IS NOT NULL AND c.id = ANY(p_connections)
      ) allowed;
      SELECT greatest(first_hour, max(f.folded_until)) INTO stored_until
        FROM opengeni_private.subscription_usage_fold f;
      WITH RECURSIVE window_ids AS (
        -- Each connection's windows, one index lookup per window.
        SELECT v.id AS connection_id, (SELECT min(r.window_id)
          FROM opengeni_private.subscription_usage_readings r WHERE r.connection_id = v.id) AS window_id
        FROM unnest(visible) v(id)
        UNION ALL
        SELECT w.connection_id, (SELECT min(r.window_id)
          FROM opengeni_private.subscription_usage_readings r
          WHERE r.connection_id = w.connection_id AND r.window_id > w.window_id)
        FROM window_ids w WHERE w.window_id IS NOT NULL
      ), windows AS MATERIALIZED (
        SELECT w.connection_id, w.window_id, newest.at AS newest_at
        FROM window_ids w CROSS JOIN LATERAL (
          SELECT r.observed_at AS at FROM opengeni_private.subscription_usage_readings r
          WHERE r.connection_id = w.connection_id AND r.window_id = w.window_id
            AND r.account_id = p_account AND r.observed_at >= since
          ORDER BY r.observed_at DESC LIMIT 1
        ) newest
      ), raw_hours AS MATERIALIZED (
        SELECT w.connection_id, date_bin('1 hour', w.newest_at, timestamptz 'epoch') AS hour
        FROM windows w WHERE w.newest_at >= first_hour AND w.newest_at < stored_until
        UNION
        SELECT l.connection_id, l.hour FROM opengeni_private.subscription_usage_late_hours l
        WHERE l.connection_id = ANY(visible) AND l.hour >= first_hour AND l.hour < stored_until
      ), raw_spans AS MATERIALIZED (
        SELECT v.id AS connection_id, since AS span_from, first_hour AS span_to FROM unnest(visible) v(id)
        UNION ALL
        SELECT v.id, stored_until, 'infinity' FROM unnest(visible) v(id)
        UNION ALL
        SELECT h.connection_id, h.hour, h.hour + interval '1 hour' FROM raw_hours h
      ), ordered AS (
        -- OFFSET 0 keeps this one index range per window and span.
        SELECT w.connection_id, w.window_id, w.newest_at, r.observed_at, r.used_percent, r.resets_at,
          lag(r.observed_at) OVER o AS previous_at,
          lag(r.used_percent) OVER o AS previous_used,
          lag(r.resets_at) OVER o AS previous_resets
        FROM windows w JOIN raw_spans s ON s.connection_id = w.connection_id
        CROSS JOIN LATERAL (
          SELECT d.observed_at, d.used_percent, d.resets_at
          FROM opengeni_private.subscription_usage_readings d
          WHERE d.connection_id = w.connection_id AND d.window_id = w.window_id
            AND d.account_id = p_account
            AND d.observed_at >= s.span_from AND d.observed_at < s.span_to
          OFFSET 0
        ) r
        WINDOW o AS (PARTITION BY w.connection_id, w.window_id ORDER BY r.observed_at)
      ), raw_readings AS (
        SELECT o.connection_id, o.window_id, o.observed_at, o.used_percent, o.resets_at
        FROM ordered o
        WHERE o.previous_at IS NULL OR o.observed_at = o.newest_at
          OR (o.used_percent, o.resets_at) IS DISTINCT FROM (o.previous_used, o.previous_resets)
          OR date_bin('5 minutes', o.observed_at, timestamptz 'epoch')
            <> date_bin('5 minutes', o.previous_at, timestamptz 'epoch')
      ), stream AS (
        -- A call at a reading's own time belongs to the stretch that reading ends.
        SELECT s.connection_id, s.at, s.units, s.reading,
          count(*) FILTER (WHERE s.reading) OVER (PARTITION BY s.connection_id
            ORDER BY s.at, s.reading ROWS UNBOUNDED PRECEDING) AS stretch
        FROM (
          SELECT r.connection_id, r.observed_at AS at, NULL::bigint AS units, true AS reading
          FROM raw_readings r
          UNION ALL
          SELECT s.connection_id, c.occurred_at, c.units, false
          FROM raw_spans s CROSS JOIN LATERAL (
            SELECT d.occurred_at, d.units FROM opengeni_private.subscription_usage_calls d
            WHERE d.connection_id = s.connection_id AND d.account_id = p_account
              AND d.occurred_at >= s.span_from AND d.occurred_at < s.span_to
            OFFSET 0
          ) c
        ) s
      ), stored AS MATERIALIZED (
        SELECT h.* FROM unnest(visible) v(id) CROSS JOIN LATERAL (
          SELECT u.* FROM opengeni_private.subscription_usage_hours u
          WHERE u.connection_id = v.id AND u.account_id = p_account
            AND u.hour >= first_hour AND u.hour < stored_until
          OFFSET 0
        ) h
        WHERE NOT EXISTS (SELECT 1 FROM raw_hours r
          WHERE r.connection_id = h.connection_id AND r.hour = h.hour)
      ), readings AS (
        SELECT r.observed_at AS at, jsonb_build_object(
          'connectionId', r.connection_id, 'window', r.window_id,
          'usedPercent', r.used_percent, 'resetsAt', extract(epoch FROM r.resets_at) * 1000,
          'observedAt', extract(epoch FROM r.observed_at) * 1000) AS item
        FROM raw_readings r
        UNION ALL
        SELECT r.at, r.item FROM stored h CROSS JOIN LATERAL unnest(h.reading_at, h.readings) r(at, item)
      ), call_totals AS (
        SELECT t.at, jsonb_build_object(
          'connectionId', t.connection_id, 'at', extract(epoch FROM t.at) * 1000,
          'units', t.units, 'count', t.count) AS item
        FROM (
          SELECT s.connection_id, max(s.at) AS at, sum(s.units) AS units, count(*) AS count
          FROM stream s
          WHERE NOT s.reading
          GROUP BY s.connection_id, s.stretch, date_bin('1 hour', s.at, timestamptz 'epoch')
        ) t
        UNION ALL
        SELECT t.at, t.item FROM stored h CROSS JOIN LATERAL unnest(h.call_at, h.calls) t(at, item)
      )
      SELECT jsonb_build_object(
        'readings', coalesce((SELECT jsonb_agg(r.item ORDER BY r.at) FROM readings r), '[]'::jsonb),
        'calls', coalesce((SELECT jsonb_agg(t.item ORDER BY t.at) FROM call_totals t), '[]'::jsonb),
        'start', extract(epoch FROM least(
          (SELECT min(r.at) FROM readings r),
          (SELECT min(first_call.at) FROM unnest(visible) v(id) CROSS JOIN LATERAL (
            SELECT c.occurred_at AS at FROM opengeni_private.subscription_usage_calls c
            WHERE c.connection_id = v.id AND c.account_id = p_account AND c.occurred_at >= since
            ORDER BY c.occurred_at LIMIT 1) first_call))) * 1000
      ) INTO result;
      RETURN result;
    END
    $body$;
  $create$, data_schema);
END $routines$;
