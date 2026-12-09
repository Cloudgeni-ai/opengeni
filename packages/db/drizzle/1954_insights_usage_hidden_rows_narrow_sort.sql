-- deployment-mode: rolling
-- Spend usage over long windows no longer sorts each hidden row whole once
-- per measure.
--
-- insights_scoped_usage_rows sums the rows the caller may not see (private,
-- personal, restricted, deleted, service) per kind, person, payer, workspace
-- and bucket, one sum per measure. Its grouping read the workspace name,
-- person name and "you" flag from the projected row inside the aggregates,
-- so the sort under it carried the whole row (about 1 kB) for each of the
-- row's measures: 90 days of a busy workspace sorted about 28k such tuples
-- and spilled about 29 MB to disk. The fields are now read once per hidden
-- row before the measures are expanded, so the sort carries only those
-- narrow values. The groups, their sums, names and flags are unchanged.
--
-- Patched in place at an exact anchor (as 1906 and 1953 do), so the
-- signature, owner, grants, SECURITY DEFINER and SET options are unchanged;
-- a definition that no longer matches fails the migration. Rolling: one
-- routine body, same results, no table lock.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $hidden_rows$
DECLARE
  usage_rows regprocedure := 'opengeni_private.insights_scoped_usage_rows(uuid,uuid,timestamptz,timestamptz,text,uuid[],boolean)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(usage_rows);
  anchor constant text := $old$              SELECT p->>'kind' AS kind,p->>'person' AS person,p->>'payer' AS payer,p->>'workspaceId' AS workspace,
                CASE WHEN p_granularity='five_minutes'
                  THEN date_bin('5 minutes'::interval,(p->>'occurredAt')::timestamptz,'2000-01-01 00:00:00+00'::timestamptz)
                  ELSE date_trunc(p_granularity,(p->>'occurredAt')::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' END AS bucket,
                max(p->>'workspaceName') AS workspace_name,max(p->>'personName') AS name,bool_or(coalesce((p->>'you')::boolean,false)) AS you,
                field.key,sum(field.value::bigint)::bigint AS amount
              FROM projected CROSS JOIN LATERAL jsonb_each_text(p->'m') field WHERE p->>'kind'<>'item' GROUP BY 1,2,3,4,5,field.key
$old$;
  replacement constant text := $new$              SELECT h.kind,h.person,h.payer,h.workspace,h.bucket,
                max(h.workspace_name) AS workspace_name,max(h.name) AS name,bool_or(h.you) AS you,
                field.key,sum(field.value::bigint)::bigint AS amount
              -- Each hidden row's fields are read once (OFFSET 0 keeps them in
              -- this subquery), so the grouping sorts narrow values per measure.
              FROM(SELECT p->>'kind' AS kind,p->>'person' AS person,p->>'payer' AS payer,p->>'workspaceId' AS workspace,
                CASE WHEN p_granularity='five_minutes'
                  THEN date_bin('5 minutes'::interval,(p->>'occurredAt')::timestamptz,'2000-01-01 00:00:00+00'::timestamptz)
                  ELSE date_trunc(p_granularity,(p->>'occurredAt')::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' END AS bucket,
                p->>'workspaceName' AS workspace_name,p->>'personName' AS name,coalesce((p->>'you')::boolean,false) AS you,p->'m' AS m
                FROM projected WHERE p->>'kind'<>'item' OFFSET 0) h
              CROSS JOIN LATERAL jsonb_each_text(h.m) field GROUP BY 1,2,3,4,5,field.key
$new$;
BEGIN
  IF (pg_catalog.length(definition) - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
    <> pg_catalog.length(anchor) THEN
    RAISE EXCEPTION 'insights hidden rows sort: % changed near: %', usage_rows, anchor;
  END IF;
  EXECUTE pg_catalog.replace(definition, anchor, replacement);
END
$hidden_rows$;
