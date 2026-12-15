-- deployment-mode: rolling
-- Knowledge index claims take turns between organizations.
--
-- knowledge_index_claim handed out due jobs strictly oldest first
-- (next_attempt_at, revision_id) for every organization together. One large
-- import queues thousands of jobs with the same age, so every other
-- organization's new entry waited until each of those had its first batch.
--
-- The claim now fills its p_limit places in this order:
--
--   1. The oldest due job of all, exactly the job the old order claimed first.
--      Every due job becomes the oldest eventually (a job that is put back is
--      due no earlier than the moment it is put back), so this place alone
--      bounds every job's wait, including a ready job that waits for a rebuild
--      after the embedding model changed.
--   2. The oldest unfinished due job of each of up to p_limit organizations,
--      then each one's second oldest, and so on. The organizations are read in
--      id order from a random starting point that wraps around, so when more
--      organizations have due work than there are places, no organization is
--      first every time.
--   3. Any places left: the old order again.
--
-- With p_limit = 1 this is the old order. The released worker claims with
-- p_limit = 2 and gets the oldest job plus one organization's turn.
--
-- Bounded work: at most p_limit + 2 single-row index seeks to find the
-- organizations, p_limit bounded range reads for their jobs, and the old
-- oldest-first read. The seeks and range reads use
-- knowledge_index_jobs_account_due (2025); the claim is correct without that
-- index, only slower.
--
-- Unchanged: the argument checks, which jobs are due (not obsolete, due time
-- reached, no live lease, and unfinished or indexed with another model or
-- dimensions), FOR UPDATE SKIP LOCKED, the five-minute lease, the generation
-- and checkpoint reset on a model change, the attempt count, the
-- dispatcher capability and its restore on error, and every value of each
-- returned claim. The due predicate is checked again on the row that is
-- locked, so a job another claimer took in between is skipped as before.
--
-- Each claim of an unfinished job additionally carries "waitedMs", the time
-- the job had been due on the database clock, for the worker's content-free
-- backlog age metric. A job claimed for a rebuild carries none: its due time
-- is when it was last indexed, not when the model changed. Released workers
-- ignore the extra key.
--
-- CREATE OR REPLACE keeps the routine's OID, owner, grants and signature. Its
-- language, SECURITY DEFINER and search_path are restated exactly as the
-- baseline created them (`{{schema}}` stands for this install's data schema),
-- so runtime posture is unchanged. The migration takes no table lock and no
-- advisory lock. Statements already running keep their plan; later calls use
-- the new body.
SET LOCAL lock_timeout = '5s';

DO $knowledge_index_claim_fair_order$
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION knowledge_index_claim(p_model text, p_dimensions integer, p_limit integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', {{schema}}, 'pg_temp'
    AS $$
DECLARE previous text:=current_setting('opengeni.knowledge_index_dispatcher',true); result jsonb;
  -- Organization ids are random UUIDs, so a random UUID is a fair place to
  -- start reading them. The all-zero UUID is never an organization; a job
  -- under it would still be claimed through the oldest-first places.
  pivot uuid:=gen_random_uuid();
  after_organization uuid:=pivot;
  last_organization uuid:='ffffffff-ffff-ffff-ffff-ffffffffffff';
  wrapped boolean:=false; organization uuid; organizations uuid[]:='{}';
  -- One reading of the clock for the two lookups by organization, so their due
  -- time is an index range. The job that is locked is checked against the
  -- running clock, as before.
  as_of timestamptz:=clock_timestamp();
BEGIN
  IF p_model IS NULL OR p_dimensions IS NULL OR p_limit IS NULL OR length(p_model) NOT BETWEEN 1 AND 512 OR p_dimensions NOT BETWEEN 1 AND 4096 OR p_limit NOT BETWEEN 1 AND 20 THEN
    RAISE EXCEPTION 'Invalid Knowledge indexing claim' USING ERRCODE='22023'; END IF;
  PERFORM set_config('opengeni.knowledge_index_dispatcher','1',true);
  WHILE cardinality(organizations)<p_limit LOOP
    SELECT j.account_id INTO organization FROM knowledge_index_jobs j
      WHERE j.state IN ('pending','running') AND j.account_id>after_organization AND j.account_id<=last_organization
        AND j.next_attempt_at<=as_of AND (j.lease_until IS NULL OR j.lease_until<=as_of)
      ORDER BY j.account_id LIMIT 1;
    IF organization IS NOT NULL THEN
      organizations:=organizations||organization; after_organization:=organization;
    ELSIF wrapped THEN
      EXIT;
    ELSE
      wrapped:=true; after_organization:='00000000-0000-0000-0000-000000000000'; last_organization:=pivot;
    END IF;
  END LOOP;
  WITH oldest AS (
    SELECT o.revision_id,row_number() OVER (ORDER BY o.next_attempt_at,o.revision_id) AS place FROM (
      SELECT j.revision_id,j.next_attempt_at FROM knowledge_index_jobs j WHERE j.state<>'obsolete' AND j.next_attempt_at<=clock_timestamp()
        AND (j.lease_until IS NULL OR j.lease_until<=clock_timestamp())
        AND (j.state<>'ready' OR j.model IS DISTINCT FROM p_model OR j.dimensions IS DISTINCT FROM p_dimensions)
      ORDER BY j.next_attempt_at,j.revision_id LIMIT p_limit) o
  ), turns AS (
    SELECT t.revision_id,(t.depth-1)*p_limit+o.turn AS place
    FROM unnest(organizations) WITH ORDINALITY AS o(account_id,turn)
    CROSS JOIN LATERAL (
      SELECT d.revision_id,row_number() OVER (ORDER BY d.next_attempt_at,d.revision_id) AS depth FROM (
        SELECT j.revision_id,j.next_attempt_at FROM knowledge_index_jobs j
        WHERE j.account_id=o.account_id AND j.state IN ('pending','running') AND j.next_attempt_at<=as_of
          AND (j.lease_until IS NULL OR j.lease_until<=as_of)
        ORDER BY j.next_attempt_at,j.revision_id LIMIT p_limit) d
    ) t
  ), places AS (
    -- Place 0 is the oldest job of all; organization turns follow; the rest
    -- of the old order comes after every turn.
    SELECT p.revision_id,min(p.place) AS place FROM (
      SELECT revision_id,CASE WHEN place=1 THEN 0 ELSE p_limit*p_limit+place END AS place FROM oldest
      UNION ALL SELECT revision_id,place FROM turns) p GROUP BY p.revision_id
  ), candidates AS (
    SELECT j.revision_id,p.place,CASE WHEN j.state<>'ready' THEN j.next_attempt_at END AS due_at
    FROM knowledge_index_jobs j JOIN places p ON p.revision_id=j.revision_id
    WHERE j.state<>'obsolete' AND j.next_attempt_at<=clock_timestamp()
      AND (j.lease_until IS NULL OR j.lease_until<=clock_timestamp())
      AND (j.state<>'ready' OR j.model IS DISTINCT FROM p_model OR j.dimensions IS DISTINCT FROM p_dimensions)
    ORDER BY p.place LIMIT p_limit FOR UPDATE OF j SKIP LOCKED
  ), claimed AS (
    UPDATE knowledge_index_jobs j SET state='running',lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '5 minutes',
      generation=CASE WHEN j.model IS DISTINCT FROM p_model OR j.dimensions IS DISTINCT FROM p_dimensions THEN j.generation+1 ELSE j.generation END,
      next_index=CASE WHEN j.model IS DISTINCT FROM p_model OR j.dimensions IS DISTINCT FROM p_dimensions THEN 0 ELSE j.next_index END,
      model=p_model,dimensions=p_dimensions,attempts=j.attempts+1
    FROM candidates c WHERE j.revision_id=c.revision_id RETURNING j.*,c.place,c.due_at
  ) SELECT coalesce(jsonb_agg(jsonb_build_object('accountId',account_id,'entryId',entry_id,'revisionId',revision_id,
    'leaseId',lease_id,'model',model,'dimensions',dimensions,'generation',generation,'nextIndex',next_index,
    'billingAttribution',billing_attribution)
    ||CASE WHEN due_at IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('waitedMs',
      greatest(0,floor(extract(epoch FROM clock_timestamp()-due_at)*1000))::bigint) END
    ORDER BY place),'[]'::jsonb) INTO result FROM claimed;
  PERFORM set_config('opengeni.knowledge_index_dispatcher',coalesce(previous,''),true);
  RETURN result;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('opengeni.knowledge_index_dispatcher',coalesce(previous,''),true);
  RAISE;
END $$;
$definition$, '{{schema}}', pg_catalog.quote_ident(current_schema()));
END
$knowledge_index_claim_fair_order$;
