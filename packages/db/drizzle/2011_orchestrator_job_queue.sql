-- deployment-mode: rolling
-- The Postgres orchestrator's job queue (docs/postgres-orchestrator.md §2.3).
--
-- With OPENGENI_ORCHESTRATOR=postgres, background work that ran as Temporal
-- workflows (indexing, reapers, recordings, titles, scheduled-task fires and
-- the rest) runs as jobs of pg-boss 12.41.0, an in-process MIT-licensed queue.
-- This creates pg-boss's schema exactly as its own construction plan for
-- schema version 48 builds it (getConstructionPlans, pinned to that release;
-- only the plan's BEGIN/COMMIT, lock timeout and advisory lock lines are left
-- out, since the migration runner owns the transaction). The runtime starts
-- pg-boss with migrate: false, so no binary ever changes this schema; a later
-- pg-boss upgrade ships its migration plan as a new file here.
--
-- The schema is named after the data schema: opengeni_jobs for public, and
-- <data schema>_jobs for an install in another schema, so installs sharing a
-- database never run each other's jobs (orchestratorJobsSchema in
-- packages/db/src/orchestrator-jobs.ts computes the same name).
-- An install in schema opengeni maps to opengeni_jobs too: next to a public
-- install (or with a name past Postgres's 63-byte limit) this refuses with a
-- clear error instead of sharing or truncating the schema.
--
-- Jobs carry workflow inputs (ids, operation ids), never conversation
-- content. The tables are not tenant-scoped, so they have no row security:
-- only the runtime roles get USAGE on the schema and DML on its tables, and
-- PUBLIC gets nothing. The runtime role owns nothing here and cannot create
-- objects in the schema.
--
-- Four queues use the exclusive policy (at most one waiting or running job
-- per singleton key, which the orchestrator sets to the workflow id): control
-- and lifecycle and browser work run on control workers, turn work on turn
-- workers, as their Temporal task queues did. One extra index answers "the
-- latest run of this workflow id" for the failed-only id reuse policy.
--
-- Rolling: nothing in the previous release reads or writes this schema, and
-- with the default OPENGENI_ORCHESTRATOR=temporal no binary does. Every
-- object is new, so no existing table is locked.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

DO $migration$
DECLARE
  jobs_schema_name constant text :=
    CASE WHEN current_schema() = 'public' THEN 'opengeni_jobs' ELSE current_schema() || '_jobs' END;
  jobs_schema constant text := pg_catalog.quote_ident(jobs_schema_name);
  application_role text;
  jobs_routine regprocedure;
BEGIN
  IF pg_catalog.octet_length(jobs_schema_name) > 63 THEN
    RAISE EXCEPTION 'Opengeni job queue schema name % is longer than 63 bytes', jobs_schema_name
      USING HINT = 'Install Opengeni in a data schema of at most 58 bytes.';
  END IF;
  IF pg_catalog.to_regclass(jobs_schema || '.version') IS NOT NULL THEN
    RAISE EXCEPTION 'Opengeni job queue schema % already belongs to another install in this database', jobs_schema_name
      USING HINT = 'Data schemas public and opengeni both use opengeni_jobs; install this one in another data schema.';
  END IF;
  -- pg-boss 12.41.0 getConstructionPlans('opengeni_jobs', { createSchema: true }), schema version 48.
  EXECUTE pg_catalog.replace($plan$
CREATE SCHEMA IF NOT EXISTS opengeni_jobs;

    CREATE TYPE opengeni_jobs.job_state AS ENUM (
      'created',
      'retry',
      'active',
      'completed',
      'cancelled',
      'failed'
    )
  ;

    CREATE FUNCTION opengeni_jobs.job_now()
    RETURNS timestamp with time zone AS
    $$
      SELECT pg_catalog.now();
    $$
    LANGUAGE sql STABLE;
  ;

    CREATE TABLE opengeni_jobs.version (
      version int primary key,
      cron_on timestamp with time zone,
      bam_on timestamp with time zone,
      flow_on timestamp with time zone,
      reindex_on timestamp with time zone,
      monitor_backoff_on timestamp with time zone
    )
  ;

    CREATE TABLE opengeni_jobs.queue (
      name text NOT NULL,
      policy text NOT NULL,
      retry_limit int NOT NULL,
      retry_delay int NOT NULL,
      retry_backoff bool NOT NULL,
      retry_delay_max int,
      expire_seconds int NOT NULL,
      retention_seconds int NOT NULL,
      deletion_seconds int NOT NULL,
      dead_letter text REFERENCES opengeni_jobs.queue (name) CHECK (dead_letter IS DISTINCT FROM name),
      partition bool NOT NULL,
      table_name text NOT NULL,
      deferred_count int NOT NULL default 0,
      blocked_count int NOT NULL default 0,
      queued_count int NOT NULL default 0,
      ready_count int NOT NULL default 0,
      warning_queued int NOT NULL default 0,
      active_count int NOT NULL default 0,
      failed_count int NOT NULL default 0,
      total_count int NOT NULL default 0,
      retained_count int,
      retained_on timestamp with time zone,
      created_delta int NOT NULL default 0,
      completed_delta int NOT NULL default 0,
      failed_delta int NOT NULL default 0,
      delta_on timestamp with time zone,
      delta_seconds int,
      wait_bins int[],
      run_bins int[],
      ready_oldest_seconds int,
      ready_history int[] NOT NULL default '{}',
      heartbeat_seconds int,
      notify bool NOT NULL DEFAULT false,
      paused_on timestamp with time zone,
      singletons_active text[],
      monitor_claim_on timestamp with time zone,
      monitor_on timestamp with time zone,
      maintain_on timestamp with time zone,
      created_on timestamp with time zone not null default now(),
      updated_on timestamp with time zone not null default now(),
      PRIMARY KEY (name)
    )
  ;

    CREATE TABLE opengeni_jobs.schedule (
      name text REFERENCES opengeni_jobs.queue ON DELETE CASCADE,
      key text not null DEFAULT '',
      kind text not null DEFAULT 'cron' CHECK (kind IN ('cron', 'rrule')),
      cron text not null,
      timezone text DEFAULT 'UTC',
      data jsonb,
      options jsonb,
      created_on timestamp with time zone not null default now(),
      updated_on timestamp with time zone not null default now(),
      last_job_id uuid,
      sent_on timestamp with time zone,
      PRIMARY KEY (name, key)
    )
  ;

    CREATE TABLE opengeni_jobs.subscription (
      event text not null,
      name text not null REFERENCES opengeni_jobs.queue ON DELETE CASCADE,
      created_on timestamp with time zone not null default now(),
      updated_on timestamp with time zone not null default now(),
      PRIMARY KEY(event, name)
    )
  ;

    CREATE TABLE opengeni_jobs.bam (
      id uuid PRIMARY KEY default gen_random_uuid(),
      name text NOT NULL,
      version int NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      queue text,
      table_name text NOT NULL,
      command text NOT NULL,
      error text,
      created_on timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
      started_on timestamp with time zone,
      completed_on timestamp with time zone
    )
  ;

    CREATE FUNCTION opengeni_jobs.job_table_format(command text, table_name text)
    RETURNS text AS
    $$
      SELECT format(
        regexp_replace(
          regexp_replace(command, '\.job\y', '.%1$I', 'g'),
          '\yjob_i(\d+)', '%1$s_i\1', 'g'
        ),
        table_name
      );
    $$
    LANGUAGE sql IMMUTABLE;
  ;

    CREATE FUNCTION opengeni_jobs.job_table_run(command text, tbl_name text DEFAULT NULL, queue_name text DEFAULT NULL)
    RETURNS VOID AS
    $$
    DECLARE
      tbl RECORD;
    BEGIN
      IF queue_name IS NOT NULL THEN
        SELECT table_name INTO tbl_name FROM opengeni_jobs.queue WHERE name = queue_name;
      END IF;

      IF tbl_name IS NOT NULL THEN
        EXECUTE opengeni_jobs.job_table_format(command, tbl_name);
        RETURN;
      END IF;

      EXECUTE opengeni_jobs.job_table_format(command, 'job_common');

      FOR tbl IN SELECT table_name FROM opengeni_jobs.queue WHERE partition = true
      LOOP
        EXECUTE opengeni_jobs.job_table_format(command, tbl.table_name);
      END LOOP;
    END;
    $$
    LANGUAGE plpgsql;
  ;

    CREATE FUNCTION opengeni_jobs.job_table_run_async(command_name text, version int, command text, tbl_name text DEFAULT NULL, queue_name text DEFAULT NULL)
    RETURNS VOID AS
    $$
    BEGIN
      IF queue_name IS NOT NULL THEN
        SELECT table_name INTO tbl_name FROM opengeni_jobs.queue WHERE name = queue_name;
      END IF;

      IF tbl_name IS NOT NULL THEN
        INSERT INTO opengeni_jobs.bam (name, version, status, queue, table_name, command)
        VALUES (
          command_name,
          version,
          'pending',
          queue_name,
          tbl_name,
          opengeni_jobs.job_table_format(command, tbl_name)
        );
        RETURN;
      END IF;

      INSERT INTO opengeni_jobs.bam (name, version, status, queue, table_name, command)
      SELECT
        command_name,
        version,
        'pending',
        NULL,
        'job_common',
        opengeni_jobs.job_table_format(command, 'job_common')
      UNION ALL
      SELECT
        command_name,
        version,
        'pending',
        queue.name,
        queue.table_name,
        opengeni_jobs.job_table_format(command, queue.table_name)
      FROM opengeni_jobs.queue
      WHERE partition = true;
    END;
    $$
    LANGUAGE plpgsql;
  ;

    CREATE TABLE opengeni_jobs.job (
      id uuid not null default gen_random_uuid(),
      name text not null,
      priority integer not null default(0),
      data jsonb,
      state opengeni_jobs.job_state not null default 'created',
      retry_limit integer not null default 2,
      retry_count integer not null default 0,
      retry_delay integer not null default 0,
      retry_backoff boolean not null default false,
      retry_delay_max integer,
      expire_seconds int not null default 900,
      deletion_seconds int not null default 604800,
      singleton_key text,
      singleton_on timestamp without time zone,
      group_id text,
      group_tier text,
      start_after timestamp with time zone not null default now(),
      created_on timestamp with time zone not null default now(),
      started_on timestamp with time zone,
      completed_on timestamp with time zone,
      keep_until timestamp with time zone NOT NULL default now() + interval '1209600',
      output jsonb,
      dead_letter text,
      policy text,
      heartbeat_on timestamp with time zone,
      heartbeat_seconds int,
      blocked boolean not null default false,
      blocking boolean not null default false,
      pending_dependencies int not null default 0,
      source_name text,
      source_id uuid,
      source_created_on timestamp with time zone,
      source_retry_count int,
      source_output jsonb,
      source_root_id uuid,
      trace_context jsonb,
      upsert_by_key bool
    ) PARTITION BY LIST (name)
  ;
ALTER TABLE opengeni_jobs.job ADD PRIMARY KEY (name, id);

    CREATE TABLE opengeni_jobs.job_common (LIKE opengeni_jobs.job INCLUDING GENERATED INCLUDING DEFAULTS);

    SELECT opengeni_jobs.job_table_run($cmd$ALTER TABLE opengeni_jobs.job ADD PRIMARY KEY (name, id)$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$ALTER TABLE opengeni_jobs.job ADD CONSTRAINT q_fkey FOREIGN KEY (name) REFERENCES opengeni_jobs.queue (name) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$ALTER TABLE opengeni_jobs.job ADD CONSTRAINT dlq_fkey FOREIGN KEY (dead_letter) REFERENCES opengeni_jobs.queue (name) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE UNIQUE INDEX job_i1 ON opengeni_jobs.job (name, COALESCE(singleton_key, '')) WHERE state = 'created' AND policy = 'short'$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE UNIQUE INDEX job_i2 ON opengeni_jobs.job (name, COALESCE(singleton_key, '')) WHERE state = 'active' AND policy = 'singleton'$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE UNIQUE INDEX job_i3 ON opengeni_jobs.job (name, state, COALESCE(singleton_key, '')) WHERE state <= 'active' AND policy = 'stately'$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE UNIQUE INDEX job_i6 ON opengeni_jobs.job (name, COALESCE(singleton_key, '')) WHERE state <= 'active' AND policy = 'exclusive'$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE UNIQUE INDEX job_i8 ON opengeni_jobs.job (name, singleton_key) WHERE state IN ('active', 'retry', 'failed') AND policy = 'key_strict_fifo'$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE INDEX job_i10 ON opengeni_jobs.job (name, singleton_key, state DESC, created_on, id) INCLUDE (start_after) WHERE state < 'active' AND NOT blocked AND policy = 'key_strict_fifo'$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$ALTER TABLE opengeni_jobs.job ADD CONSTRAINT job_key_strict_fifo_singleton_key_check CHECK (NOT (policy = 'key_strict_fifo' AND singleton_key IS NULL))$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE UNIQUE INDEX job_i4 ON opengeni_jobs.job (name, singleton_on, COALESCE(singleton_key, '')) WHERE state <> 'cancelled' AND singleton_on IS NOT NULL$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE INDEX job_i11 ON opengeni_jobs.job (name, priority DESC, created_on, start_after) WHERE state < 'active' AND NOT blocked$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE INDEX job_i7 ON opengeni_jobs.job (name, group_id) WHERE state = 'active' AND group_id IS NOT NULL$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE INDEX job_i9 ON opengeni_jobs.job (name, id) WHERE blocking AND state = 'completed'$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE INDEX job_i12 ON opengeni_jobs.job (source_root_id) WHERE source_root_id IS NOT NULL$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE UNIQUE INDEX job_i13 ON opengeni_jobs.job (name, singleton_key) WHERE state = 'created' AND upsert_by_key$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE INDEX job_i14 ON opengeni_jobs.job (name, state, blocked, start_after) WHERE state IN ('created', 'retry', 'active', 'failed')$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE INDEX job_i15 ON opengeni_jobs.job (name, created_on)$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE INDEX job_i16 ON opengeni_jobs.job (name, completed_on) WHERE completed_on IS NOT NULL$cmd$, 'job_common');
    SELECT opengeni_jobs.job_table_run($cmd$CREATE INDEX job_i17 ON opengeni_jobs.job (name, singleton_key, created_on) WHERE state < 'active' AND singleton_key IS NOT NULL$cmd$, 'job_common');

    ALTER TABLE opengeni_jobs.job ATTACH PARTITION opengeni_jobs.job_common DEFAULT;
  ;

    CREATE TABLE opengeni_jobs.warning (
      id uuid PRIMARY KEY default gen_random_uuid(),
      type text NOT NULL,
      message text NOT NULL,
      data jsonb,
      created_on timestamp with time zone NOT NULL DEFAULT now()
    )
  ;
CREATE INDEX warning_i1 ON opengeni_jobs.warning (created_on DESC);

    CREATE TABLE opengeni_jobs.queue_stats (
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      name text NOT NULL,
      deferred_count int NOT NULL DEFAULT 0,
      queued_count   int NOT NULL DEFAULT 0,
      ready_count    int NOT NULL DEFAULT 0,
      active_count   int NOT NULL DEFAULT 0,
      failed_count   int NOT NULL DEFAULT 0,
      total_count    int NOT NULL DEFAULT 0,
      created_delta   int,
      completed_delta int,
      failed_delta    int,
      delta_seconds   int,
      delta_on        timestamptz,
      wait_bins       int[],
      run_bins        int[],
      ready_oldest_seconds int,
      captured_on timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (id, captured_on)
    ) PARTITION BY RANGE (captured_on)
  ;
CREATE INDEX queue_stats_i1 ON opengeni_jobs.queue_stats (name, captured_on DESC) INCLUDE (deferred_count, queued_count, ready_count, active_count, failed_count, total_count);
;

    DO $$
    DECLARE
      d date;
      i int;
      part_name text;
    BEGIN
      FOR i IN 0..1 LOOP
        d := (opengeni_jobs.job_now() AT TIME ZONE 'UTC')::date + i;
        part_name := 'queue_stats_' || to_char(d, 'YYYYMMDD');
        IF NOT EXISTS (
          SELECT 1 FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = E'opengeni_jobs' AND c.relname = part_name
        ) THEN
          LOCK TABLE ONLY opengeni_jobs.queue_stats IN ACCESS EXCLUSIVE MODE;
          EXECUTE format(
            'CREATE TABLE IF NOT EXISTS opengeni_jobs.%I PARTITION OF opengeni_jobs.queue_stats FOR VALUES FROM (%L) TO (%L)',
            part_name,
            to_char(d, 'YYYY-MM-DD') || ' 00:00:00+00',
            to_char(d + 1, 'YYYY-MM-DD') || ' 00:00:00+00'
          );
        END IF;
      END LOOP;
    END;
    $$
  ;

    CREATE TABLE opengeni_jobs.job_dependency (
      child_name text NOT NULL,
      child_id uuid NOT NULL,
      parent_name text NOT NULL,
      parent_id uuid NOT NULL,
      PRIMARY KEY (child_name, child_id, parent_name, parent_id)
    )
  ;
CREATE INDEX IF NOT EXISTS job_dep_parent_idx ON opengeni_jobs.job_dependency (parent_name, parent_id);

    CREATE TABLE opengeni_jobs.instance (
      id uuid PRIMARY KEY,
      name text,
      host text NOT NULL,
      pid int NOT NULL,
      version text NOT NULL,
      node_version text NOT NULL,
      application_name text,
      heartbeat_seconds int NOT NULL,
      supervise bool NOT NULL,
      schedule bool NOT NULL,
      migrate bool NOT NULL,
      persist_queue_stats bool NOT NULL,
      persist_warnings bool NOT NULL,
      pool_max int,
      pool_total int,
      pool_idle int,
      pool_waiting int,
      workers jsonb NOT NULL DEFAULT '[]'::jsonb,
      metrics jsonb,
      config jsonb NOT NULL DEFAULT '{}'::jsonb,
      crash_restarts int NOT NULL DEFAULT 0,
      crash_restarts_since timestamptz,
      started_on timestamptz NOT NULL DEFAULT now(),
      heartbeat_on timestamptz NOT NULL DEFAULT now(),
      stopped_on timestamptz
    )
  ;

    CREATE FUNCTION opengeni_jobs.create_queue(queue_name text, options jsonb)
    RETURNS VOID AS
    $$
    DECLARE
      tablename varchar := CASE WHEN options->>'partition' = 'true'
                            THEN 'j' || encode(sha224(queue_name::bytea), 'hex')
                            ELSE 'job_common'
                            END;
      queue_created_on timestamptz;
    BEGIN

      WITH q as (
        INSERT INTO opengeni_jobs.queue (
          name,
          policy,
          retry_limit,
          retry_delay,
          retry_backoff,
          retry_delay_max,
          expire_seconds,
          retention_seconds,
          deletion_seconds,
          warning_queued,
          dead_letter,
          partition,
          table_name,
          heartbeat_seconds,
          notify,
          created_on,
          updated_on
        )
        VALUES (
          queue_name,
          options->>'policy',
          COALESCE((options->>'retryLimit')::int, 2),
          COALESCE((options->>'retryDelay')::int, 0),
          COALESCE((options->>'retryBackoff')::bool, false),
          (options->>'retryDelayMax')::int,
          COALESCE((options->>'expireInSeconds')::int, 900),
          COALESCE((options->>'retentionSeconds')::int, 1209600),
          COALESCE((options->>'deleteAfterSeconds')::int, 604800),
          COALESCE((options->>'warningQueueSize')::int, 0),
          options->>'deadLetter',
          COALESCE((options->>'partition')::bool, false),
          tablename,
          (options->>'heartbeatSeconds')::int,
          COALESCE((options->>'notify')::bool, false),
          opengeni_jobs.job_now(),
          opengeni_jobs.job_now()
        )
        ON CONFLICT DO NOTHING
        RETURNING created_on
      )
      SELECT created_on into queue_created_on from q;

      IF queue_created_on IS NULL OR options->>'partition' IS DISTINCT FROM 'true' THEN
        RETURN;
      END IF;

      EXECUTE format('CREATE TABLE opengeni_jobs.%I (LIKE opengeni_jobs.job INCLUDING DEFAULTS)', tablename);

      EXECUTE opengeni_jobs.job_table_format($cmd$ALTER TABLE opengeni_jobs.job ADD PRIMARY KEY (name, id)$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$ALTER TABLE opengeni_jobs.job ADD CONSTRAINT q_fkey FOREIGN KEY (name) REFERENCES opengeni_jobs.queue (name) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$ALTER TABLE opengeni_jobs.job ADD CONSTRAINT dlq_fkey FOREIGN KEY (dead_letter) REFERENCES opengeni_jobs.queue (name) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED$cmd$, tablename);

      EXECUTE opengeni_jobs.job_table_format($cmd$CREATE INDEX job_i11 ON opengeni_jobs.job (name, priority DESC, created_on, start_after) WHERE state < 'active' AND NOT blocked$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$CREATE UNIQUE INDEX job_i4 ON opengeni_jobs.job (name, singleton_on, COALESCE(singleton_key, '')) WHERE state <> 'cancelled' AND singleton_on IS NOT NULL$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$CREATE INDEX job_i7 ON opengeni_jobs.job (name, group_id) WHERE state = 'active' AND group_id IS NOT NULL$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$CREATE INDEX job_i9 ON opengeni_jobs.job (name, id) WHERE blocking AND state = 'completed'$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$CREATE INDEX job_i12 ON opengeni_jobs.job (source_root_id) WHERE source_root_id IS NOT NULL$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$CREATE UNIQUE INDEX job_i13 ON opengeni_jobs.job (name, singleton_key) WHERE state = 'created' AND upsert_by_key$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$CREATE INDEX job_i14 ON opengeni_jobs.job (name, state, blocked, start_after) WHERE state IN ('created', 'retry', 'active', 'failed')$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$CREATE INDEX job_i15 ON opengeni_jobs.job (name, created_on)$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$CREATE INDEX job_i16 ON opengeni_jobs.job (name, completed_on) WHERE completed_on IS NOT NULL$cmd$, tablename);
      EXECUTE opengeni_jobs.job_table_format($cmd$CREATE INDEX job_i17 ON opengeni_jobs.job (name, singleton_key, created_on) WHERE state < 'active' AND singleton_key IS NOT NULL$cmd$, tablename);

      IF options->>'policy' = 'short' THEN
        EXECUTE opengeni_jobs.job_table_format($cmd$CREATE UNIQUE INDEX job_i1 ON opengeni_jobs.job (name, COALESCE(singleton_key, '')) WHERE state = 'created' AND policy = 'short'$cmd$, tablename);
      ELSIF options->>'policy' = 'singleton' THEN
        EXECUTE opengeni_jobs.job_table_format($cmd$CREATE UNIQUE INDEX job_i2 ON opengeni_jobs.job (name, COALESCE(singleton_key, '')) WHERE state = 'active' AND policy = 'singleton'$cmd$, tablename);
      ELSIF options->>'policy' = 'stately' THEN
        EXECUTE opengeni_jobs.job_table_format($cmd$CREATE UNIQUE INDEX job_i3 ON opengeni_jobs.job (name, state, COALESCE(singleton_key, '')) WHERE state <= 'active' AND policy = 'stately'$cmd$, tablename);
      ELSIF options->>'policy' = 'exclusive' THEN
        EXECUTE opengeni_jobs.job_table_format($cmd$CREATE UNIQUE INDEX job_i6 ON opengeni_jobs.job (name, COALESCE(singleton_key, '')) WHERE state <= 'active' AND policy = 'exclusive'$cmd$, tablename);
      ELSIF options->>'policy' = 'key_strict_fifo' THEN
        EXECUTE opengeni_jobs.job_table_format($cmd$CREATE UNIQUE INDEX job_i8 ON opengeni_jobs.job (name, singleton_key) WHERE state IN ('active', 'retry', 'failed') AND policy = 'key_strict_fifo'$cmd$, tablename);
        EXECUTE opengeni_jobs.job_table_format($cmd$CREATE INDEX job_i10 ON opengeni_jobs.job (name, singleton_key, state DESC, created_on, id) INCLUDE (start_after) WHERE state < 'active' AND NOT blocked AND policy = 'key_strict_fifo'$cmd$, tablename);
        EXECUTE opengeni_jobs.job_table_format($cmd$ALTER TABLE opengeni_jobs.job ADD CONSTRAINT job_key_strict_fifo_singleton_key_check CHECK (NOT (policy = 'key_strict_fifo' AND singleton_key IS NULL))$cmd$, tablename);
      END IF;

      EXECUTE format('ALTER TABLE opengeni_jobs.%I ADD CONSTRAINT cjc CHECK (name=%L)', tablename, queue_name);
      EXECUTE format('ALTER TABLE opengeni_jobs.job ATTACH PARTITION opengeni_jobs.%I FOR VALUES IN (%L)', tablename, queue_name);
    END;
    $$
    LANGUAGE plpgsql;
  ;

    CREATE FUNCTION opengeni_jobs.delete_queue(queue_name text)
    RETURNS VOID AS
    $$
    DECLARE
      v_table varchar;
      v_partition bool;
    BEGIN
      
      SELECT table_name, partition
      FROM opengeni_jobs.queue
      WHERE name = queue_name
      INTO v_table, v_partition;

      IF v_partition THEN
        EXECUTE format('DROP TABLE IF EXISTS opengeni_jobs.%I', v_table);
      ELSE
        EXECUTE format('DELETE FROM opengeni_jobs.%I WHERE name = %L', v_table, queue_name);
      END IF;
    
      DELETE FROM opengeni_jobs.queue WHERE name = queue_name;
    END;
    $$
    LANGUAGE plpgsql;
  ;
INSERT INTO opengeni_jobs.version(version) VALUES ('48');
$plan$, 'opengeni_jobs', jobs_schema);

  EXECUTE pg_catalog.format($sql$
    CREATE INDEX opengeni_job_singleton_latest ON %1$s.job_common (name, singleton_key, created_on DESC)
      WHERE singleton_key IS NOT NULL
  $sql$, jobs_schema);
  EXECUTE pg_catalog.format($sql$
    SELECT %1$s.create_queue(queue_name, pg_catalog.jsonb_build_object(
      'policy', 'exclusive', 'partition', false,
      'retryLimit', 0, 'expireInSeconds', 900,
      'retentionSeconds', 2592000, 'deleteAfterSeconds', 604800))
    FROM pg_catalog.unnest(ARRAY['opengeni-control', 'opengeni-lifecycle', 'opengeni-browser', 'opengeni-turn']) AS queue_name
  $sql$, jobs_schema);

  EXECUTE pg_catalog.format('REVOKE ALL ON SCHEMA %s FROM PUBLIC', jobs_schema);
  EXECUTE pg_catalog.format('REVOKE ALL ON ALL TABLES IN SCHEMA %s FROM PUBLIC', jobs_schema);
  -- One by one: these are only the routines this migration just created.
  FOR jobs_routine IN
    SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = pg_catalog.to_regnamespace(jobs_schema)
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', jobs_routine);
  END LOOP;
  -- pg-boss's PL/pgSQL routines name its tables by schema but leave
  -- functions and types to the caller's path: pin it, with pg_temp last, so
  -- no caller's temporary objects are resolved in their place. Its SQL
  -- routines keep no path so they can still be inlined.
  FOR jobs_routine IN
    SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = pg_catalog.to_regnamespace(jobs_schema)
      AND p.prolang = (SELECT l.oid FROM pg_catalog.pg_language l WHERE l.lanname = 'plpgsql')
  LOOP
    EXECUTE pg_catalog.format(
      'ALTER FUNCTION %s SET search_path TO pg_catalog, %s, pg_temp', jobs_routine, jobs_schema);
  END LOOP;
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE pg_catalog.format('GRANT USAGE ON SCHEMA %s TO %I', jobs_schema, application_role);
    EXECUTE pg_catalog.format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %s TO %I', jobs_schema, application_role);
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %s TO %I', jobs_schema, application_role);
    EXECUTE pg_catalog.format('GRANT USAGE ON TYPE %s.job_state TO %I', jobs_schema, application_role);
  END LOOP;
END
$migration$;
