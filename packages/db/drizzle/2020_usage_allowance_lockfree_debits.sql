-- deployment-mode: rolling
-- Recording a debit or unbilled usage no longer waits for the other writers
-- of its workspace.
--
-- The allowance triggers (count_workspace_allowance_debit on every negative
-- ledger entry with a workspace, and count_unbilled_allowance_usage for
-- unbilled calls, recording tracks and transcripts) took the workspace's
-- 'usage-allowance:' advisory lock until commit and updated the same rows
-- (the policy row, the period's workspace counter, the grants). Every charge
-- of one workspace queued behind the previous one's commit: about 270
-- debits/s for one workspace with 64 writers, against about 1,000/s without
-- the trigger.
--
-- Design: an append-only queue folded later.
-- * The triggers keep their checks and their attribution (the workspace pin
--   and mismatch error, the member read from the exact receipts) and insert
--   one row into opengeni_private.usage_allowance_pending: amount, member,
--   kind, settlement time, and the ledger id and operation for a video
--   debit. They take no advisory lock and update no shared row. Unbilled
--   usage is queued whatever the policy in the writer's snapshot says, and
--   counts only if the policy the fold applies it under prices it: an edit
--   that turns list-price accounting on or off may commit before the usage
--   does, and the trigger used to wait for the edit's lock and read the
--   edited policy.
-- * fold_usage_allowance_pending applies a workspace's rows in id order with
--   exactly the logic the triggers ran: the period at settlement time
--   (rollover and close), the included/grant split against the period's
--   counter, grants in expiry order, member counters, video allocations, the
--   period snapshot and the maintenance due time. It runs under the old
--   'usage-allowance:' lock, which only folds, policy edits, refunds and
--   maintenance take, and deletes the rows it applied in the same
--   transaction, so a snapshot sees every row either in the queue or in the
--   counters, never both.
-- * Time never runs backwards for the fold: a row counts at
--   greatest(its settlement time, the workspace's watermark), and the
--   watermark advances past every fold, policy edit, refund and maintenance.
--   So a row the fold applies after an edit behaves as a debit settled after
--   that edit, as it would have under the lock.
--   And no earlier than the commit of an edit it did not see: an edit (set,
--   clear, member, grant, or a refund that restores grant credit) holds the
--   lock until it commits, and stamps its own commit: a deferred constraint
--   trigger (usage_allowance_edit_committed) sets
--   usage_allowance_fold_state.edit_committed_at to the clock when the
--   edit's transaction starts to commit, in the same commit, so the stamp
--   becomes visible with the edit and never depends on when a fold runs. A
--   rolled-back edit (or one in a rolled-back subtransaction) stamps
--   nothing. Each row records the latest edit its writer saw committed; a
--   row that did not see the latest edit settled before that edit
--   committed, and counts no earlier than the stamp, as a trigger that
--   waited for the edit's lock counted after the commit. So usage that
--   settles while a grant is open across its expiry never spends it, usage
--   that settles while an edit is open across a period end counts in the
--   new period, and usage that raced a grant both committing before its
--   expiry spends it however late the fold. Three exceptions, each bounded:
--   an edit already running the previous release's code when this
--   migration commits (see Rolling), a settlement open more than 500 ms
--   when an edit starts (below), and the edit's own commit sequence.
--   The stamp is taken when the commit starts; until the edit is visible
--   and its lock released the transaction still fires the deferred
--   triggers queued after its last edit, writes and flushes its commit
--   record and waits for any synchronous standby. A trigger that waited for
--   the lock counted after all that; a row that did not see the edit counts
--   at the stamp or its settlement, if later. So a grant expiry or a period
--   end inside that commit sequence (from the stamp to the lock's release:
--   deferred work after the stamp, the commit flush and any synchronous
--   standby wait, normally milliseconds) differs from waiting for every
--   row that raced the edit and is still queued, wherever it settled: such
--   a row counts at the stamp, before the boundary, so it can spend the
--   expiring grant or count in the old period, which waiting would not.
--   (SET CONSTRAINTS ALL IMMEDIATE inside the edit's transaction would stamp
--   at the end of the edit's statement instead; nothing in the app sets
--   constraint timing.) A committed edit with no stamp (triggers disabled
--   by session_replication_role) is stamped by the next holder of the lock,
--   an upper bound on its commit, as before the trigger. A transaction that
--   edits twice (two video refunds in one transaction) folds before its
--   second edit while its first is still uncommitted and unstamped: that
--   fold stops before the first row that did not see the first edit and
--   leaves it, and the rows after it, to a fold after the commit, so they
--   too count no earlier than the stamp. It reads that first row and the
--   rows it takes in one statement, so a row committing meanwhile is never
--   taken past a cutoff that missed it. A read replays with the same
--   stamp, taking now for an edit with none yet (its own uncommitted edit,
--   which is folded later still), as a fold now would. Only rows that raced
--   an edit move, and only to the edit's commit: maintenance visits a
--   workspace after a policy or grant edit on its next pass, and the queued
--   row's own fold takes the lock too.
-- * Nothing moves the watermark past a grant expiry or a period end while a
--   settlement that may have settled before it is still open, as nothing
--   could while that writer held the lock. Each writer holds a shared
--   advisory lock keyed by its workspace and the second its transaction
--   started, taken before it reads its settlement clock, until it commits;
--   no one takes that key exclusively, so writers never wait on it or on
--   each other. One read of pg_locks gives the earliest an open settlement
--   can have settled (usage_allowance_settlement_horizon); a maintenance
--   pass reads it once for all its workspaces, and again only for a
--   workspace whose grant expiry or period end passes while the pass is
--   handling it (after the pass checked it and before its fold or rollover
--   check does), which then reads its own. A fold whose
--   next row would move the watermark past a boundary after that stops
--   before the row and leaves it and the rest queued (a read still replays
--   them); maintenance skips the rollover and watermark of a workspace with
--   such a settlement open or still queued, as it skipped a busy workspace,
--   and it stays due. Settlements opened later
--   carry later keys, so a steady stream of short ones never holds a
--   boundary back; one long settlement holds back only its own workspace's
--   boundaries until it commits. Debits, reads, other workspaces and edits
--   are not held behind it, except that a refund waiting for it holds its
--   account's ledger writes for the wait (below).
--   Edits and refunds (which hold the lock and so cannot stop short) first
--   wait, polling and before taking the lock, for the settlements open when
--   they start, as they waited for those writers' lock before, so those
--   count before the edit; a settlement opened after it started and still
--   queued when it folds counts no earlier than the edit's commit, as one
--   that waited for its lock did, and so does one that starts during the
--   wait. The wait is
--   capped at 500 ms: a settlement already open for longer when an edit
--   starts counts at the edit's commit, and only if a grant expiry or a
--   period end falls between its settlement and that commit does that
--   differ from waiting (it then loses the expiring credit or counts in the
--   new period).
--   A refund waits inside its ledger insert, where its transaction already
--   holds the account's credit lock (1576: the app takes it before the
--   insert, and expire_refunded_plan_credit fires first). So for up to
--   500 ms every ledger write of that account, in any of its workspaces,
--   waits behind the refund. Debits through the app take that lock before
--   they settle, so none of them is open while the refund holds it, and the
--   wait ends as soon as the open settlements (unbilled usage) commit. A
--   settlement that holds its fence and then needs the account's lock (a
--   debit inserted without taking it first, whose statement trigger
--   credit_ledger_account_totals_insert takes it, or a later ledger write
--   in its transaction) waits for the refund, so the refund waits the full
--   500 ms, and the account's other ledger writes with it. Main's refund
--   waited for the writer's allowance lock under the same credit lock with
--   no cap. Edits take no credit lock before they wait, so they hold no
--   ledger writes.
-- * Readers stay exact against committed debits without the lock. usage and
--   check (usage_allowance_read) add the unfolded rows in the same snapshot:
--   the amount to used and to its member, and the included/grant split in
--   closed form (included = least(tail, included credits - (used - grants
--   used)), grants = least(the rest, grants valid now)), which is what
--   folding the rows would give when they all fall in the current period and
--   no grant with credit left expires between the oldest row and now.
--   Otherwise (the rows span a period end or a grant expiry) a read of the
--   current period runs the fold's loop over the rows in memory, in the
--   same snapshot, and reads what the fold would leave. It takes no lock and
--   writes nothing, so a check refused and rolled back inside a caller's
--   transaction (Send/Steer, prepaid image and video admission) loses no
--   work and never holds the key the background pass needs: the next pass
--   folds the rows for real. A read of an earlier period (usage with
--   period=YYYY-MM) is affected only when the rows reach back before the
--   current window, and then replays them the same way up to that period,
--   closing each period as the fold's capture would (its window, grants
--   and members), so every usage and check read stays read-only, as the
--   API documents. The pool (included credits + grants used + grants
--   remaining) is unchanged by unfolded rows.
--   A read no longer waits for a debit that is still committing, so
--   admission can overshoot by the debits committing at that moment; before,
--   it already could by debits in separate transactions admitted together.
-- * A period's snapshot keeps the members its debits saw, as the trigger
--   captured them at settlement. Each queued row records the account's
--   membership revision; the first debit of a revision stores the
--   workspace's members at it once (usage_allowance_rosters), so later
--   debits add two index lookups and no copy. The fold captures a closed
--   segment with its last row's members: the live ones if the revision is
--   unchanged, the snapshot's own if it already holds that revision or a
--   later one, else the stored roster. So a member removed between a debit
--   and its fold still counts in that period. Member rules are read when the
--   fold captures: policy edits fold first under the lock, so they are the
--   rules the debit would have seen. The revision the latest snapshot holds
--   is kept on the workspace's fold state (roster_period_key,
--   roster_revision), not on the existing workspace_allowance_periods, which
--   this migration does not alter: an old-trigger writer open across the
--   migration holds it.
--   A roster goes with its workspace (foreign key, on delete cascade), and
--   one is dropped an hour after it was first seen superseded (its revision
--   behind the account's live membership revision) if no queued row needs
--   it: only a debit that read the older revision and is still open an hour
--   after the change could need it, and without it the snapshot keeps the
--   members it has. The newest roster is superseded by a membership change
--   alone, so this needs no later debit: every fold marks its workspace's
--   superseded rosters (usage_allowance_rosters.superseded_at), and
--   maintenance marks the rosters behind their account's live revision,
--   1,000 a pass, of the accounts a membership change signalled
--   (usage_allowance_roster_signals); with no signal, it reads one index
--   entry, takes no lock and writes nothing.
--   Every fold drops what is due, and maintenance drops it for
--   workspaces with nothing queued, so an idle workspace keeps no former
--   member an hour after the change. Each is one linear pass over the
--   workspace's rosters.
-- * Policy edits (set, clear, member, grant), video refunds and maintenance
--   fold the workspace first, under the lock they already take, then run as
--   before. A refund therefore finds its debit's allocation, or, if the
--   debit is still queued because the refund's own transaction edited
--   earlier, cancels the queued debit: it has not counted, so the counters
--   and grants end as a debit counted and then refunded leaves them.
-- * maintain_usage_allowances first folds the workspaces with the oldest
--   queued rows (try-lock, skipping a busy workspace), then maintains as
--   before, so notifications follow the folded counters. The worker calls it
--   every second (usage-allowance-fold); the API pump keeps calling it too.
--   Every workspace lock a pass takes is a try-lock, and it takes the
--   workspace row with SKIP LOCKED before the key (1990), so overlapping
--   passes (worker and API replicas) never wait for or deadlock with each
--   other or with an edit or a workspace delete; a busy workspace stays due
--   for the next pass. A pass folds at most 50,000
--   rows, picks one oldest row per queued workspace (so a busy or failing
--   workspace cannot hide the others) and counts folded workspaces as work.
--   A workspace whose fold applies nothing (it stopped at a boundary a
--   settlement still open may precede) counts as busy, not folded, so any
--   number of them leave the pass's p_limit to the workspaces that can fold.
--   A failed background fold is kept on the workspace
--   (usage_allowance_fold_state.fold_error) and backed off for a minute.
--
-- Rejected: sharded counters with escrow. The included/grant split is
-- sequential (each debit's share depends on the counter before it), grants
-- are consumed in expiry order, and a video refund needs each debit's exact
-- split, so escrowed shards cannot give the same results.
--
-- Rolling: new owner-only tables, new owner-only helpers, a deferred trigger
-- on the new fold-state table that runs the debit trigger's function (so no
-- new trigger routine), and new bodies with the same signatures, owners and
-- grants for the triggers,
-- usage_allowance_command, maintain_usage_allowances,
-- reverse_video_allowance_refund, usage_allowance_effective_period and
-- capture_usage_allowance_period. No existing table is altered. No new
-- runtime routine, so nothing is withheld for a release. The previous
-- release calls the same entry points:
-- its API pump runs maintain_usage_allowances, which now folds, and its reads
-- add the queue, so admission stays exact while it runs. A transaction that
-- counted a debit with the old trigger still holds the old lock until it
-- commits, and every fold takes that lock first, so its counters are never
-- read half-written.
-- One gap, during the deploy only: an edit already running the previous
-- release's code when this migration commits records no edit
-- (usage_allowance_fold_state.edit_xid), so usage settling while it stays
-- open counts at its settlement time. If a grant expiry or a period end
-- falls inside that edit's open interval, that usage can spend the
-- expiring grant or land in the old period. It needs a previous-release
-- edit open at the instant this migration commits with an expiry or period
-- end inside it, affects at most the usage settling in that window, and
-- happens once.
-- While only the previous release runs (the rolling window, or after a
-- rollback), nothing runs the worker's usage-allowance-fold job: the queue
-- folds on the API pump's next pass, at most 60 s apart when idle, so
-- allowance notifications can lag by up to that. Reads stay exact meanwhile.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- No foreign key: a debit appends one row and checks no parent. A fold drops
-- the rows of a workspace that no longer exists, whose counters were deleted
-- with it.
CREATE TABLE opengeni_private.usage_allowance_pending (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    data_schema text NOT NULL,
    account_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    -- 'debit' always counts; 'unbilled' counts when the policy the fold
    -- applies it under prices unbilled usage at list price. Queued whatever
    -- the writer's policy snapshot, as the trigger waited for an edit's lock
    -- and then read the edited policy.
    kind text NOT NULL CHECK (kind IN ('debit', 'unbilled')),
    amount bigint NOT NULL CHECK (amount > 0),
    human_subject_id text,
    -- clock_timestamp() and now() of the writer: the time the trigger used.
    settled_at timestamp with time zone NOT NULL,
    transaction_at timestamp with time zone NOT NULL,
    -- A video debit's ledger row and operation, for its allocation.
    ledger_id uuid,
    video_operation_id uuid,
    -- The account's membership revision when the row was written; its
    -- roster is in usage_allowance_rosters. A fold after a later membership
    -- change snapshots the roster the debit saw, as the trigger did when it
    -- counted.
    member_revision bigint NOT NULL DEFAULT 0,
    -- The latest allowance edit the writer saw committed
    -- (usage_allowance_fold_state.edit_xid in its snapshot). A row that did
    -- not see the edit its fold applies it after counts no earlier than that
    -- edit's commit.
    edit_xid xid8,
    CHECK ((ledger_id IS NULL) = (video_operation_id IS NULL))
);
CREATE INDEX usage_allowance_pending_workspace_idx
  ON opengeni_private.usage_allowance_pending (workspace_id, id);
-- A refund looks up its video debit when the debit is still queued.
CREATE INDEX usage_allowance_pending_ledger_idx
  ON opengeni_private.usage_allowance_pending (ledger_id) WHERE ledger_id IS NOT NULL;
COMMENT ON TABLE opengeni_private.usage_allowance_pending IS
  'Allowance debits and unbilled usage not folded into the allowance counters yet (2020).';

CREATE TABLE opengeni_private.usage_allowance_fold_state (
    workspace_id uuid PRIMARY KEY,
    account_id uuid NOT NULL,
    -- The latest time an allowance write took effect; queued rows take effect
    -- no earlier.
    watermark timestamp with time zone NOT NULL,
    -- The last background fold failure (SQLSTATE) and when; the pass backs
    -- off from the workspace for a minute. Cleared by any later fold that
    -- applies rows.
    fold_error text,
    fold_failed_at timestamp with time zone,
    -- The membership revision whose roster the snapshot of roster_period_key
    -- holds, as its last capture wrote it.
    roster_period_key text,
    roster_revision bigint,
    -- The latest allowance edit (set, clear, member, grant, refund) and when
    -- its transaction started to commit, stamped in that commit by the
    -- deferred trigger usage_allowance_edit_committed (NULL until it
    -- commits).
    edit_xid xid8,
    edit_committed_at timestamp with time zone,
    FOREIGN KEY (workspace_id, account_id) REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
COMMENT ON TABLE opengeni_private.usage_allowance_fold_state IS
  'Per workspace: the allowance fold watermark (2020).';

-- A workspace's members at one membership revision of its account, written
-- by the first debit of that revision (a debit committing meanwhile may write
-- an equal copy: the members are a function of the revision). Member rules
-- are not kept: policy edits fold first under the lock, so the rules when a
-- row is folded are the rules it would have seen. Deleted with the
-- workspace; usage_allowance_prune_rosters drops duplicates, and a roster an
-- hour after it was marked superseded if no queued row needs it, after every
-- fold and, for a workspace with nothing queued, from maintenance.
CREATE TABLE opengeni_private.usage_allowance_rosters (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    data_schema text NOT NULL,
    workspace_id uuid NOT NULL,
    account_id uuid NOT NULL,
    revision bigint NOT NULL,
    members text[] NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    -- When a fold or maintenance first saw the account's live membership
    -- revision past this one (after the change committed). NULL: current.
    superseded_at timestamp with time zone,
    -- As usage_allowance_fold_state: the same key, so the same locks.
    FOREIGN KEY (workspace_id, account_id) REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
-- Ends with id: a workspace's newest roster of a revision (the period
-- capture and the read's replay) is one index descent, whatever the
-- statistics say about other workspaces' rosters.
CREATE INDEX usage_allowance_rosters_workspace_idx
  ON opengeni_private.usage_allowance_rosters (workspace_id, revision, data_schema, id);
-- Maintenance: the current rosters of a batch of accounts, and the dropping
-- order.
CREATE INDEX usage_allowance_rosters_current_idx
  ON opengeni_private.usage_allowance_rosters (data_schema, account_id, revision) WHERE superseded_at IS NULL;
CREATE INDEX usage_allowance_rosters_superseded_idx
  ON opengeni_private.usage_allowance_rosters (superseded_at) WHERE superseded_at IS NOT NULL;
COMMENT ON TABLE opengeni_private.usage_allowance_rosters IS
  'Per workspace and membership revision: the allowance members a queued debit saw (2020).';

-- Per data schema: when maintenance next looks for rosters behind a
-- membership change, and the last signalled account the previous pass
-- checked (NULL: start from the first). A pass with signals takes the row
-- with SKIP LOCKED, so passes never wait for each other or mark the same
-- rosters.
CREATE TABLE opengeni_private.usage_allowance_roster_sweeps (
    data_schema text PRIMARY KEY,
    next_at timestamp with time zone NOT NULL DEFAULT '-infinity',
    after_account uuid
);
COMMENT ON TABLE opengeni_private.usage_allowance_roster_sweeps IS
  'Per data schema: when the allowance roster sweep next runs (2020).';
INSERT INTO opengeni_private.usage_allowance_roster_sweeps (data_schema) VALUES (current_schema())
  ON CONFLICT DO NOTHING;

-- One row per membership revision change of an account, appended in the
-- change's transaction by the trigger usage_allowance_roster_signal: the
-- accounts whose rosters maintenance checks. Maintenance deletes an
-- account's rows once none of its rosters is behind. Membership writers
-- only append, so they never wait for maintenance or each other here.
CREATE TABLE opengeni_private.usage_allowance_roster_signals (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    data_schema text NOT NULL,
    account_id uuid NOT NULL
);
CREATE INDEX usage_allowance_roster_signals_account_idx
  ON opengeni_private.usage_allowance_roster_signals (data_schema, account_id);
COMMENT ON TABLE opengeni_private.usage_allowance_roster_signals IS
  'Per membership revision change: an account whose allowance rosters maintenance checks (2020).';

REVOKE ALL ON TABLE opengeni_private.usage_allowance_pending FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.usage_allowance_fold_state FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.usage_allowance_rosters FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.usage_allowance_roster_sweeps FROM PUBLIC;
REVOKE ALL ON TABLE opengeni_private.usage_allowance_roster_signals FROM PUBLIC;

DO $install$
DECLARE
  data_schema text := current_schema();
BEGIN
  -- usage_allowance_effective_period without the table read, so a fold can
  -- evaluate it against the policy row it holds in memory.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION usage_allowance_effective_period_from(p_key text, p_start timestamptz,
    p_end timestamptz, p_config jsonb, p_at timestamptz)
  RETURNS TABLE(period_key text, start_at timestamptz, end_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
DECLARE calculated record;
BEGIN
  IF p_key IS NOT NULL AND p_config->>'period'='none' THEN
    RETURN QUERY SELECT p_key,p_start,NULL::timestamptz;
    RETURN;
  END IF;
  IF p_key IS NOT NULL AND p_end IS NULL AND p_config->>'period'='monthly' THEN
    SELECT * INTO calculated FROM usage_allowance_period(p_config,p_at);
    RETURN QUERY SELECT p_key,p_start,calculated.end_at;
    RETURN;
  END IF;
  IF p_key IS NOT NULL AND (p_end IS NULL OR p_at<p_end) THEN
    RETURN QUERY SELECT p_key,p_start,p_end;
  ELSE
    SELECT * INTO calculated FROM usage_allowance_period(p_config,p_at);
    -- An anchor edit can make the next calculated month overlap the current
    -- accounting key. Extend that window instead of clearing its counters.
    RETURN QUERY SELECT calculated.period_key,
      CASE WHEN calculated.period_key=p_key THEN p_start ELSE calculated.start_at END,
      calculated.end_at;
  END IF;
END $body$
$create$, data_schema);

  EXECUTE format($create$
CREATE OR REPLACE FUNCTION usage_allowance_effective_period(p_workspace uuid, p_config jsonb, p_at timestamptz)
  RETURNS TABLE(period_key text, start_at timestamptz, end_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
DECLARE saved opengeni_private.workspace_usage_allowances%%ROWTYPE;
BEGIN
  SELECT * INTO saved FROM opengeni_private.workspace_usage_allowances WHERE workspace_id=p_workspace;
  RETURN QUERY SELECT * FROM usage_allowance_effective_period_from(saved.active_period_key,
    saved.active_start_at,saved.active_end_at,p_config,p_at);
END $body$
$create$, data_schema);

  -- Whether a workspace's allowance counts its unbilled usage (queued kind
  -- 'unbilled') under p_config, the policy the fold or read applies. The
  -- one place that decides it, so usage of another kind can extend it.
  -- Callers evaluate it once per workspace and policy, never per row.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION usage_allowance_counts_unbilled(p_account uuid, p_workspace uuid, p_config jsonb)
  RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
SELECT coalesce(p_config->>'unbilledUsage' = 'list_price', false)
$body$
$create$, data_schema);

  -- capture_usage_allowance_period with the writer's transaction time, which
  -- a fold applies on its behalf, and with the members that writer saw.
  -- p_revision is NULL for the live members, or the queued row's membership
  -- revision: the live members when it is still that revision, else the
  -- snapshot's own when it already holds that revision or a later one, else
  -- that revision's roster. Rules are always the current ones (policy edits
  -- fold first). The members are decided and read in one statement with the
  -- revision the snapshot is stamped with
  -- (usage_allowance_fold_state.roster_period_key/roster_revision).
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION capture_usage_allowance_period_at(p_account uuid, p_workspace uuid,
    p_config jsonb, p_at timestamptz, p_now timestamptz, p_revision bigint)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
DECLARE
  period_row record;
  v_data_schema text := (SELECT n.nspname FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE t.oid='workspaces'::regclass);
  v_how text; v_stamp bigint; v_written boolean;
BEGIN
  SELECT * INTO period_row FROM usage_allowance_effective_period(p_workspace,p_config,p_at);
  WITH pick AS (SELECT live.revision AS live, roster.members AS given, CASE
      WHEN p_revision IS NULL OR p_revision=live.revision THEN 'live'
      WHEN existing.found AND state.roster_period_key=period_row.period_key
        AND state.roster_revision>=p_revision THEN 'keep'
      WHEN roster.members IS NOT NULL THEN 'given'
      -- No roster (superseded over an hour before and dropped): keep what
      -- the snapshot has.
      WHEN existing.found THEN 'keep'
      ELSE 'live' END AS how
    FROM (SELECT coalesce((SELECT c.revision FROM opengeni_private.usage_allowance_membership_changes c
        WHERE c.data_schema=v_data_schema AND c.account_id=p_account),0) AS revision) live
    LEFT JOIN opengeni_private.usage_allowance_fold_state state ON state.workspace_id=p_workspace
    LEFT JOIN LATERAL (SELECT true AS found FROM opengeni_private.workspace_allowance_periods saved
      WHERE saved.workspace_id=p_workspace AND saved.period_key=period_row.period_key) existing ON true
    LEFT JOIN LATERAL (SELECT r.members FROM opengeni_private.usage_allowance_rosters r
      WHERE r.workspace_id=p_workspace AND r.revision=p_revision AND r.data_schema=v_data_schema
      ORDER BY r.id DESC LIMIT 1) roster ON true),
  written AS (INSERT INTO opengeni_private.workspace_allowance_periods
    (account_id,workspace_id,period_key,config,start_at,end_at,grants_remaining,member_count,grants_snapshot,
      member_rules,updated_at)
  SELECT p_account,p_workspace,period_row.period_key,p_config,period_row.start_at,period_row.end_at,
    coalesce((SELECT sum(remaining) FROM opengeni_private.workspace_allowance_grants WHERE workspace_id=p_workspace
      AND (expires_at IS NULL OR expires_at>p_at)),0),
    -- -1 only reaches the conflict branch below (keep needs the row): keep
    -- the snapshot's members.
    CASE pick.how WHEN 'given' THEN cardinality(pick.given) WHEN 'keep' THEN -1
      ELSE (SELECT count(*) FROM usage_allowance_members(p_account,p_workspace)) END,
    coalesce((SELECT jsonb_agg(jsonb_build_object('remaining',remaining,'expiresAt',expires_at))
      FROM opengeni_private.workspace_allowance_grants WHERE workspace_id=p_workspace AND remaining>0),'[]'::jsonb),
    CASE WHEN pick.how='keep' THEN '{}'::jsonb
      ELSE coalesce((SELECT jsonb_object_agg(m.subject_id,jsonb_build_object('rule',rules.rule,'version',coalesce(rules.version,0)))
        FROM (SELECT unnest(pick.given) AS subject_id WHERE pick.how='given'
          UNION ALL SELECT live_members.subject_id FROM usage_allowance_members(p_account,p_workspace) live_members
            WHERE pick.how='live') m
        LEFT JOIN opengeni_private.workspace_member_allowances rules
          ON rules.workspace_id=p_workspace AND rules.subject_id=m.subject_id),'{}'::jsonb) END,
    p_now
  FROM pick
  ON CONFLICT (workspace_id,period_key) DO UPDATE SET config=excluded.config,
    start_at=excluded.start_at,end_at=excluded.end_at,grants_remaining=excluded.grants_remaining,
    grants_snapshot=excluded.grants_snapshot,updated_at=excluded.updated_at,
    member_count=CASE WHEN excluded.member_count<0
      THEN opengeni_private.workspace_allowance_periods.member_count ELSE excluded.member_count END,
    member_rules=CASE WHEN excluded.member_count<0
      THEN opengeni_private.workspace_allowance_periods.member_rules ELSE excluded.member_rules END
    WHERE opengeni_private.workspace_allowance_periods.closed_at IS NULL
  RETURNING 1)
  SELECT pick.how,CASE pick.how WHEN 'given' THEN p_revision ELSE pick.live END,
      EXISTS (SELECT 1 FROM written)
    INTO v_how,v_stamp,v_written
  FROM pick;
  IF v_written AND v_how<>'keep' THEN
    INSERT INTO opengeni_private.usage_allowance_fold_state AS state
      (workspace_id,account_id,watermark,roster_period_key,roster_revision)
    VALUES (p_workspace,p_account,'-infinity',period_row.period_key,v_stamp)
    ON CONFLICT (workspace_id) DO UPDATE SET roster_period_key=excluded.roster_period_key,
      roster_revision=excluded.roster_revision;
  END IF;
END $body$
$create$, data_schema);

  EXECUTE format($create$
CREATE OR REPLACE FUNCTION capture_usage_allowance_period(p_account uuid, p_workspace uuid, p_config jsonb, p_at timestamptz)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
BEGIN
  PERFORM capture_usage_allowance_period_at(p_account,p_workspace,p_config,p_at,now(),NULL::bigint);
END $body$
$create$, data_schema);

  -- Advances a workspace's fold watermark. Callers hold the
  -- 'usage-allowance:' lock.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION usage_allowance_fold_mark(p_account uuid, p_workspace uuid, p_at timestamptz)
  RETURNS void
  LANGUAGE sql SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
  INSERT INTO opengeni_private.usage_allowance_fold_state AS state (workspace_id,account_id,watermark)
  SELECT p_workspace,p_account,p_at WHERE p_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM workspaces WHERE id=p_workspace AND account_id=p_account)
  ON CONFLICT (workspace_id) DO UPDATE SET watermark=greatest(state.watermark,excluded.watermark)
    WHERE state.watermark<excluded.watermark;
$body$
$create$, data_schema);

  -- The earliest moment a settlement still open in the workspace can have
  -- settled at: every writer (count_workspace_allowance_debit,
  -- count_unbilled_allowance_usage) holds the shared lock (hash of the
  -- workspace, seconds since 2020 of its transaction's start) until it
  -- commits, taken before it reads the clock it settles at, and no one ever
  -- takes that key exclusively, so a writer never waits for it. One read of
  -- pg_locks: the start of the oldest second held by another transaction,
  -- or, with none, the time just before the read. A settlement that is not
  -- open then settles later, and one that has committed is visible to the
  -- caller's next statement. With p_wait, first waits up to that long for
  -- the settlements open at the call to end (polling, so no writer ever
  -- waits behind it).
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION usage_allowance_settlement_horizon(p_workspace uuid, p_wait interval)
  RETURNS timestamptz
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
DECLARE
  fence oid := (hashtext('usage-allowance-open:'||p_workspace::text)::bigint & 4294967295)::oid;
  db oid := (SELECT d.oid FROM pg_database d WHERE d.datname=current_database());
  open_now text[]; deadline timestamptz; cutoff timestamptz; oldest bigint;
BEGIN
  IF p_wait>interval '0' THEN
    deadline := clock_timestamp()+p_wait;
    SELECT array_agg(l.virtualtransaction) INTO open_now FROM pg_locks l
      WHERE l.locktype='advisory' AND l.database=db AND l.classid=fence AND l.objsubid=2 AND l.granted
        AND l.pid IS DISTINCT FROM pg_backend_pid();
    WHILE open_now IS NOT NULL AND clock_timestamp()<deadline LOOP
      PERFORM pg_sleep(0.002);
      SELECT array_agg(l.virtualtransaction) INTO open_now FROM pg_locks l
        WHERE l.locktype='advisory' AND l.database=db AND l.classid=fence AND l.objsubid=2 AND l.granted
          AND l.pid IS DISTINCT FROM pg_backend_pid() AND l.virtualtransaction=ANY(open_now);
    END LOOP;
  END IF;
  cutoff := clock_timestamp();
  SELECT min(l.objid::bigint) INTO oldest FROM pg_locks l
    WHERE l.locktype='advisory' AND l.database=db AND l.classid=fence AND l.objsubid=2 AND l.granted
      AND l.pid IS DISTINCT FROM pg_backend_pid();
  RETURN least(cutoff,timestamptz '2020-01-01 00:00:00+00'+oldest*interval '1 second');
END $body$
$create$, data_schema);

  -- Whether a grant with credit left expires, or the active period ends,
  -- after p_after (NULL: ever) and no later than p_by. The caller holds the
  -- workspace's 'usage-allowance:' lock and has opened its capability.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION usage_allowance_boundary_between(p_workspace uuid, p_after timestamptz,
    p_by timestamptz)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
DECLARE saved opengeni_private.workspace_usage_allowances%%ROWTYPE; after_at timestamptz;
BEGIN
  IF coalesce(p_after,'-infinity')>=p_by THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM opengeni_private.workspace_allowance_grants g WHERE g.workspace_id=p_workspace
      AND g.remaining>0 AND g.expires_at>coalesce(p_after,'-infinity') AND g.expires_at<=p_by) THEN
    RETURN true;
  END IF;
  SELECT * INTO saved FROM opengeni_private.workspace_usage_allowances WHERE workspace_id=p_workspace;
  IF saved.config IS NULL THEN RETURN false; END IF;
  after_at := greatest(p_after,saved.active_start_at);
  RETURN (CASE WHEN after_at IS NULL OR after_at='-infinity' THEN saved.active_period_key
      ELSE (SELECT period_key FROM usage_allowance_effective_period_from(saved.active_period_key,
        saved.active_start_at,saved.active_end_at,saved.config,after_at)) END)
    IS DISTINCT FROM (SELECT period_key FROM usage_allowance_effective_period_from(saved.active_period_key,
      saved.active_start_at,saved.active_end_at,saved.config,p_by));
END $body$
$create$, data_schema);

  -- Marks the workspace's rosters behind the account's live membership
  -- revision as superseded (the change has committed, so only a debit that
  -- read the older revision and is still open could need one), then drops
  -- copies of a newer roster of the same revision and the rosters marked an
  -- hour ago or more that no queued row needs. A roster a queued row needs
  -- is left to the fold of that row, which calls this again. One pass over
  -- the workspace's rosters, and the queue read once into its distinct
  -- revisions for an anti-join, whatever their number.
  -- Rows another transaction holds (maintenance marking them) are skipped,
  -- never waited for, and dropped by a later call. The caller holds the
  -- workspace's 'usage-allowance:' lock.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION usage_allowance_prune_rosters(p_account uuid, p_workspace uuid)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
DECLARE
  v_data_schema text := (SELECT n.nspname FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE t.oid='workspaces'::regclass);
  live bigint;
  cutoff timestamptz := clock_timestamp()-interval '1 hour';
BEGIN
  live := coalesce((SELECT c.revision FROM opengeni_private.usage_allowance_membership_changes c
    WHERE c.data_schema=v_data_schema AND c.account_id=p_account),0);
  UPDATE opengeni_private.usage_allowance_rosters SET superseded_at=clock_timestamp()
    WHERE id IN (SELECT r.id FROM opengeni_private.usage_allowance_rosters r
      WHERE r.workspace_id=p_workspace AND r.data_schema=v_data_schema AND r.revision<live
        AND r.superseded_at IS NULL
      FOR UPDATE SKIP LOCKED);
  DELETE FROM opengeni_private.usage_allowance_rosters
    WHERE id IN (SELECT r.id FROM opengeni_private.usage_allowance_rosters r
      WHERE r.id IN (SELECT ranked.id FROM (SELECT x.id,
            row_number() OVER (PARTITION BY x.revision ORDER BY x.id DESC) AS copy
          FROM opengeni_private.usage_allowance_rosters x
          WHERE x.workspace_id=p_workspace AND x.data_schema=v_data_schema) ranked
        WHERE ranked.copy>1
        UNION ALL
        SELECT expired.id FROM opengeni_private.usage_allowance_rosters expired
        WHERE expired.workspace_id=p_workspace AND expired.data_schema=v_data_schema
          AND expired.superseded_at<=cutoff
          AND NOT EXISTS (SELECT 1 FROM (SELECT DISTINCT q.member_revision
              FROM opengeni_private.usage_allowance_pending q
              WHERE q.workspace_id=p_workspace AND q.data_schema=v_data_schema) needed
            WHERE needed.member_revision=expired.revision))
      FOR UPDATE SKIP LOCKED);
END $body$
$create$, data_schema);

  -- Applies up to p_limit (null: all) queued rows of one workspace, in id
  -- order, exactly as the triggers applied each before 2020. The caller holds
  -- the workspace's 'usage-allowance:' lock. Returns the rows taken.
  -- It never moves the watermark past a grant expiry or a period end that a
  -- settlement still open may have settled before: it stops before the
  -- first row that would, and leaves it and the rows after it queued for a
  -- fold after that settlement commits. p_horizon is the earliest a
  -- settlement still open can have settled at; NULL reads it
  -- (usage_allowance_settlement_horizon) when a boundary has passed since
  -- the watermark. Maintenance passes it from its pass's one read of
  -- pg_locks, or NULL when it saw no boundary since the watermark (this
  -- then reads its own only if one has passed since that check); an
  -- earlier horizon only stops sooner. Edits and refunds pass 'infinity': they
  -- waited for the settlements open when they started, and any opened
  -- since counts no earlier than their commit.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION fold_usage_allowance_pending(p_account uuid, p_workspace uuid, p_limit integer,
    p_horizon timestamptz DEFAULT NULL)
  RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
DECLARE
  v_data_schema text := (SELECT n.nspname FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE t.oid='workspaces'::regclass);
  opened integer;
  n integer; i integer; j integer; ng integer := 0;
  r_id bigint[]; r_kind text[]; r_amount bigint[]; r_human text[]; r_settled timestamptz[];
  r_txat timestamptz[]; r_ledger uuid[]; r_video uuid[]; r_revision bigint[];
  r_edit xid8[]; f_edit xid8; f_seen timestamptz;
  own xid8;
  k_key text[]; k_inc bigint[]; k_grant bigint[]; k_alloc jsonb[]; k_counted boolean[];
  g_op text[]; g_remaining bigint[]; g_expires timestamptz[]; g_used bigint[];
  saved opengeni_private.workspace_usage_allowances%%ROWTYPE;
  cfg jsonb; list_price boolean;
  cur_key text; cur_start timestamptz; cur_end timestamptz;
  wm timestamptz; eff timestamptz; any_counted boolean := false;
  p record;
  -- p's key, kept in a scalar: p is unassigned until a row counts, and a
  -- fold of rows none of which count (unbilled usage the policy ignores)
  -- still reaches the segment check below.
  row_key text;
  seg_open boolean := false; seg_key text; seg_used bigint; seg_grants bigint;
  seg_at timestamptz; seg_now timestamptz; seg_last integer;
  included bigint; grant_used bigint; pending bigint; take bigint; allocations jsonb;
  h timestamptz; lo timestamptz; bounded boolean := p_horizon IS NOT NULL AND p_horizon<'infinity';
  -- The workspace's oldest queued row: the first row in (workspace_id, id)
  -- order from (p_workspace, the lowest id) on, which is this workspace's
  -- if it has any (a row of a later workspace means it has none). Only the
  -- (workspace_id, id) index gives that order and range, so the cursor,
  -- planned to return its first row fast, walks that index from this
  -- workspace's first row and stops there, with or without statistics. An
  -- equality on workspace_id, or a LIMIT 1, can be planned as a bitmap scan
  -- and sort over every queued row of the workspace, or a walk of the
  -- primary key over every older queued row of the table. The data schema
  -- is checked on the row fetched, not filtered in the scan: a filter would
  -- walk past every later row of other data schemas sharing the database
  -- when this workspace has none queued. A row of another workspace or
  -- data schema decides nothing about the rows; the fold goes on to its
  -- batch, except that no row, or a first row of a later workspace, shows
  -- in index order that this workspace had none queued when read: the fold
  -- returns as an empty batch does, and a row committed since then folds
  -- on a later fold.
  first_pending CURSOR FOR SELECT q.workspace_id,q.data_schema,q.settled_at,q.edit_xid
    FROM opengeni_private.usage_allowance_pending q
    WHERE (q.workspace_id,q.id)>=(p_workspace,-9223372036854775808)
    ORDER BY q.workspace_id,q.id;
  first_workspace uuid; first_schema text; first_settled timestamptz; first_edit xid8;
  first_found boolean;
BEGIN
  PERFORM 1 FROM workspaces WHERE id=p_workspace AND account_id=p_account FOR KEY SHARE;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM workspaces WHERE id=p_workspace) THEN
      RAISE EXCEPTION 'allowance fold workspace mismatch' USING ERRCODE='23503';
    END IF;
    -- Deleted with its counters: nothing left to count against.
    DELETE FROM opengeni_private.usage_allowance_pending
      WHERE workspace_id=p_workspace AND data_schema=v_data_schema;
    GET DIAGNOSTICS n = ROW_COUNT;
    DELETE FROM opengeni_private.usage_allowance_rosters
      WHERE workspace_id=p_workspace AND data_schema=v_data_schema;
    RETURN n;
  END IF;
  INSERT INTO opengeni_private.usage_allowance_capabilities VALUES
    (pg_backend_pid(),pg_current_xact_id(),v_data_schema,p_account,p_workspace)
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS opened = ROW_COUNT;
  -- Read before the rows: a settlement open at the read settles no earlier
  -- than h, and one that committed before it is among the rows below.
  h := p_horizon;
  IF h IS NULL THEN
    h := clock_timestamp();
    IF usage_allowance_boundary_between(p_workspace,(SELECT state.watermark
        FROM opengeni_private.usage_allowance_fold_state state WHERE state.workspace_id=p_workspace),h) THEN
      h := usage_allowance_settlement_horizon(p_workspace,interval '0');
      bounded := true;
    END IF;
  END IF;
  -- The latest edit, if another transaction made it, has committed (it held
  -- the lock this fold holds until then) and stamped its commit
  -- (usage_allowance_edit_committed). Only an edit committed with triggers
  -- disabled has no stamp; now is an upper bound on its commit.
  UPDATE opengeni_private.usage_allowance_fold_state SET edit_committed_at=clock_timestamp()
    WHERE workspace_id=p_workspace AND edit_xid IS NOT NULL AND edit_committed_at IS NULL
      AND edit_xid IS DISTINCT FROM pg_current_xact_id_if_assigned();
  -- The latest edit is this transaction's own and not committed yet (a
  -- second refund or edit in one transaction): a row that did not see it
  -- raced it and counts no earlier than its commit stamp, which does not
  -- exist yet. The fold stops before the first such row; a fold after the
  -- commit folds the rest against the stamp. The cutoff and the rows are
  -- read in one statement, so in one snapshot: a row that commits meanwhile
  -- is in neither or in both, never taken with a cutoff that missed it.
  own := (SELECT state.edit_xid FROM opengeni_private.usage_allowance_fold_state state
    WHERE state.workspace_id=p_workspace AND state.edit_xid=pg_current_xact_id_if_assigned());
  -- A fold held back at a boundary stops before its first row. When a
  -- boundary has passed since the watermark (h is a horizon), test that row
  -- alone first, with the loop's own check below (same effective time,
  -- grants and period), so a held-back fold reads one queued row, not up to
  -- p_limit. Stopping sooner is always safe: the rows stay queued. Without
  -- such a boundary the fold goes straight to its batch, as before.
  IF bounded THEN
    SELECT * INTO saved FROM opengeni_private.workspace_usage_allowances WHERE workspace_id=p_workspace;
    IF saved.config IS NOT NULL THEN
      SELECT watermark,edit_xid,edit_committed_at INTO wm,f_edit,f_seen
        FROM opengeni_private.usage_allowance_fold_state WHERE workspace_id=p_workspace;
      OPEN first_pending;
      FETCH first_pending INTO first_workspace,first_schema,first_settled,first_edit;
      IF NOT FOUND OR first_workspace<>p_workspace THEN
        CLOSE first_pending;
        IF opened=1 THEN
          DELETE FROM opengeni_private.usage_allowance_capabilities WHERE backend_pid=pg_backend_pid()
            AND transaction_id=pg_current_xact_id_if_assigned() AND data_schema=v_data_schema
            AND workspace_id=p_workspace;
        END IF;
        RETURN 0;
      END IF;
      first_found := FOUND AND first_workspace=p_workspace AND first_schema=v_data_schema;
      CLOSE first_pending;
      eff := NULL;
      -- With an own edit, the batch starts at the first row only if that row
      -- saw the edit (the cutoff below).
      IF first_found AND (own IS NULL OR first_edit=own) THEN
        eff := greatest(first_settled,wm,CASE WHEN first_edit IS DISTINCT FROM f_edit THEN f_seen END);
      END IF;
      lo := greatest(wm,h);
      IF eff>h AND (EXISTS (SELECT 1 FROM opengeni_private.workspace_allowance_grants g
            WHERE g.workspace_id=p_workspace AND g.remaining>0 AND g.expires_at>lo AND g.expires_at<=eff)
          OR (SELECT period_key FROM usage_allowance_effective_period_from(saved.active_period_key,
              saved.active_start_at,saved.active_end_at,saved.config,lo))
            IS DISTINCT FROM (SELECT period_key FROM usage_allowance_effective_period_from(
              saved.active_period_key,saved.active_start_at,saved.active_end_at,saved.config,eff))) THEN
        PERFORM usage_allowance_prune_rosters(p_account,p_workspace);
        IF opened=1 THEN
          DELETE FROM opengeni_private.usage_allowance_capabilities WHERE backend_pid=pg_backend_pid()
            AND transaction_id=pg_current_xact_id_if_assigned() AND data_schema=v_data_schema
            AND workspace_id=p_workspace;
        END IF;
        RETURN 0;
      END IF;
    END IF;
  END IF;
  -- The batch is this workspace's rows as a closed range of the
  -- (workspace_id, id) index, from (p_workspace, lowest id) to
  -- (p_workspace, highest id): exactly workspace_id=p_workspace, but a
  -- generic plan, which a session switches to after a few folds, still
  -- reads it from that index. A generic plan of workspace_id=$1 ... ORDER BY
  -- id (with or without workspace_id in the ORDER BY, which an equality
  -- drops) can walk the primary key over every queued row of the table.
  -- The same holds for the own-edit cutoff (the first row that did not see
  -- the edit).
  SELECT array_agg(q.id ORDER BY q.id),array_agg(q.kind ORDER BY q.id),array_agg(q.amount ORDER BY q.id),
      array_agg(q.human_subject_id ORDER BY q.id),array_agg(q.settled_at ORDER BY q.id),
      array_agg(q.transaction_at ORDER BY q.id),array_agg(q.ledger_id ORDER BY q.id),
      array_agg(q.video_operation_id ORDER BY q.id),array_agg(q.member_revision ORDER BY q.id),
      array_agg(q.edit_xid ORDER BY q.id)
    INTO r_id,r_kind,r_amount,r_human,r_settled,r_txat,r_ledger,r_video,r_revision,r_edit
  FROM (SELECT * FROM opengeni_private.usage_allowance_pending
    WHERE (workspace_id,id)>=(p_workspace,-9223372036854775808)
      AND (workspace_id,id)<=(p_workspace,9223372036854775807)
      AND data_schema=v_data_schema
      AND (own IS NULL OR id<coalesce((SELECT unseen.id FROM opengeni_private.usage_allowance_pending unseen
        WHERE (unseen.workspace_id,unseen.id)>=(p_workspace,-9223372036854775808)
          AND (unseen.workspace_id,unseen.id)<=(p_workspace,9223372036854775807)
          AND unseen.data_schema=v_data_schema
          AND unseen.edit_xid IS DISTINCT FROM own
        ORDER BY unseen.workspace_id,unseen.id LIMIT 1),9223372036854775807))
    ORDER BY workspace_id,id LIMIT p_limit) q;
  n := coalesce(array_length(r_id,1),0);
  IF n=0 THEN
    IF opened=1 THEN
      DELETE FROM opengeni_private.usage_allowance_capabilities WHERE backend_pid=pg_backend_pid()
        AND transaction_id=pg_current_xact_id_if_assigned() AND data_schema=v_data_schema AND workspace_id=p_workspace;
    END IF;
    RETURN 0;
  END IF;
  SELECT * INTO saved FROM opengeni_private.workspace_usage_allowances WHERE workspace_id=p_workspace;
  cfg := saved.config;
  list_price := usage_allowance_counts_unbilled(p_account,p_workspace,cfg);
  cur_key := saved.active_period_key; cur_start := saved.active_start_at; cur_end := saved.active_end_at;
  SELECT watermark,edit_xid,edit_committed_at INTO wm,f_edit,f_seen
    FROM opengeni_private.usage_allowance_fold_state WHERE workspace_id=p_workspace;
  IF cfg IS NOT NULL THEN
    -- Only the fold, under the lock, changes these until it is done.
    SELECT array_agg(operation_id ORDER BY expires_at NULLS LAST,created_at,operation_id),
        array_agg(remaining ORDER BY expires_at NULLS LAST,created_at,operation_id),
        array_agg(expires_at ORDER BY expires_at NULLS LAST,created_at,operation_id)
      INTO g_op,g_remaining,g_expires
    FROM opengeni_private.workspace_allowance_grants WHERE workspace_id=p_workspace AND remaining>0;
    ng := coalesce(array_length(g_op,1),0);
  END IF;
  g_used := array_fill(0::bigint,ARRAY[ng]);
  k_key := array_fill(NULL::text,ARRAY[n]); k_inc := array_fill(0::bigint,ARRAY[n]);
  k_grant := array_fill(0::bigint,ARRAY[n]); k_alloc := array_fill('[]'::jsonb,ARRAY[n]);
  k_counted := array_fill(false,ARRAY[n]);
  FOR i IN 1..n+1 LOOP
    IF i<=n THEN
      -- A row that did not see the latest edit committed settled before the
      -- edit committed (or the writer's snapshot predates it): it counts no
      -- earlier than the edit's commit, as the trigger counted a debit that
      -- waited for the edit's lock.
      eff := greatest(r_settled[i],wm,CASE WHEN r_edit[i] IS DISTINCT FROM f_edit THEN f_seen END);
      -- A grant with credit left expiring, or a period ending, after h and
      -- by this row: a settlement still open may have settled before it,
      -- and would count after it once this row moved the watermark past it.
      -- Main's writer held the lock until it committed. Stop here.
      IF eff>h AND cfg IS NOT NULL THEN
        lo := greatest(wm,h);
        IF EXISTS (SELECT 1 FROM unnest(g_remaining,g_expires) g(remaining,expires_at)
            WHERE g.remaining>0 AND g.expires_at>lo AND g.expires_at<=eff)
          OR (SELECT period_key FROM usage_allowance_effective_period_from(cur_key,cur_start,cur_end,cfg,lo))
            IS DISTINCT FROM (SELECT period_key FROM usage_allowance_effective_period_from(cur_key,cur_start,
              cur_end,cfg,eff)) THEN
          n := i-1;
        END IF;
      END IF;
    END IF;
    IF i<=n THEN
      wm := eff;
      CONTINUE WHEN r_kind[i]<>'debit' AND NOT list_price;
      SELECT * INTO p FROM usage_allowance_effective_period_from(cur_key,cur_start,cur_end,cfg,eff);
      row_key := p.period_key;
    END IF;
    -- Close a period segment: its grants and its snapshot as its last row
    -- left them, before the next period starts.
    IF seg_open AND (i>n OR row_key IS DISTINCT FROM seg_key) THEN
      UPDATE opengeni_private.workspace_allowance_grants grants SET remaining=grants.remaining-used.amount
        FROM unnest(g_op,g_used) used(operation_id,amount)
        WHERE grants.workspace_id=p_workspace AND grants.operation_id=used.operation_id AND used.amount>0;
      g_used := array_fill(0::bigint,ARRAY[ng]);
      -- With the members the segment's last debit saw, not today's: a
      -- member who left after that debit still counts in its period's
      -- snapshot.
      PERFORM capture_usage_allowance_period_at(p_account,p_workspace,cfg,seg_at,seg_now,r_revision[seg_last]);
      seg_open := false;
    END IF;
    EXIT WHEN i>n;
    IF cfg IS NOT NULL AND (cur_key IS DISTINCT FROM p.period_key OR cur_start IS DISTINCT FROM p.start_at
      OR cur_end IS DISTINCT FROM p.end_at) THEN
      IF cur_key IS DISTINCT FROM p.period_key THEN
        UPDATE opengeni_private.workspace_allowance_periods SET closed_at=coalesce(cur_end,eff)
          WHERE workspace_id=p_workspace AND period_key=cur_key AND closed_at IS NULL;
      END IF;
      UPDATE opengeni_private.workspace_usage_allowances SET active_period_key=p.period_key,
        active_start_at=p.start_at,active_end_at=p.end_at WHERE workspace_id=p_workspace;
      cur_key := p.period_key; cur_start := p.start_at; cur_end := p.end_at;
    END IF;
    IF NOT seg_open THEN
      seg_open := true; seg_key := p.period_key; seg_used := 0; seg_grants := 0;
      SELECT coalesce(c.used,0),coalesce(c.grants_used,0) INTO seg_used,seg_grants
        FROM opengeni_private.workspace_allowance_counters c
        WHERE c.workspace_id=p_workspace AND c.period_key=seg_key AND c.subject_id='';
      seg_used := coalesce(seg_used,0); seg_grants := coalesce(seg_grants,0);
    END IF;
    included := 0; grant_used := 0; allocations := '[]'::jsonb;
    IF cfg IS NOT NULL THEN
      included := least(r_amount[i],greatest(0,(cfg->>'includedCredits')::bigint-(seg_used-seg_grants)));
      pending := r_amount[i]-included;
      FOR j IN 1..ng LOOP
        EXIT WHEN pending=0;
        CONTINUE WHEN g_remaining[j]<=0 OR g_expires[j]<=eff;
        take := least(pending,g_remaining[j]);
        g_remaining[j] := g_remaining[j]-take;
        g_used[j] := g_used[j]+take;
        IF r_video[i] IS NOT NULL THEN
          allocations := allocations||jsonb_build_array(jsonb_build_object('operationId',g_op[j],'credits',take));
        END IF;
        grant_used := grant_used+take;
        pending := pending-take;
      END LOOP;
    END IF;
    seg_used := seg_used+r_amount[i]; seg_grants := seg_grants+grant_used;
    seg_at := eff; seg_now := r_txat[i]; seg_last := i;
    k_key[i] := seg_key; k_inc[i] := included; k_grant[i] := grant_used; k_alloc[i] := allocations;
    k_counted[i] := true; any_counted := true;
  END LOOP;
  IF any_counted THEN
    INSERT INTO opengeni_private.workspace_allowance_counters
      (workspace_id,account_id,period_key,subject_id,used,included_used,grants_used)
    SELECT p_workspace,p_account,u.period_key,'',sum(u.amount),sum(u.included),sum(u.grants)
      FROM unnest(k_key,r_amount,k_inc,k_grant,k_counted) u(period_key,amount,included,grants,counted)
      WHERE u.counted GROUP BY u.period_key
    ON CONFLICT (workspace_id,period_key,subject_id) DO UPDATE SET
      used=opengeni_private.workspace_allowance_counters.used+excluded.used,
      included_used=opengeni_private.workspace_allowance_counters.included_used+excluded.included_used,
      grants_used=opengeni_private.workspace_allowance_counters.grants_used+excluded.grants_used;
    INSERT INTO opengeni_private.workspace_allowance_counters (workspace_id,account_id,period_key,subject_id,used)
    SELECT p_workspace,p_account,u.period_key,u.human,sum(u.amount)
      FROM unnest(k_key,r_human,r_amount,k_counted) u(period_key,human,amount,counted)
      WHERE u.counted AND u.human IS NOT NULL GROUP BY u.period_key,u.human
    ON CONFLICT (workspace_id,period_key,subject_id) DO UPDATE SET
      used=opengeni_private.workspace_allowance_counters.used+excluded.used;
    -- A debit deleted before its fold took its allocation with it.
    INSERT INTO opengeni_private.workspace_video_allowance_allocations
      (ledger_id,account_id,workspace_id,operation_id,period_key,human_subject_id,
        amount,included_used,grants_used,grant_allocations)
    SELECT u.ledger_id,p_account,p_workspace,u.operation_id,u.period_key,u.human,
        u.amount,u.included,u.grants,u.allocations
      FROM unnest(r_ledger,r_video,k_key,r_human,r_amount,k_inc,k_grant,k_alloc,k_counted)
        u(ledger_id,operation_id,period_key,human,amount,included,grants,allocations,counted)
      WHERE u.counted AND u.ledger_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM credit_ledger_entries l WHERE l.id=u.ledger_id)
      ORDER BY u.ledger_id;
    UPDATE opengeni_private.workspace_usage_allowances SET maintenance_next_at=least(maintenance_next_at,clock_timestamp())
      WHERE workspace_id=p_workspace;
  END IF;
  PERFORM usage_allowance_fold_mark(p_account,p_workspace,wm);
  -- Any fold that applies rows (background, edit, refund, maintenance)
  -- clears a failure recorded by an earlier background fold.
  UPDATE opengeni_private.usage_allowance_fold_state SET fold_error=NULL,fold_failed_at=NULL
    WHERE workspace_id=p_workspace AND fold_error IS NOT NULL AND n>0;
  DELETE FROM opengeni_private.usage_allowance_pending WHERE id=ANY(r_id[1:n]);
  PERFORM usage_allowance_prune_rosters(p_account,p_workspace);
  IF opened=1 THEN
    DELETE FROM opengeni_private.usage_allowance_capabilities WHERE backend_pid=pg_backend_pid()
      AND transaction_id=pg_current_xact_id_if_assigned() AND data_schema=v_data_schema AND workspace_id=p_workspace;
  END IF;
  RETURN n;
END $body$
$create$, data_schema);

  -- Same signature. Appends the debit instead of counting it. Fired on the
  -- fold state (usage_allowance_edit_committed), it stamps the commit of the
  -- edit this transaction made instead.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION count_workspace_allowance_debit() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $body$
DECLARE
  human text; candidate text; amount bigint;
  attribution jsonb; billing_workspace uuid; video boolean;
  opened integer; v_member_revision bigint;
BEGIN
  IF TG_TABLE_SCHEMA='opengeni_private' AND TG_TABLE_NAME='usage_allowance_fold_state' THEN
    UPDATE opengeni_private.usage_allowance_fold_state SET edit_committed_at=clock_timestamp()
      WHERE workspace_id=NEW.workspace_id AND edit_xid=pg_current_xact_id() AND edit_committed_at IS NULL;
    RETURN NULL;
  END IF;
  IF TG_TABLE_SCHEMA='opengeni_private' AND TG_TABLE_NAME='usage_allowance_membership_changes' THEN
    INSERT INTO opengeni_private.usage_allowance_roster_signals (data_schema,account_id)
      VALUES (NEW.data_schema,NEW.account_id);
    RETURN NULL;
  END IF;
  amount := -NEW.amount_micros;
  IF NEW.workspace_id IS NULL OR NEW.amount_micros >= 0 THEN RETURN NULL; END IF;
  PERFORM 1 FROM workspaces WHERE id=NEW.workspace_id AND account_id=NEW.account_id FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'allowance debit workspace mismatch' USING ERRCODE='23503'; END IF;
  -- Open until commit, before the settlement clock is read: a fold never
  -- moves the watermark past a boundary this row may settle before
  -- (usage_allowance_settlement_horizon). Shared, and never taken
  -- exclusively, so it never waits.
  PERFORM pg_advisory_xact_lock_shared(hashtext('usage-allowance-open:'||NEW.workspace_id::text),
    floor(extract(epoch FROM now())-1577836800)::integer);
  -- The capability only lets this definer read the attribution receipts.
  INSERT INTO opengeni_private.usage_allowance_capabilities VALUES
    (pg_backend_pid(),pg_current_xact_id(),TG_TABLE_SCHEMA,NEW.account_id,NEW.workspace_id)
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS opened = ROW_COUNT;
  -- Exact source receipts take precedence over caller metadata. to_jsonb
  -- allows 0547 to coexist with old writers until 0548 adds the immutable
  -- attribution column; absent legacy receipts remain workspace-only.
  IF NEW.source_type='voice_transcription' THEN
    SELECT receipt.attribution INTO attribution FROM opengeni_private.usage_allowance_attribution_receipts receipt
    WHERE receipt.account_id=NEW.account_id AND receipt.workspace_id=NEW.workspace_id
      AND receipt.source_kind='voice_transcription' AND receipt.source_id=NEW.source_id
      AND receipt.idempotency_key='voice.transcription_cost:'||NEW.source_id
      AND receipt.quantity=amount AND NEW.type='voice_transcription_debit';
    attribution:=coalesce(attribution,'{"kind":"unknown"}'::jsonb);
  ELSIF NEW.source_type='voice_realtime' THEN
    SELECT receipt.attribution INTO attribution FROM opengeni_private.usage_allowance_attribution_receipts receipt
    WHERE receipt.account_id=NEW.account_id AND receipt.workspace_id=NEW.workspace_id
      AND receipt.source_kind='voice_realtime' AND receipt.source_id=NEW.source_id
      AND receipt.idempotency_key='voice.realtime_cost:'||NEW.source_id
      AND receipt.quantity=amount AND NEW.type='voice_realtime_debit';
    attribution:=coalesce(attribution,'{"kind":"unknown"}'::jsonb);
  ELSIF NEW.source_type='knowledge_query' THEN
    SELECT receipt.attribution INTO attribution FROM opengeni_private.usage_allowance_attribution_receipts receipt
    WHERE receipt.account_id=NEW.account_id AND receipt.workspace_id=NEW.workspace_id
      AND receipt.source_kind='knowledge_query' AND receipt.source_id=NEW.source_id
      AND receipt.idempotency_key='knowledge.query_cost:'||NEW.source_id
      AND receipt.quantity=amount;
    attribution:=coalesce(attribution,'{"kind":"unknown"}'::jsonb);
  ELSIF NEW.source_type='scheduled_task_run' THEN
    SELECT receipt.attribution INTO attribution FROM opengeni_private.usage_allowance_attribution_receipts receipt
      WHERE receipt.account_id=NEW.account_id AND receipt.workspace_id=NEW.workspace_id
        AND receipt.source_kind='schedule' AND receipt.source_id=NEW.source_id;
    attribution:=coalesce(attribution,'{"kind":"unknown"}'::jsonb);
  ELSIF NEW.source_type='knowledge_revision' AND NEW.source_id ~* '^[0-9a-f-]{36}$' THEN
    SELECT to_jsonb(j)->'billing_attribution',
      CASE WHEN e.scope='personal' THEN coalesce(
        (SELECT om.personal_workspace_id FROM organization_memberships om
          WHERE om.account_id=e.account_id AND om.subject_id=e.scope_subject_id AND om.status='active'),
        e.origin_workspace_id) ELSE e.origin_workspace_id END
      INTO attribution,billing_workspace
    FROM knowledge_index_jobs j JOIN knowledge_entries e
      ON e.id=j.entry_id AND e.account_id=j.account_id
    WHERE j.account_id=NEW.account_id AND j.revision_id=NEW.source_id::uuid;
    IF billing_workspace IS DISTINCT FROM NEW.workspace_id THEN attribution:=NULL; END IF;
  ELSIF NEW.source_type='sandbox_lease' AND split_part(NEW.source_id,':',1) ~* '^[0-9a-f-]{36}$'
    AND split_part(NEW.source_id,':',2) ~ '^[0-9]+$' THEN
    SELECT lease.resume_state#>'{opengeniWarmBilling,attribution}' INTO attribution
    FROM sandbox_leases lease WHERE lease.account_id=NEW.account_id AND lease.workspace_id=NEW.workspace_id
      AND lease.sandbox_group_id=split_part(NEW.source_id,':',1)::uuid
      AND lease.lease_epoch=split_part(NEW.source_id,':',2)::integer;
  END IF;
  -- Verified source receipts freeze the causal human alongside the turn.
  -- Personal Knowledge can outlive/rebind away from the turn's workspace;
  -- its retained receipt remains authoritative without widening turn reads.
  IF attribution->>'kind' IN ('human','turn') THEN human:=attribution->>'initiatingHumanSubjectId'; END IF;
  candidate := CASE WHEN attribution IS NOT NULL THEN NULL
    WHEN NEW.source_type IN ('session_turn','model_response')
    THEN CASE WHEN split_part(NEW.source_id,':',1) ~*
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN split_part(NEW.source_id,':',1) ELSE NEW.metadata->>'turnId' END
    ELSE NEW.metadata->>'turnId' END;
  IF human IS NULL AND candidate ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT receipt.attribution->>'initiatingHumanSubjectId' INTO human
    FROM opengeni_private.usage_allowance_attribution_receipts receipt
      WHERE receipt.source_kind='turn' AND receipt.source_id=candidate::uuid::text
        AND receipt.workspace_id=NEW.workspace_id AND receipt.account_id=NEW.account_id;
  END IF;
  video := NEW.type='video_generation_debit' AND NEW.source_type='video_generation_operation'
    AND NEW.source_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND NEW.idempotency_key='credit:video_generation_debit:'||NEW.source_id;
  -- The account's membership revision, and the workspace's members at that
  -- revision when no roster of it is stored yet, read in one statement.
  -- After a membership change the first debit stores one roster; later
  -- debits find it and record only the revision.
  WITH live AS (SELECT coalesce((SELECT c.revision FROM opengeni_private.usage_allowance_membership_changes c
      WHERE c.data_schema=TG_TABLE_SCHEMA AND c.account_id=NEW.account_id),0) AS revision),
  stored AS (INSERT INTO opengeni_private.usage_allowance_rosters (data_schema,workspace_id,account_id,revision,members)
    SELECT TG_TABLE_SCHEMA,NEW.workspace_id,NEW.account_id,live.revision,coalesce((SELECT array_agg(m.subject_id ORDER BY m.subject_id)
        FROM usage_allowance_members(NEW.account_id,NEW.workspace_id) m),'{}'::text[])
    FROM live WHERE NOT EXISTS (SELECT 1 FROM opengeni_private.usage_allowance_rosters r
      WHERE r.workspace_id=NEW.workspace_id AND r.revision=live.revision AND r.data_schema=TG_TABLE_SCHEMA))
  SELECT live.revision INTO v_member_revision FROM live;
  -- Settlement time, not caller-supplied occurred_at, decides pool expiry and
  -- period. Late settlements cannot spend an already expired historical pool.
  -- The latest edit this snapshot sees committed: the fold counts the row
  -- no earlier than the commit of a later one (fold_usage_allowance_pending).
  INSERT INTO opengeni_private.usage_allowance_pending
    (data_schema,account_id,workspace_id,kind,amount,human_subject_id,settled_at,transaction_at,
      ledger_id,video_operation_id,member_revision,edit_xid)
  VALUES (TG_TABLE_SCHEMA,NEW.account_id,NEW.workspace_id,'debit',amount,human,clock_timestamp(),now(),
    CASE WHEN video THEN NEW.id END,CASE WHEN video THEN NEW.source_id::uuid END,v_member_revision,
    (SELECT state.edit_xid FROM opengeni_private.usage_allowance_fold_state state
      WHERE state.workspace_id=NEW.workspace_id));
  IF opened=1 THEN
    DELETE FROM opengeni_private.usage_allowance_capabilities WHERE backend_pid=pg_backend_pid()
      AND transaction_id=pg_current_xact_id_if_assigned() AND data_schema=TG_TABLE_SCHEMA AND workspace_id=NEW.workspace_id;
  END IF;
  RETURN NULL;
END $body$
$create$, data_schema);

  -- Same signature. Appends usage the policy prices at list price.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION count_unbilled_allowance_usage(p_account_id uuid, p_workspace_id uuid, p_human text,
    p_amount bigint, p_data_schema text)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
DECLARE opened integer; v_member_revision bigint;
BEGIN
  IF p_workspace_id IS NULL OR coalesce(p_amount,0) <= 0 THEN RETURN; END IF;
  PERFORM 1 FROM workspaces WHERE id=p_workspace_id AND account_id=p_account_id FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'allowance debit workspace mismatch' USING ERRCODE='23503'; END IF;
  -- Open until commit, as for a debit (count_workspace_allowance_debit).
  PERFORM pg_advisory_xact_lock_shared(hashtext('usage-allowance-open:'||p_workspace_id::text),
    floor(extract(epoch FROM now())-1577836800)::integer);
  INSERT INTO opengeni_private.usage_allowance_capabilities VALUES
    (pg_backend_pid(),pg_current_xact_id(),p_data_schema,p_account_id,p_workspace_id)
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS opened = ROW_COUNT;
  -- Queued whatever the policy in this snapshot says: an edit that turns
  -- list-price accounting on may commit before this row does, and the
  -- trigger used to wait for it and read the edited policy. The fold (and
  -- a read) counts the row only if the policy it applies it under prices
  -- unbilled usage.
  -- The roster, as for a debit (count_workspace_allowance_debit).
  WITH live AS (SELECT coalesce((SELECT c.revision FROM opengeni_private.usage_allowance_membership_changes c
      WHERE c.data_schema=p_data_schema AND c.account_id=p_account_id),0) AS revision),
  stored AS (INSERT INTO opengeni_private.usage_allowance_rosters (data_schema,workspace_id,account_id,revision,members)
    SELECT p_data_schema,p_workspace_id,p_account_id,live.revision,coalesce((SELECT array_agg(m.subject_id ORDER BY m.subject_id)
        FROM usage_allowance_members(p_account_id,p_workspace_id) m),'{}'::text[])
    FROM live WHERE NOT EXISTS (SELECT 1 FROM opengeni_private.usage_allowance_rosters r
      WHERE r.workspace_id=p_workspace_id AND r.revision=live.revision AND r.data_schema=p_data_schema))
  SELECT live.revision INTO v_member_revision FROM live;
  INSERT INTO opengeni_private.usage_allowance_pending
    (data_schema,account_id,workspace_id,kind,amount,human_subject_id,settled_at,transaction_at,member_revision,
      edit_xid)
  VALUES (p_data_schema,p_account_id,p_workspace_id,'unbilled',p_amount,p_human,clock_timestamp(),now(),
    v_member_revision,(SELECT state.edit_xid FROM opengeni_private.usage_allowance_fold_state state
      WHERE state.workspace_id=p_workspace_id));
  IF opened=1 THEN
    DELETE FROM opengeni_private.usage_allowance_capabilities WHERE backend_pid=pg_backend_pid()
      AND transaction_id=pg_current_xact_id_if_assigned() AND data_schema=p_data_schema AND workspace_id=p_workspace_id;
  END IF;
END $body$
$create$, data_schema);

  -- usage/check against the counters plus the unfolded rows, in one
  -- snapshot and without a lock. When the closed form is not provably what a
  -- fold would give (the rows reach back into another period, or a grant
  -- with credit left expired since the oldest of them), the read runs the
  -- fold's loop in memory instead. A read of an earlier period is affected
  -- only when the rows reach back before the current window; it then replays
  -- the fold's captures too (the period's window, grants and members) and
  -- reads the period as the fold would leave it. It never locks or writes.
  -- The caller has opened the workspace's capability.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION usage_allowance_read(p_input jsonb, a uuid, w uuid)
  RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
  AS $body$
DECLARE
  action text := p_input->>'action';
  subject text := p_input->>'subjectId';
  prior opengeni_private.workspace_usage_allowances%%ROWTYPE;
  read_config jsonb; historical opengeni_private.workspace_allowance_periods%%ROWTYPE;
  historical_read boolean := false;
  read_at timestamptz := clock_timestamp();
  as_of timestamptz := read_at;
  period_row record; now_period record; first_period record;
  v_data_schema text := (SELECT n.nspname FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE t.oid='workspaces'::regclass);
  list_price boolean;
  tail_first timestamptz; tail_total bigint; tail_from timestamptz; tail boolean := false;
  base_used bigint; base_grants bigint; tail_included bigint := 0; tail_grants bigint := 0; valid_grants bigint;
  simulate boolean := false; s_row record; j integer; s_ng integer := 0;
  s_cur_key text; s_cur_start timestamptz; s_cur_end timestamptz; s_key text; s_start timestamptz;
  s_end timestamptz; s_wm timestamptz; s_eff timestamptz; s_seg_key text; s_seg_open boolean := false;
  s_seg_used bigint; s_seg_grants bigint; s_used bigint := 0; s_included bigint := 0; s_grants bigint := 0;
  s_inc bigint; s_grant bigint; s_pending bigint; s_take bigint; s_members jsonb := '{}'::jsonb;
  s_g_remaining bigint[]; s_g_expires timestamptz[]; s_grants_remaining bigint;
  s_edit xid8; s_seen timestamptz;
  spans boolean := false;
  -- The segment being replayed as the fold closes it (capture_usage_allowance_period_at).
  s_seg_at timestamptz; s_seg_txat timestamptz; s_seg_revision bigint;
  s_seg_cur_key text; s_seg_cur_start timestamptz; s_seg_cur_end timestamptz;
  s_live_revision bigint; s_roster_key text; s_roster_revision bigint;
  s_window record; s_stored opengeni_private.workspace_allowance_periods%%ROWTYPE; s_found boolean;
  s_how text; s_given text[];
  -- The requested earlier period as the fold would leave it.
  h_replayed boolean := false;
  result jsonb;
BEGIN
  SELECT * INTO prior FROM opengeni_private.workspace_usage_allowances WHERE workspace_id = w AND account_id = a;
  list_price := usage_allowance_counts_unbilled(a,w,prior.config);
  SELECT min(q.settled_at),coalesce(sum(q.amount),0) INTO tail_first,tail_total
    FROM opengeni_private.usage_allowance_pending q
    WHERE q.workspace_id=w AND q.data_schema=v_data_schema AND (q.kind='debit' OR list_price);
  SELECT * INTO now_period FROM usage_allowance_effective_period(w,prior.config,read_at);
  IF tail_total>0 THEN
    tail_from := greatest(tail_first,(SELECT state.watermark FROM opengeni_private.usage_allowance_fold_state state
      WHERE state.workspace_id=w));
    SELECT * INTO first_period FROM usage_allowance_effective_period(w,prior.config,tail_from);
    spans := first_period.period_key IS DISTINCT FROM now_period.period_key
      OR first_period.start_at IS DISTINCT FROM now_period.start_at
      OR first_period.end_at IS DISTINCT FROM now_period.end_at;
    IF spans OR (prior.config IS NOT NULL AND EXISTS (SELECT 1 FROM opengeni_private.workspace_allowance_grants g
        WHERE g.workspace_id=w AND g.remaining>0 AND g.expires_at>tail_from AND g.expires_at<=read_at)) THEN
      simulate := true;
    ELSE
      tail := true;
    END IF;
  END IF;
  read_config:=prior.config;
  historical_read:=coalesce(p_input->>'period','current')<>'current' AND
    p_input->>'period' IS DISTINCT FROM now_period.period_key;
  -- Rows that all fall in the current window (a grant expiry alone) leave
  -- every earlier period as it is stored.
  IF historical_read THEN
    simulate := simulate AND spans;
  END IF;
  IF coalesce(p_input->>'period','current') <> 'current' THEN
    IF p_input->>'period' !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
      RAISE EXCEPTION 'invalid allowance period' USING ERRCODE = '22023';
    END IF;
    IF historical_read THEN
      as_of := ((p_input->>'period') || '-01')::timestamp AT TIME ZONE 'UTC'
        + make_interval(days => least(coalesce((prior.config->>'anchorDay')::integer,1),
          extract(day FROM ((p_input->>'period') || '-01')::timestamp + interval '1 month - 1 day')::integer) - 1);
    END IF;
  END IF;
  SELECT * INTO period_row FROM usage_allowance_effective_period(w,prior.config, as_of);
  IF historical_read THEN
    -- Unfolded rows all count in the current period.
    tail := false;
    SELECT * INTO historical FROM opengeni_private.workspace_allowance_periods WHERE workspace_id=w
      AND period_key=p_input->>'period';
    read_config:=historical.config;
    IF FOUND THEN
      period_row.start_at:=historical.start_at; period_row.end_at:=historical.end_at;
      period_row.period_key:=historical.period_key;
    ELSE
      read_config:=NULL;
      -- Missing history is unknown, never the active accounting window.
      -- In particular a current nonrenewing pot must not answer an old
      -- YYYY-MM request with today's counters.
      period_row.period_key:=p_input->>'period';
      period_row.start_at:=NULL;
      period_row.end_at:=NULL;
    END IF;
  END IF;
  IF simulate THEN
    -- What folding the rows would give the current period: the loop of
    -- fold_usage_allowance_pending without its writes, in this read's one
    -- snapshot. It takes no lock and writes nothing, so a check that is
    -- refused and rolled back loses no work and never holds the key the
    -- background fold needs; the next pass folds the rows for real.
    -- A read of an earlier period runs the same loop up to that period and
    -- closes each segment as the fold's capture would (its window, grants
    -- and the members its last row saw), so it too reads what the fold
    -- leaves without folding.
    s_cur_key := prior.active_period_key; s_cur_start := prior.active_start_at; s_cur_end := prior.active_end_at;
    -- The fold's watermark and latest edit with its commit stamp. A
    -- committed edit without one (triggers disabled) committed no later than
    -- now, which the next fold stamps; this transaction's own uncommitted
    -- edit is stamped at its commit, later than now, and a row that did not
    -- see it is folded after that. Either way the row counts no earlier than
    -- now.
    SELECT state.watermark,state.edit_xid,coalesce(state.edit_committed_at,CASE WHEN state.edit_xid IS NOT NULL
        THEN read_at END)
      INTO s_wm,s_edit,s_seen
      FROM opengeni_private.usage_allowance_fold_state state WHERE state.workspace_id=w;
    IF prior.config IS NOT NULL THEN
      SELECT array_agg(g.remaining ORDER BY g.expires_at NULLS LAST,g.created_at,g.operation_id),
          array_agg(g.expires_at ORDER BY g.expires_at NULLS LAST,g.created_at,g.operation_id)
        INTO s_g_remaining,s_g_expires
      FROM opengeni_private.workspace_allowance_grants g WHERE g.workspace_id=w AND g.remaining>0;
      s_ng := coalesce(array_length(s_g_remaining,1),0);
    END IF;
    IF historical_read THEN
      s_live_revision := coalesce((SELECT c.revision FROM opengeni_private.usage_allowance_membership_changes c
        WHERE c.data_schema=v_data_schema AND c.account_id=a),0);
      SELECT state.roster_period_key,state.roster_revision INTO s_roster_key,s_roster_revision
        FROM opengeni_private.usage_allowance_fold_state state WHERE state.workspace_id=w;
    END IF;
    -- The rows in id order, then one marker row that closes the last segment.
    FOR s_row IN SELECT pending.id,pending.kind,pending.amount,pending.human_subject_id,pending.settled_at,
        pending.transaction_at,pending.member_revision,pending.edit_xid,false AS last
      FROM opengeni_private.usage_allowance_pending pending
      WHERE pending.workspace_id=w AND pending.data_schema=v_data_schema
      UNION ALL SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,true
      ORDER BY last,id
    LOOP
      IF NOT s_row.last THEN
        s_eff := greatest(s_row.settled_at,s_wm,CASE WHEN s_row.edit_xid IS DISTINCT FROM s_edit THEN s_seen END);
        s_wm := s_eff;
        CONTINUE WHEN s_row.kind<>'debit' AND NOT list_price;
        -- Inside the current window the period is that window, as the
        -- function would return; only a row past its end needs the call.
        IF s_cur_key IS NOT NULL AND s_cur_end IS NOT NULL AND s_eff<s_cur_end
          AND prior.config->>'period' IS DISTINCT FROM 'none' THEN
          s_key := s_cur_key; s_start := s_cur_start; s_end := s_cur_end;
        ELSE
          SELECT e.period_key,e.start_at,e.end_at INTO s_key,s_start,s_end
            FROM usage_allowance_effective_period_from(s_cur_key,s_cur_start,s_cur_end,prior.config,s_eff) e;
          IF prior.config IS NOT NULL THEN
            s_cur_key := s_key; s_cur_start := s_start; s_cur_end := s_end;
          END IF;
        END IF;
      END IF;
      -- An earlier period's read: close the segment as
      -- capture_usage_allowance_period_at does, without its writes. A closed
      -- snapshot is not rewritten; otherwise the members are the live ones
      -- if the segment's last row saw the live revision, the snapshot's own
      -- if it already holds that revision or a later one, else that
      -- revision's roster, else the snapshot's own, else the live ones.
      IF historical_read AND s_seg_open AND (s_row.last OR s_key IS DISTINCT FROM s_seg_key) THEN
        SELECT e.period_key,e.start_at,e.end_at INTO s_window
          FROM usage_allowance_effective_period_from(s_seg_cur_key,s_seg_cur_start,s_seg_cur_end,
            prior.config,s_seg_at) e;
        SELECT * INTO s_stored FROM opengeni_private.workspace_allowance_periods saved
          WHERE saved.workspace_id=w AND saved.period_key=s_window.period_key;
        s_found := FOUND;
        s_given := (SELECT r.members FROM opengeni_private.usage_allowance_rosters r
          WHERE r.workspace_id=w AND r.revision=s_seg_revision AND r.data_schema=v_data_schema
          ORDER BY r.id DESC LIMIT 1);
        s_how := CASE WHEN s_found AND s_stored.closed_at IS NOT NULL THEN 'closed'
          WHEN s_seg_revision=s_live_revision THEN 'live'
          WHEN s_found AND s_roster_key=s_window.period_key AND s_roster_revision>=s_seg_revision THEN 'keep'
          WHEN s_given IS NOT NULL THEN 'given'
          WHEN s_found THEN 'keep'
          ELSE 'live' END;
        IF s_how IN ('live','given') THEN
          s_roster_key := s_window.period_key;
          s_roster_revision := CASE s_how WHEN 'given' THEN s_seg_revision ELSE s_live_revision END;
        END IF;
        IF s_window.period_key=p_input->>'period' THEN
          h_replayed := true;
          IF s_how<>'closed' THEN
            s_stored.config := prior.config;
            s_stored.start_at := s_window.start_at; s_stored.end_at := s_window.end_at;
            s_stored.updated_at := s_seg_txat;
            -- The grants as the segment's last row left them.
            s_stored.grants_snapshot := CASE WHEN prior.config IS NULL
              THEN coalesce((SELECT jsonb_agg(jsonb_build_object('remaining',g.remaining,'expiresAt',g.expires_at))
                FROM opengeni_private.workspace_allowance_grants g WHERE g.workspace_id=w AND g.remaining>0),'[]'::jsonb)
              ELSE coalesce((SELECT jsonb_agg(jsonb_build_object('remaining',g.remaining,'expiresAt',g.expires_at))
                FROM unnest(s_g_remaining,s_g_expires) g(remaining,expires_at) WHERE g.remaining>0),'[]'::jsonb) END;
            IF s_how<>'keep' THEN
              s_stored.member_count := CASE s_how WHEN 'given' THEN cardinality(s_given)
                ELSE (SELECT count(*) FROM usage_allowance_members(a,w)) END;
              s_stored.member_rules := coalesce((SELECT jsonb_object_agg(m.subject_id,
                  jsonb_build_object('rule',rules.rule,'version',coalesce(rules.version,0)))
                FROM (SELECT unnest(s_given) AS subject_id WHERE s_how='given'
                  UNION ALL SELECT live_members.subject_id FROM usage_allowance_members(a,w) live_members
                    WHERE s_how='live') m
                LEFT JOIN opengeni_private.workspace_member_allowances rules
                  ON rules.workspace_id=w AND rules.subject_id=m.subject_id),'{}'::jsonb);
            END IF;
          END IF;
        END IF;
        s_seg_open := false;
      END IF;
      EXIT WHEN s_row.last OR h_replayed;
      IF NOT s_seg_open OR s_key IS DISTINCT FROM s_seg_key THEN
        s_seg_open := true; s_seg_key := s_key;
        SELECT coalesce(c.used,0),coalesce(c.grants_used,0) INTO s_seg_used,s_seg_grants
          FROM opengeni_private.workspace_allowance_counters c
          WHERE c.workspace_id=w AND c.period_key=s_seg_key AND c.subject_id='';
        s_seg_used := coalesce(s_seg_used,0); s_seg_grants := coalesce(s_seg_grants,0);
        s_used := 0; s_included := 0; s_grants := 0; s_members := '{}'::jsonb;
      END IF;
      s_inc := 0; s_grant := 0;
      IF prior.config IS NOT NULL THEN
        s_inc := least(s_row.amount,greatest(0,(prior.config->>'includedCredits')::bigint-(s_seg_used-s_seg_grants)));
        s_pending := s_row.amount-s_inc;
        FOR j IN 1..s_ng LOOP
          EXIT WHEN s_pending=0;
          CONTINUE WHEN s_g_remaining[j]<=0 OR s_g_expires[j]<=s_eff;
          s_take := least(s_pending,s_g_remaining[j]);
          s_g_remaining[j] := s_g_remaining[j]-s_take;
          s_grant := s_grant+s_take;
          s_pending := s_pending-s_take;
        END LOOP;
      END IF;
      s_seg_used := s_seg_used+s_row.amount; s_seg_grants := s_seg_grants+s_grant;
      s_used := s_used+s_row.amount; s_included := s_included+s_inc; s_grants := s_grants+s_grant;
      s_seg_at := s_eff; s_seg_txat := s_row.transaction_at; s_seg_revision := s_row.member_revision;
      s_seg_cur_key := s_cur_key; s_seg_cur_start := s_cur_start; s_seg_cur_end := s_cur_end;
      IF s_row.human_subject_id IS NOT NULL THEN
        s_members := s_members||jsonb_build_object(s_row.human_subject_id,
          coalesce((s_members->>s_row.human_subject_id)::bigint,0)+s_row.amount);
      END IF;
    END LOOP;
    IF historical_read THEN
      -- The requested period with the deltas of its segment, as the fold
      -- leaves it; a period no row falls in stays as it is stored.
      IF h_replayed THEN
        historical := s_stored; read_config := s_stored.config;
        period_row.period_key := p_input->>'period';
        period_row.start_at := s_stored.start_at; period_row.end_at := s_stored.end_at;
        tail := true; tail_total := s_used; tail_included := s_included; tail_grants := s_grants;
      ELSE
        s_members := '{}'::jsonb;
      END IF;
    ELSE
      -- The current window as the fold would leave it; the rows' deltas count
      -- only if the last of them fell in it.
      SELECT e.period_key,e.start_at,e.end_at INTO period_row
        FROM usage_allowance_effective_period_from(s_cur_key,s_cur_start,s_cur_end,prior.config,read_at) e;
      IF period_row.period_key IS DISTINCT FROM s_seg_key THEN
        s_used := 0; s_included := 0; s_grants := 0; s_members := '{}'::jsonb;
      END IF;
      tail := true; tail_total := s_used; tail_included := s_included; tail_grants := s_grants;
      SELECT coalesce(sum(g.remaining),0) INTO s_grants_remaining FROM unnest(s_g_remaining,s_g_expires) g(remaining,expires_at)
        WHERE g.expires_at IS NULL OR g.expires_at>read_at;
    END IF;
  ELSIF tail AND prior.config IS NOT NULL THEN
    -- The fold's split of the rows, summed: included credits first, then the
    -- grants valid throughout (checked above) in any order.
    SELECT c.used,c.grants_used INTO base_used,base_grants FROM opengeni_private.workspace_allowance_counters c
      WHERE c.workspace_id=w AND c.period_key=period_row.period_key AND c.subject_id='';
    tail_included := least(tail_total,greatest(0,(prior.config->>'includedCredits')::bigint
      -(coalesce(base_used,0)-coalesce(base_grants,0))));
    SELECT coalesce(sum(g.remaining),0) INTO valid_grants FROM opengeni_private.workspace_allowance_grants g
      WHERE g.workspace_id=w AND g.remaining>0 AND (g.expires_at IS NULL OR g.expires_at>read_at);
    tail_grants := least(tail_total-tail_included,valid_grants);
  END IF;
  SELECT jsonb_build_object(
    'config', read_config, 'period', jsonb_build_object('start',period_row.start_at,'end',period_row.end_at),
    'used', coalesce((SELECT used FROM opengeni_private.workspace_allowance_counters WHERE workspace_id=w AND period_key=period_row.period_key AND subject_id=''),0)
      +CASE WHEN tail THEN tail_total ELSE 0 END,
    'includedUsed', coalesce((SELECT included_used FROM opengeni_private.workspace_allowance_counters WHERE workspace_id=w AND period_key=period_row.period_key AND subject_id=''),0)
      +tail_included,
    'grantsUsed', coalesce((SELECT grants_used FROM opengeni_private.workspace_allowance_counters WHERE workspace_id=w AND period_key=period_row.period_key AND subject_id=''),0)
      +tail_grants,
    'grantsRemaining', CASE WHEN historical_read THEN coalesce((SELECT sum((g->>'remaining')::bigint)
      FROM jsonb_array_elements(historical.grants_snapshot) g WHERE g->>'expiresAt' IS NULL
        OR (g->>'expiresAt')::timestamptz>coalesce(historical.end_at,historical.updated_at)),0)
      WHEN simulate AND prior.config IS NOT NULL THEN s_grants_remaining
      ELSE coalesce((SELECT sum(remaining) FROM opengeni_private.workspace_allowance_grants WHERE workspace_id=w AND (expires_at IS NULL OR expires_at > read_at)),0)
        -tail_grants END,
    'memberCount', CASE WHEN historical_read THEN coalesce(historical.member_count,0)
      ELSE (SELECT count(*) FROM usage_allowance_members(a,w)) END,
    'members', coalesce((SELECT jsonb_agg(row_data ORDER BY row_data->>'subjectId') FROM (
      SELECT jsonb_build_object('subjectId', subjects.subject_id,
        'rule', CASE WHEN historical_read THEN historical.member_rules#>ARRAY[subjects.subject_id,'rule'] ELSE rules.rule END,
        'version', CASE WHEN historical_read THEN coalesce((historical.member_rules#>>ARRAY[subjects.subject_id,'version'])::bigint,0)
          ELSE coalesce(rules.version,0) END, 'used',coalesce(counter.used,0)+coalesce(unfolded.used,0),
        'externalIdentity', CASE WHEN action='check' THEN NULL ELSE (SELECT jsonb_build_object('source',e.source,'externalId',e.external_id)
          FROM external_identities e WHERE e.account_id=a AND e.subject_id=subjects.subject_id) END) row_data
      FROM (
        SELECT eligible.subject_id FROM usage_allowance_members(a,w) eligible WHERE action<>'check' AND NOT historical_read
        UNION SELECT subject WHERE subject IS NOT NULL AND EXISTS (
          SELECT 1 FROM usage_allowance_members(a,w) eligible WHERE eligible.subject_id=subject)
        UNION SELECT jsonb_object_keys(CASE WHEN jsonb_typeof(historical.member_rules)='object'
          THEN historical.member_rules ELSE '{}'::jsonb END) WHERE historical_read AND action<>'check'
        UNION SELECT subject_id FROM opengeni_private.workspace_allowance_counters WHERE workspace_id=w
          AND period_key=period_row.period_key AND subject_id<>'' AND historical_read AND action<>'check'
        -- The counters the fold would add to the requested earlier period.
        UNION SELECT jsonb_object_keys(s_members) WHERE historical_read AND action<>'check'
      ) subjects
      LEFT JOIN opengeni_private.workspace_member_allowances rules ON rules.workspace_id=w AND rules.subject_id=subjects.subject_id
      LEFT JOIN opengeni_private.workspace_allowance_counters counter ON counter.workspace_id=w AND counter.period_key=period_row.period_key AND counter.subject_id=subjects.subject_id
      LEFT JOIN (SELECT q.human_subject_id,sum(q.amount)::bigint AS used FROM opengeni_private.usage_allowance_pending q
        WHERE tail AND NOT simulate AND q.workspace_id=w AND q.data_schema=v_data_schema
          AND (q.kind='debit' OR list_price) AND q.human_subject_id IS NOT NULL GROUP BY q.human_subject_id
        UNION ALL SELECT simulated.key,simulated.value::bigint FROM jsonb_each_text(s_members) simulated
          WHERE simulate) unfolded
        ON unfolded.human_subject_id=subjects.subject_id
      WHERE (subject IS NULL OR subjects.subject_id=subject)
        AND (p_input->>'cursor' IS NULL OR subjects.subject_id > p_input->>'cursor')
      ORDER BY subjects.subject_id LIMIT least(greatest(coalesce((p_input->>'limit')::integer,100),1),500)+1
    ) page), '[]'::jsonb)
  ) INTO result;
  RETURN result;
END $body$
$create$, data_schema);
END
$install$;

-- Stamps an allowance edit's commit: when the edit's transaction starts to
-- commit, so the stamp commits, and becomes visible, with the edit. Later
-- events for the same edit find it stamped and do nothing. It runs the
-- debit trigger's function, which stamps when fired on the fold state: a
-- new SECURITY DEFINER trigger function would be a routine the previous
-- release's readiness check does not know, and it rejects those.
CREATE CONSTRAINT TRIGGER usage_allowance_edit_committed
  AFTER UPDATE ON opengeni_private.usage_allowance_fold_state
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.edit_xid IS NOT NULL AND NEW.edit_committed_at IS NULL)
  EXECUTE FUNCTION count_workspace_allowance_debit();

-- Signals maintenance's roster sweep (usage_allowance_roster_signals) for
-- every membership revision change, whichever release's writer made it.
-- The same function as above, for the same reason.
CREATE TRIGGER usage_allowance_roster_signal
  AFTER INSERT OR UPDATE OF revision ON opengeni_private.usage_allowance_membership_changes
  FOR EACH ROW
  EXECUTE FUNCTION count_workspace_allowance_debit();
REVOKE ALL ON FUNCTION usage_allowance_effective_period_from(text, timestamp with time zone, timestamp with time zone, jsonb, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION usage_allowance_counts_unbilled(uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION usage_allowance_effective_period(uuid, jsonb, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION capture_usage_allowance_period_at(uuid, uuid, jsonb, timestamp with time zone, timestamp with time zone, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION capture_usage_allowance_period(uuid, uuid, jsonb, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION usage_allowance_fold_mark(uuid, uuid, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION usage_allowance_prune_rosters(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION usage_allowance_settlement_horizon(uuid, interval) FROM PUBLIC;
REVOKE ALL ON FUNCTION usage_allowance_boundary_between(uuid, timestamp with time zone, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION fold_usage_allowance_pending(uuid, uuid, integer, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION count_workspace_allowance_debit() FROM PUBLIC;
REVOKE ALL ON FUNCTION count_unbilled_allowance_usage(uuid, uuid, text, bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION usage_allowance_read(jsonb, uuid, uuid) FROM PUBLIC;

DO $install$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION usage_allowance_command(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
AS $body$
DECLARE
  a uuid := (p_input->>'accountId')::uuid;
  w uuid := (p_input->>'workspaceId')::uuid;
  action text := p_input->>'action';
  subject text := p_input->>'subjectId';
  expected bigint := (p_input->>'expectedVersion')::bigint;
  prior opengeni_private.workspace_usage_allowances%%ROWTYPE;
  member_prior opengeni_private.workspace_member_allowances%%ROWTYPE;
  grant_prior opengeni_private.workspace_allowance_grants%%ROWTYPE;
  clear_prior opengeni_private.workspace_allowance_clear_receipts%%ROWTYPE;
  clear_request jsonb;
  v bigint;
  opened integer;
  result jsonb;
  period_row record;
  as_of timestamptz := clock_timestamp();
  read_config jsonb; historical opengeni_private.workspace_allowance_periods%%ROWTYPE;
  historical_read boolean:=false;
  v_data_schema text := (SELECT n.nspname FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE t.oid='workspaces'::regclass);
BEGIN
  IF opengeni_private.workspace_rls_visible(a, w) IS DISTINCT FROM true OR a IS NULL OR w IS NULL THEN
    RAISE EXCEPTION 'allowance workspace scope denied' USING ERRCODE = '42501';
  END IF;
  IF action IN ('set','clear','member','grant') THEN
    -- Shared, as 1962 made it: the new binary already holds this key shared,
    -- and a shared hold must never be upgraded.
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('organization-membership:'||a::text,0));
    IF p_input->>'actorType' NOT IN ('subject','human_session','api_key')
      OR p_input->>'actorSubjectId' IS DISTINCT FROM opengeni_private.current_subject_id() THEN
      RAISE EXCEPTION 'allowance actor scope denied' USING ERRCODE='42501';
    END IF;
    IF (action<>'member' OR p_input->>'actorSubjectId' LIKE 'api_key:%%') AND NOT
      (p_input->>'actorSubjectId'='dev' AND p_input->>'actorType' IN ('subject','human_session')
        AND EXISTS (SELECT 1 FROM managed_accounts local_account WHERE local_account.id=a
          AND local_account.external_source='opengeni:local' AND local_account.external_id='default')) THEN
      PERFORM opengeni_private.assert_organization_administrator(a,p_input->>'actorSubjectId');
      IF p_input->>'actorSubjectId' LIKE 'api_key:%%' AND NOT EXISTS (
        SELECT 1 FROM api_keys k WHERE k.account_id=a AND 'api_key:'||k.id::text=p_input->>'actorSubjectId'
          AND k.credential_kind='organization' AND k.workspace_id IS NULL AND k.revoked_at IS NULL
          AND (k.expires_at IS NULL OR k.expires_at>clock_timestamp())
          AND k.permissions ? 'workspace:admin' AND k.permissions ? 'api_keys:manage'
      ) THEN RAISE EXCEPTION 'full organization key required' USING ERRCODE='42501'; END IF;
    END IF;
  END IF;
  -- Preserve the canonical workspace-prefix order before the FK pins taken
  -- by counter/policy inserts. Otherwise a workspace writer waiting for this
  -- fence can deadlock with a policy writer waiting for its workspace pin.
  IF action IN ('get','state') THEN
    PERFORM 1 FROM workspaces WHERE id=w AND account_id=a;
  ELSE
    PERFORM 1 FROM workspaces WHERE id=w AND account_id=a FOR KEY SHARE;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'allowance workspace not found' USING ERRCODE='23503'; END IF;
  -- One fence shared by policy mutations, folds, refunds and maintenance.
  -- usage and check read the counters plus the queue without it.
  -- An edit first waits (up to 500 ms) for the settlements already open in
  -- the workspace, as it waited for their lock before, so that they count
  -- before it; a settlement opened since counts no earlier than its commit.
  -- It waits by polling, before taking the fence, so it holds up no writer
  -- and joins no lock cycle.
  IF action IN ('set','clear','member','grant') THEN
    PERFORM usage_allowance_settlement_horizon(w,interval '500 milliseconds');
  END IF;
  IF action NOT IN ('usage','check') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('usage-allowance:' || w::text, 0));
  END IF;
  opened := 0;
  IF action NOT IN ('get','state') THEN
  INSERT INTO opengeni_private.usage_allowance_capabilities
    VALUES (pg_backend_pid(), pg_current_xact_id(), v_data_schema, a, w)
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS opened = ROW_COUNT;
  END IF;
  -- An edit applies after every debit already queued.
  IF action IN ('set','clear','member','grant') THEN
    PERFORM fold_usage_allowance_pending(a,w,NULL,'infinity');
  END IF;
  SELECT * INTO prior FROM opengeni_private.workspace_usage_allowances WHERE workspace_id = w AND account_id = a;
  IF action='member' AND p_input->>'actorSubjectId' NOT LIKE 'api_key:%%'
    AND NOT (p_input->>'actorSubjectId'='dev' AND EXISTS (SELECT 1 FROM managed_accounts local_account
      WHERE local_account.id=a AND local_account.external_source='opengeni:local' AND local_account.external_id='default'))
    AND NOT EXISTS (SELECT 1 FROM organization_memberships personal_owner
      WHERE personal_owner.account_id=a AND personal_owner.status='active'
        AND personal_owner.subject_id=p_input->>'actorSubjectId' AND personal_owner.personal_workspace_id=w)
    AND NOT EXISTS (
    SELECT 1 FROM workspace_memberships m JOIN organization_memberships om
      ON om.account_id=m.account_id AND om.subject_id=m.subject_id AND om.status='active'
    WHERE m.workspace_id=w AND m.subject_id=p_input->>'actorSubjectId'
      AND (m.role IN ('owner','admin') OR m.permissions ? 'workspace:admin')
  ) THEN RAISE EXCEPTION 'workspace administrator required' USING ERRCODE='42501'; END IF;
  IF action='clear' AND p_input ? 'operationId' THEN
    IF octet_length(coalesce(p_input->>'operationId','')) NOT BETWEEN 1 AND 256 THEN
      RAISE EXCEPTION 'invalid allowance clear operation' USING ERRCODE='22023';
    END IF;
    clear_request:=jsonb_build_object('expectedVersion',expected,
      'actorSubjectId',p_input->>'actorSubjectId','actorType',p_input->>'actorType');
    SELECT * INTO clear_prior FROM opengeni_private.workspace_allowance_clear_receipts
      WHERE workspace_id=w AND account_id=a AND operation_id=p_input->>'operationId';
    IF FOUND THEN
      IF clear_prior.request IS DISTINCT FROM clear_request THEN
        RAISE EXCEPTION 'allowance clear operation conflict' USING ERRCODE='23505';
      END IF;
      IF prior.config IS NOT NULL OR prior.version IS DISTINCT FROM
        (clear_prior.result->>'version')::bigint THEN
        RAISE EXCEPTION 'allowance clear replay superseded' USING ERRCODE='40001';
      END IF;
      IF opened=1 THEN
        DELETE FROM opengeni_private.usage_allowance_capabilities
          WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned()
            AND data_schema=v_data_schema AND workspace_id=w;
      END IF;
      RETURN clear_prior.result;
    END IF;
  END IF;
  -- Settle the pre-edit active window BEFORE switching period mode. In
  -- particular monthly -> none retains this window's settled counters, never
  -- a stale window's counters when no maintenance/read ran during rollover.
  IF action IN ('set','clear','member','grant') AND prior.config IS NOT NULL THEN
    SELECT * INTO period_row FROM usage_allowance_effective_period(w,prior.config,as_of);
    IF prior.active_period_key IS DISTINCT FROM period_row.period_key THEN
      UPDATE opengeni_private.workspace_allowance_periods
        SET closed_at=coalesce(prior.active_end_at,as_of)
        WHERE workspace_id=w AND period_key=prior.active_period_key AND closed_at IS NULL;
    END IF;
    UPDATE opengeni_private.workspace_usage_allowances SET active_period_key=period_row.period_key,
      active_start_at=period_row.start_at,active_end_at=period_row.end_at WHERE workspace_id=w
      RETURNING * INTO prior;
    PERFORM capture_usage_allowance_period(a,w,prior.config,as_of);
  END IF;
  IF action IN ('set','clear','member','grant') THEN
    IF octet_length(coalesce(p_input->>'actorSubjectId','')) NOT BETWEEN 1 AND 1024
      OR octet_length(coalesce(p_input->>'actorType','')) NOT BETWEEN 1 AND 128 THEN
      RAISE EXCEPTION 'allowance actor required' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM workspaces WHERE id = w AND account_id = a) THEN
      RAISE EXCEPTION 'allowance workspace not found' USING ERRCODE = '23503';
    END IF;
  END IF;
  IF action IN ('set','clear') THEN
    IF action='set' AND validate_usage_allowance_config(p_input->'config') IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'invalid allowance config' USING ERRCODE='22023';
    END IF;
    IF expected IS NULL OR expected < 0 OR
      (action='clear' AND expected=0) OR
      (expected = 0 AND prior.version IS NOT NULL) OR
      (expected <> 0 AND expected <> coalesce(prior.version, 0)) THEN
      RAISE EXCEPTION 'allowance version conflict' USING ERRCODE = '40001';
    END IF;
    v := coalesce(prior.version, 0) + 1;
    INSERT INTO opengeni_private.workspace_usage_allowances
      (workspace_id, account_id, config, version, actor_subject_id, actor_type)
    VALUES (w, a, CASE WHEN action = 'set' THEN p_input->'config' END, v,
      p_input->>'actorSubjectId', p_input->>'actorType')
    ON CONFLICT (workspace_id) DO UPDATE SET config = excluded.config,
      version = excluded.version, actor_subject_id = excluded.actor_subject_id,
      actor_type = excluded.actor_type, updated_at = now();
    result := CASE WHEN action = 'set'
      THEN (p_input->'config') || jsonb_build_object('version', v)
      ELSE jsonb_build_object('version', v) END;
    IF action='clear' AND p_input ? 'operationId' THEN
      INSERT INTO opengeni_private.workspace_allowance_clear_receipts
        (workspace_id,account_id,operation_id,request,result)
        VALUES(w,a,p_input->>'operationId',clear_request,result);
    END IF;
  ELSIF action = 'member' THEN
    IF p_input ? 'externalIdentity' THEN
      IF subject IS NOT NULL OR jsonb_typeof(p_input->'externalIdentity') IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'ambiguous allowance member identity' USING ERRCODE='22023';
      END IF;
      SELECT identity.subject_id INTO subject FROM external_identities identity
        JOIN usage_allowance_members(a,w) eligible ON eligible.subject_id=identity.subject_id
      WHERE identity.account_id=a AND identity.source=p_input#>>'{externalIdentity,source}'
        AND identity.external_id=p_input#>>'{externalIdentity,externalId}'
        AND identity.status='active';
      IF NOT FOUND THEN RAISE EXCEPTION 'active allowance member not found' USING ERRCODE='23503'; END IF;
    END IF;
    IF validate_usage_allowance_rule(p_input->'rule') IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'invalid member allowance rule' USING ERRCODE='22023';
    END IF;
    IF octet_length(coalesce(subject,'')) NOT BETWEEN 1 AND 1024 THEN
      RAISE EXCEPTION 'allowance subject required' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM usage_allowance_members(a,w) eligible WHERE eligible.subject_id=subject)
    THEN RAISE EXCEPTION 'active allowance member required' USING ERRCODE='23503'; END IF;
    SELECT * INTO member_prior FROM opengeni_private.workspace_member_allowances WHERE workspace_id = w AND subject_id = subject;
    IF expected IS NULL OR expected <> coalesce(member_prior.version, 0) THEN
      RAISE EXCEPTION 'member allowance version conflict' USING ERRCODE = '40001';
    END IF;
    v := coalesce(member_prior.version, 0) + 1;
    INSERT INTO opengeni_private.workspace_member_allowances
      (workspace_id, account_id, subject_id, rule, version, actor_subject_id, actor_type)
    VALUES (w, a, subject, nullif(p_input->'rule','null'::jsonb), v,
      p_input->>'actorSubjectId', p_input->>'actorType')
    ON CONFLICT (workspace_id, subject_id) DO UPDATE SET rule = excluded.rule,
      version = excluded.version, actor_subject_id = excluded.actor_subject_id,
      actor_type = excluded.actor_type, updated_at = now();
    result := jsonb_build_object('subjectId', subject, 'rule', p_input->'rule', 'version', v);
  ELSIF action = 'grant' THEN
    IF coalesce(p_input->>'operationId','')='' OR
      validate_usage_allowance_rule(jsonb_build_object('credits',p_input->'credits')) IS DISTINCT FROM true
      OR (p_input->>'credits')::numeric<=0 THEN
      RAISE EXCEPTION 'invalid allowance grant' USING ERRCODE='22023';
    END IF;
    SELECT * INTO grant_prior FROM opengeni_private.workspace_allowance_grants
      WHERE workspace_id = w AND operation_id = p_input->>'operationId';
    IF FOUND THEN
      IF grant_prior.credits <> (p_input->>'credits')::bigint
        OR grant_prior.expires_at IS DISTINCT FROM (p_input->>'expiresAt')::timestamptz THEN
        RAISE EXCEPTION 'allowance grant operation conflict' USING ERRCODE = '23505';
      END IF;
    ELSE
      INSERT INTO opengeni_private.workspace_allowance_grants
        (workspace_id, account_id, operation_id, credits, remaining, expires_at, actor_subject_id, actor_type)
      VALUES (w, a, p_input->>'operationId', (p_input->>'credits')::bigint,
        (p_input->>'credits')::bigint, (p_input->>'expiresAt')::timestamptz,
        p_input->>'actorSubjectId', p_input->>'actorType')
      RETURNING * INTO grant_prior;
    END IF;
    result := jsonb_build_object('operationId', grant_prior.operation_id,
      'credits', grant_prior.credits, 'remaining', grant_prior.remaining, 'expiresAt', grant_prior.expires_at);
  ELSIF action = 'get' THEN
    result := CASE WHEN prior.config IS NULL THEN NULL ELSE prior.config || jsonb_build_object('version', prior.version) END;
  ELSIF action = 'state' THEN
    result := jsonb_build_object('version',coalesce(prior.version,0),'config',
      CASE WHEN prior.config IS NULL THEN NULL ELSE prior.config || jsonb_build_object('version',prior.version) END);
  ELSIF action IN ('usage','check') THEN
    -- Read-only, for every period: no lock, no fold, no write.
    result := usage_allowance_read(p_input,a,w);
  ELSE
    RAISE EXCEPTION 'invalid allowance action' USING ERRCODE = '22023';
  END IF;
  IF action IN ('set','grant','member') THEN
    SELECT config INTO read_config FROM opengeni_private.workspace_usage_allowances WHERE workspace_id=w;
    IF read_config IS NOT NULL THEN
      SELECT * INTO period_row FROM usage_allowance_effective_period(w,read_config,clock_timestamp());
      IF prior.active_period_key IS NOT NULL AND prior.active_period_key IS DISTINCT FROM period_row.period_key THEN
        UPDATE opengeni_private.workspace_allowance_periods SET closed_at=coalesce(prior.active_end_at,clock_timestamp())
          WHERE workspace_id=w AND period_key=prior.active_period_key AND closed_at IS NULL;
      END IF;
      UPDATE opengeni_private.workspace_usage_allowances SET
        active_period_key=period_row.period_key,active_start_at=period_row.start_at,active_end_at=period_row.end_at,
        maintenance_next_at=clock_timestamp(),maintenance_cursor=NULL WHERE workspace_id=w;
      PERFORM capture_usage_allowance_period(a,w,read_config,clock_timestamp());
    END IF;
  END IF;
  IF action IN ('set','clear','member','grant') THEN
    PERFORM usage_allowance_fold_mark(a,w,clock_timestamp());
    -- Rows that do not see this edit committed count no earlier than its
    -- commit, which usage_allowance_edit_committed stamps.
    UPDATE opengeni_private.usage_allowance_fold_state SET edit_xid=pg_current_xact_id(),edit_committed_at=NULL
      WHERE workspace_id=w;
  END IF;
  IF opened = 1 THEN
    DELETE FROM opengeni_private.usage_allowance_capabilities WHERE backend_pid=pg_backend_pid()
      AND transaction_id=pg_current_xact_id_if_assigned()
      AND usage_allowance_capabilities.data_schema=v_data_schema AND workspace_id=w;
  END IF;
  RETURN result;
END $body$
$create$, data_schema);

  EXECUTE format($create$
CREATE OR REPLACE FUNCTION reverse_video_allowance_refund()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
AS $body$
DECLARE
  allocation opengeni_private.workspace_video_allowance_allocations%%ROWTYPE;
  debit credit_ledger_entries%%ROWTYPE;
  grant_allocation jsonb;
  restored bigint:=0;
  affected integer;
  opened integer;
  cfg jsonb;
  grant_expiry timestamptz;
  snapshot_boundary timestamptz;
  queued_id bigint;
  queued_amount bigint;
BEGIN
  IF NEW.workspace_id IS NULL OR NEW.type<>'video_generation_refund'
    OR NEW.source_type IS DISTINCT FROM 'video_generation_operation' OR NEW.amount_micros<=0
    OR NEW.source_id IS NULL
    OR NEW.idempotency_key IS DISTINCT FROM 'credit:video_generation_refund:'||NEW.source_id THEN
    RETURN NULL;
  END IF;
  -- Match the debit writer's workspace prefix and serialize against admission,
  -- grants, policy edits, rollover snapshots, and another refund.
  PERFORM 1 FROM workspaces WHERE id=NEW.workspace_id AND account_id=NEW.account_id FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Video allowance refund workspace mismatch' USING ERRCODE='23503'; END IF;
  -- Restored credit is an edit: first wait for the settlements already
  -- open, as an edit does (usage_allowance_command). The transaction already
  -- holds the account's credit lock (1576), so the account's other ledger
  -- writes wait behind this for at most the 500 ms cap, the full cap when
  -- an open settlement itself waits for that lock (see the header); main's
  -- refund waited for those writers' lock under the same credit lock
  -- uncapped.
  PERFORM usage_allowance_settlement_horizon(NEW.workspace_id,interval '500 milliseconds');
  PERFORM pg_advisory_xact_lock(hashtextextended('usage-allowance:'||NEW.workspace_id::text,0));
  INSERT INTO opengeni_private.usage_allowance_capabilities VALUES
    (pg_backend_pid(),pg_current_xact_id(),TG_TABLE_SCHEMA,NEW.account_id,NEW.workspace_id)
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS opened=ROW_COUNT;
  -- The debit's allocation is written when its queued row is folded.
  PERFORM fold_usage_allowance_pending(NEW.account_id,NEW.workspace_id,NULL,'infinity');
  SELECT * INTO allocation FROM opengeni_private.workspace_video_allowance_allocations
    WHERE account_id=NEW.account_id AND workspace_id=NEW.workspace_id
      AND operation_id::text=NEW.source_id FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO debit FROM credit_ledger_entries WHERE id=allocation.ledger_id;
    IF NOT FOUND OR debit.account_id IS DISTINCT FROM NEW.account_id
      OR debit.workspace_id IS DISTINCT FROM NEW.workspace_id
      OR debit.type IS DISTINCT FROM 'video_generation_debit'
      OR debit.source_type IS DISTINCT FROM 'video_generation_operation'
      OR debit.source_id IS DISTINCT FROM NEW.source_id
      OR debit.idempotency_key IS DISTINCT FROM 'credit:video_generation_debit:'||NEW.source_id
      OR debit.amount_micros IS DISTINCT FROM -allocation.amount
      OR NEW.amount_micros IS DISTINCT FROM allocation.amount THEN
      RAISE EXCEPTION 'Video allowance refund does not match its original debit' USING ERRCODE='23514';
    END IF;
    IF allocation.reversed_by_ledger_id IS NOT NULL THEN
      IF allocation.reversed_by_ledger_id IS DISTINCT FROM NEW.id THEN
        RAISE EXCEPTION 'Video allowance debit already reversed by another refund' USING ERRCODE='23514';
      END IF;
      -- Same committed ledger replay has no second accounting effect.
    ELSE
      UPDATE opengeni_private.workspace_allowance_counters SET used=used-allocation.amount,
        included_used=included_used-allocation.included_used,
        grants_used=grants_used-allocation.grants_used
      WHERE account_id=NEW.account_id AND workspace_id=NEW.workspace_id
        AND period_key=allocation.period_key AND subject_id='';
      GET DIAGNOSTICS affected=ROW_COUNT;
      IF affected<>1 THEN
        RAISE EXCEPTION 'Video allowance refund counter unavailable' USING ERRCODE='23514';
      END IF;
      IF allocation.human_subject_id IS NOT NULL THEN
        UPDATE opengeni_private.workspace_allowance_counters SET used=used-allocation.amount
        WHERE account_id=NEW.account_id AND workspace_id=NEW.workspace_id
          AND period_key=allocation.period_key AND subject_id=allocation.human_subject_id;
        GET DIAGNOSTICS affected=ROW_COUNT;
        IF affected<>1 THEN
          RAISE EXCEPTION 'Video allowance refund member counter unavailable' USING ERRCODE='23514';
        END IF;
      END IF;
      SELECT coalesce(end_at,updated_at) INTO snapshot_boundary FROM opengeni_private.workspace_allowance_periods
        WHERE account_id=NEW.account_id AND workspace_id=NEW.workspace_id AND period_key=allocation.period_key;
      FOR grant_allocation IN SELECT value FROM jsonb_array_elements(allocation.grant_allocations) LOOP
        UPDATE opengeni_private.workspace_allowance_grants SET remaining=remaining+(grant_allocation->>'credits')::bigint
          WHERE account_id=NEW.account_id AND workspace_id=NEW.workspace_id
            AND operation_id=grant_allocation->>'operationId'
          RETURNING expires_at INTO grant_expiry;
        GET DIAGNOSTICS affected=ROW_COUNT;
        IF affected<>1 THEN
          RAISE EXCEPTION 'Video allowance refund grant unavailable' USING ERRCODE='23514';
        END IF;
        restored:=restored+(grant_allocation->>'credits')::bigint;
        -- Historical snapshots are observed facts, not today's grant pool.
        -- Append just this restored portion using the original period's
        -- historical expiry boundary, without changing its policy/member facts.
        IF snapshot_boundary IS NOT NULL THEN
          UPDATE opengeni_private.workspace_allowance_periods SET
            grants_remaining=grants_remaining+CASE WHEN grant_expiry IS NULL
              OR grant_expiry>snapshot_boundary THEN (grant_allocation->>'credits')::bigint ELSE 0 END,
            grants_snapshot=grants_snapshot||jsonb_build_array(jsonb_build_object(
              'remaining',(grant_allocation->>'credits')::bigint,'expiresAt',grant_expiry))
          WHERE account_id=NEW.account_id AND workspace_id=NEW.workspace_id AND period_key=allocation.period_key;
        END IF;
      END LOOP;
      IF restored<>allocation.grants_used THEN
        RAISE EXCEPTION 'Video allowance refund allocation mismatch' USING ERRCODE='23514';
      END IF;
      UPDATE opengeni_private.workspace_video_allowance_allocations SET reversed_by_ledger_id=NEW.id
        WHERE ledger_id=allocation.ledger_id;
      -- Current admission excludes expired grants even after their remaining
      -- balance is restored. Original-period counters are never moved forward.
      SELECT config INTO cfg FROM opengeni_private.workspace_usage_allowances WHERE workspace_id=NEW.workspace_id;
      PERFORM capture_usage_allowance_period(NEW.account_id,NEW.workspace_id,cfg,clock_timestamp());
      PERFORM usage_allowance_fold_mark(NEW.account_id,NEW.workspace_id,clock_timestamp());
      -- Restored grant credit is an edit: rows that do not see it committed
      -- count no earlier than its commit, which usage_allowance_edit_committed
      -- stamps (fold_usage_allowance_pending).
      UPDATE opengeni_private.usage_allowance_fold_state SET edit_xid=pg_current_xact_id(),edit_committed_at=NULL
        WHERE workspace_id=NEW.workspace_id;
    END IF;
  ELSE
    -- The debit is still queued: this transaction's own earlier edit left it
    -- for after the commit (fold_usage_allowance_pending), so it has not
    -- counted. The refund cancels it: without the row, the counters and
    -- grants end as a debit counted and then refunded leaves them.
    -- The debit by its idempotency key, then its queued row by ledger id:
    -- two index lookups, whatever the queue holds.
    SELECT q.id,q.amount INTO queued_id,queued_amount
      FROM opengeni_private.usage_allowance_pending q
      WHERE q.ledger_id=(SELECT queued_debit.id FROM credit_ledger_entries queued_debit
          WHERE queued_debit.idempotency_key='credit:video_generation_debit:'||NEW.source_id
            AND queued_debit.account_id=NEW.account_id AND queued_debit.workspace_id=NEW.workspace_id
            AND queued_debit.type='video_generation_debit'
            AND queued_debit.source_type='video_generation_operation' AND queued_debit.source_id=NEW.source_id)
        AND q.workspace_id=NEW.workspace_id AND q.data_schema=TG_TABLE_SCHEMA
        AND q.video_operation_id::text=NEW.source_id;
    IF FOUND THEN
      IF queued_amount IS DISTINCT FROM NEW.amount_micros THEN
        RAISE EXCEPTION 'Video allowance refund does not match its original debit' USING ERRCODE='23514';
      END IF;
      DELETE FROM opengeni_private.usage_allowance_pending WHERE id=queued_id;
    END IF;
  END IF;
  -- No receipt means a pre-recording debit. Never fabricate allocations from
  -- usage-event totals or reverse another period's counters.
  IF opened=1 THEN
    DELETE FROM opengeni_private.usage_allowance_capabilities
      WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned()
        AND data_schema=TG_TABLE_SCHEMA AND workspace_id=NEW.workspace_id;
  END IF;
  RETURN NULL;
END $body$
$create$, data_schema);

  -- JIT off: on a large signal backlog the sweep's cleanup is estimated
  -- past the JIT threshold, and compiling it costs more than running it.
  EXECUTE format($create$
CREATE OR REPLACE FUNCTION maintain_usage_allowances(p_limit integer, p_member_limit integer)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
 SET jit TO 'off'
AS $body$
DECLARE
  target record; saved opengeni_private.workspace_usage_allowances%%ROWTYPE; p record; member_row record;
  opened integer; tenant_opened integer; processed integer:=0; busy integer:=0; seen integer;
  last_subject text; previous_account text:=current_setting('opengeni.account_id',true);
  previous_workspace text:=current_setting('opengeni.workspace_id',true);
  v_data_schema text:=(SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.oid='workspaces'::regclass);
  member_limit integer:=greatest(1,least(coalesce(p_member_limit,100),200));
  fold_limit integer:=greatest(1,least(coalesce(p_limit,20),100)); folded integer:=0;
  pruned integer:=0;
  -- Rosters behind a membership change one pass marks, and signals it
  -- clears, at most.
  sweep_batch constant integer:=1000; sweep_marked integer; sweep_cleared integer;
  sweep_after uuid; sweep_first uuid; sweep_accounts uuid[]; sweep_lap_end boolean;
  sweep_seqscan text; sweep_bitmapscan text;
  roster_cutoff timestamptz;
  -- Rows one pass folds at most, so a pass after a backlog stays short and
  -- holds each workspace lock it took only briefly.
  fold_budget integer:=50000; fold_rows integer; fold_cap integer;
  as_of timestamptz; maintained_wm timestamptz; open_from timestamptz; crossing_open boolean;
  -- The pass reads pg_locks once, when the first workspace with a grant
  -- expiry or period end since its watermark needs the open settlements
  -- (a workspace whose boundary passes after this check, while the pass
  -- handles it, has its fold or rollover check read its own): snap_at (taken before the read), and per fence class the
  -- oldest second held. A settlement missing from it took its fence after
  -- snap_at, so settles after it, or has ended (committed ones are in the
  -- queue reads that follow); one that ended since is only held back to the
  -- next pass. ws_h is the workspace's horizon from it, NULL with no
  -- boundary since the watermark.
  db oid:=(SELECT d.oid FROM pg_database d WHERE d.datname=current_database());
  snap_at timestamptz; snap_class oid[]; snap_oldest bigint[]; ws_h timestamptz;
BEGIN
  -- Fold the workspaces with the oldest queued debits first. Every workspace
  -- lock this routine takes is a try-lock, so two passes never wait for each
  -- other: a workspace whose lock is busy (an edit, refund, read or another
  -- pass) is folded by that holder or the next pass, and a busy or failing
  -- workspace never keeps the others from folding. Folded and busy
  -- workspaces count as work done, so a caller that backs off when idle (the
  -- API pump of this or the previous release) keeps folding while a backlog
  -- lasts.
  IF EXISTS (SELECT 1 FROM opengeni_private.usage_allowance_pending WHERE data_schema=v_data_schema) THEN
    -- One index probe per queued workspace (a skip scan), oldest row first.
    FOR target IN WITH RECURSIVE queued(workspace_id) AS (
        (SELECT pending.workspace_id FROM opengeni_private.usage_allowance_pending pending
          ORDER BY pending.workspace_id LIMIT 1)
        UNION ALL
        SELECT (SELECT pending.workspace_id FROM opengeni_private.usage_allowance_pending pending
            WHERE pending.workspace_id>queued.workspace_id ORDER BY pending.workspace_id LIMIT 1)
          FROM queued WHERE queued.workspace_id IS NOT NULL)
      SELECT oldest.account_id,oldest.workspace_id FROM queued
      CROSS JOIN LATERAL (SELECT pending.account_id,pending.workspace_id,pending.id
        FROM opengeni_private.usage_allowance_pending pending
        WHERE pending.workspace_id=queued.workspace_id AND pending.data_schema=v_data_schema
        ORDER BY pending.id LIMIT 1) oldest
      WHERE NOT EXISTS (SELECT 1 FROM opengeni_private.usage_allowance_fold_state failed
        WHERE failed.workspace_id=oldest.workspace_id
          AND failed.fold_failed_at>clock_timestamp()-interval '1 minute')
      ORDER BY oldest.id LIMIT 1000
    LOOP
      EXIT WHEN folded>=fold_limit OR fold_budget<=0;
      -- Never wait while holding earlier workspaces' keys (1990): take the
      -- workspace row with SKIP LOCKED before the key, as maintenance below
      -- and every edit do, so the fold's own row lock never waits. A
      -- workspace whose row or key someone holds stays due for a later pass.
      -- A deleted workspace has no row; the fold drops its queue.
      IF (EXISTS (SELECT 1 FROM workspaces WHERE id=target.workspace_id FOR KEY SHARE SKIP LOCKED)
          OR NOT EXISTS (SELECT 1 FROM workspaces WHERE id=target.workspace_id))
        AND pg_try_advisory_xact_lock(hashtextextended('usage-allowance:'||target.workspace_id::text,0)) THEN
        PERFORM set_config('opengeni.account_id',target.account_id::text,true);
        PERFORM set_config('opengeni.workspace_id',target.workspace_id::text,true);
        BEGIN
          INSERT INTO opengeni_private.usage_allowance_capabilities VALUES(pg_backend_pid(),pg_current_xact_id(),
            v_data_schema,target.account_id,target.workspace_id) ON CONFLICT DO NOTHING;
          GET DIAGNOSTICS tenant_opened=ROW_COUNT;
          ws_h:=NULL;
          IF usage_allowance_boundary_between(target.workspace_id,(SELECT state.watermark
              FROM opengeni_private.usage_allowance_fold_state state WHERE state.workspace_id=target.workspace_id),
              clock_timestamp()) THEN
            IF snap_at IS NULL THEN
              snap_at:=clock_timestamp();
              SELECT array_agg(held.classid),array_agg(held.oldest) INTO snap_class,snap_oldest
                FROM (SELECT l.classid,min(l.objid::bigint) AS oldest FROM pg_locks l
                  WHERE l.locktype='advisory' AND l.database=db AND l.objsubid=2 AND l.granted
                    AND l.pid IS DISTINCT FROM pg_backend_pid() GROUP BY l.classid) held;
            END IF;
            ws_h:=least(snap_at,timestamptz '2020-01-01 00:00:00+00'+snap_oldest[array_position(snap_class,
              (hashtext('usage-allowance-open:'||target.workspace_id::text)::bigint & 4294967295)::oid)]
              *interval '1 second');
          END IF;
          fold_rows:=fold_usage_allowance_pending(target.account_id,target.workspace_id,least(20000,fold_budget),ws_h);
          IF tenant_opened=1 THEN
            DELETE FROM opengeni_private.usage_allowance_capabilities WHERE backend_pid=pg_backend_pid()
              AND transaction_id=pg_current_xact_id_if_assigned()
              AND usage_allowance_capabilities.data_schema=v_data_schema
              AND usage_allowance_capabilities.workspace_id=target.workspace_id;
          END IF;
          fold_budget:=fold_budget-fold_rows;
          -- A fold that applied nothing stopped before its first row at a
          -- boundary a settlement still open may precede: busy, as if its
          -- lock were held, so it does not use up the pass's fold_limit and
          -- the workspaces after it still fold. Each workspace is visited
          -- once a pass, and a later pass folds it once the settlement ends.
          IF fold_rows>0 THEN
            folded:=folded+1;
          ELSE
            busy:=busy+1;
          END IF;
        EXCEPTION WHEN OTHERS THEN
          -- Kept on the workspace (and in the server log); the next pass
          -- skips it for a minute so it cannot hold the others back.
          RAISE WARNING 'usage allowance fold of workspace %% failed: %%',target.workspace_id,SQLSTATE;
          INSERT INTO opengeni_private.usage_allowance_fold_state AS state
              (workspace_id,account_id,watermark,fold_error,fold_failed_at)
            SELECT target.workspace_id,target.account_id,'-infinity',SQLSTATE,clock_timestamp()
            WHERE EXISTS (SELECT 1 FROM workspaces WHERE id=target.workspace_id AND account_id=target.account_id)
            ON CONFLICT (workspace_id) DO UPDATE SET fold_error=excluded.fold_error,
              fold_failed_at=excluded.fold_failed_at;
        END;
      ELSE
        busy:=busy+1;
      END IF;
    END LOOP;
    PERFORM set_config('opengeni.account_id',coalesce(previous_account,''),true);
    PERFORM set_config('opengeni.workspace_id',coalesce(previous_workspace,''),true);
  END IF;
  -- Rosters a membership change superseded, also in workspaces that never
  -- debit again. Every membership revision change appends a signal for its
  -- account (usage_allowance_roster_signals), so a pass reads the sweep row
  -- and one index entry to see whether there is anything to check: the
  -- first signal after the account the previous pass checked last, else the
  -- first signal. The signals before that account are the ones this lap
  -- deleted; until VACUUM removes their index entries (and while an older
  -- snapshot keeps a scan from marking them dead) a scan from the first
  -- account steps over all of them, so only a pass that finds none after
  -- it does (once a lap, or when idle). With no signal it
  -- takes no lock, gets no transaction ID and writes nothing, however many
  -- rosters and connections there are. With signals, it takes the sweep
  -- row (SKIP LOCKED: a pass that finds it held skips this without
  -- waiting) and checks up to sweep_batch signalled accounts, in account
  -- order from the one after the last account the previous pass checked
  -- (from the first again after the last). It marks up to sweep_batch of
  -- their rosters that are behind their account's live revision, picked
  -- with SKIP LOCKED so rosters other transactions hold are passed over,
  -- and deletes the signals of those accounts with no roster left behind.
  -- The next pass moves on to the following accounts whatever this one
  -- finished: an account with rosters held or left over a full batch keeps
  -- its signal and comes round again on the next lap, so held rosters never
  -- keep the others waiting and each pass reads its accounts, not the
  -- backlog (the pass that ends a lap also steps over the index entries of
  -- signals deleted since the lap began, once a lap). The next
  -- pass is due at once, or a few seconds later once a pass that was not
  -- full reached the last account and left signals it could not clear:
  -- rosters other transactions hold (they end with those transactions), or
  -- a change that committed during the pass.
  -- Any membership change signals, even for an account with no rosters,
  -- so a due pass inside a read-only transaction fails with 25006 at the
  -- sweep row's lock while a signal is pending, until a writable pass
  -- clears it.
  -- A roster a debit stores at a revision a change has already passed is
  -- marked by its own workspace's fold (its debit is queued in the same
  -- transaction), or by this pass if the change commits after that fold.
  -- The signals go from none to a backlog faster than autoanalyze follows,
  -- and a VACUUM of the emptied table records its pages as holding no rows,
  -- so a plan made then (and kept by a pooled connection) would read the
  -- backlog by sequential scan in every pass. A bitmap scan for the next
  -- account also reads the entire remaining range before sorting for LIMIT 1.
  -- Prefer ordered index scans just for the sweep; restore both settings
  -- afterwards (neither change can outlive this call).
  sweep_seqscan:=current_setting('enable_seqscan');
  sweep_bitmapscan:=current_setting('enable_bitmapscan');
  PERFORM set_config('enable_seqscan','off',true);
  PERFORM set_config('enable_bitmapscan','off',true);
  SELECT sweeps.after_account INTO sweep_after FROM opengeni_private.usage_allowance_roster_sweeps sweeps
    WHERE sweeps.data_schema=v_data_schema AND sweeps.next_at<=clock_timestamp();
  IF FOUND THEN
    PERFORM 1 FROM opengeni_private.usage_allowance_roster_signals s
      WHERE s.data_schema=v_data_schema AND s.account_id>sweep_after LIMIT 1;
    IF NOT FOUND THEN
      PERFORM 1 FROM opengeni_private.usage_allowance_roster_signals s WHERE s.data_schema=v_data_schema LIMIT 1;
    END IF;
  END IF;
  IF FOUND THEN
    SELECT sweeps.after_account INTO sweep_after FROM opengeni_private.usage_allowance_roster_sweeps sweeps
      WHERE sweeps.data_schema=v_data_schema AND sweeps.next_at<=clock_timestamp() FOR UPDATE SKIP LOCKED;
    IF FOUND THEN
      -- The accounts this pass checks, each found by one index descent from
      -- the one before (a DISTINCT over the range was planned as a read of
      -- every signal without statistics), so a pass reads its accounts'
      -- entries, not the backlog.
      IF sweep_after IS NOT NULL THEN
        SELECT s.account_id INTO sweep_first FROM opengeni_private.usage_allowance_roster_signals s
          WHERE s.data_schema=v_data_schema AND s.account_id>sweep_after ORDER BY s.account_id LIMIT 1;
      END IF;
      IF sweep_first IS NULL THEN
        sweep_after:=NULL;
        SELECT s.account_id INTO sweep_first FROM opengeni_private.usage_allowance_roster_signals s
          WHERE s.data_schema=v_data_schema ORDER BY s.account_id LIMIT 1;
      END IF;
      sweep_accounts:=ARRAY(WITH RECURSIVE w(account_id,n) AS (
          SELECT sweep_first,1
          UNION ALL
          SELECT (SELECT s.account_id FROM opengeni_private.usage_allowance_roster_signals s
              WHERE s.data_schema=v_data_schema AND s.account_id>w.account_id ORDER BY s.account_id LIMIT 1),w.n+1
            FROM w WHERE w.account_id IS NOT NULL AND w.n<sweep_batch)
        SELECT w.account_id FROM w WHERE w.account_id IS NOT NULL ORDER BY w.n);
      sweep_lap_end:=cardinality(sweep_accounts)<sweep_batch;
      -- A revision only grows, so a roster found behind stays behind. The
      -- accounts drive the lookups (the change's LIMIT and the locking
      -- subquery keep both from being flattened into a join that reads the
      -- table) and ANY(ARRAY(...)) updates by primary key, so a pass reads
      -- the changes and rosters of the accounts it checks, with or without
      -- statistics.
      UPDATE opengeni_private.usage_allowance_rosters SET superseded_at=clock_timestamp()
        WHERE id=ANY(ARRAY(SELECT behind.id
          FROM unnest(sweep_accounts) AS signalled(account_id)
          CROSS JOIN LATERAL (SELECT c.revision FROM opengeni_private.usage_allowance_membership_changes c
            WHERE c.data_schema=v_data_schema AND c.account_id=signalled.account_id LIMIT 1) c
          CROSS JOIN LATERAL (SELECT r.id FROM opengeni_private.usage_allowance_rosters r
            WHERE r.data_schema=v_data_schema AND r.account_id=signalled.account_id
              AND r.superseded_at IS NULL AND r.revision<c.revision
            FOR UPDATE SKIP LOCKED) behind
          LIMIT sweep_batch));
      GET DIAGNOSTICS sweep_marked=ROW_COUNT;
      -- Signals of these accounts this statement sees; one a change commits
      -- meanwhile stays. Each signal looks up its own account's oldest
      -- current roster (a per-signal lookup on
      -- usage_allowance_rosters_current_idx, not an anti-join over every
      -- roster, even when one account's rosters skew the statistics), so a
      -- signal goes only once its account has no roster left behind. Look
      -- up signals by equality per account: PostgreSQL 16 planned ANY as a
      -- filter on a scan from the start, revisiting every deleted entry.
      DELETE FROM opengeni_private.usage_allowance_roster_signals
        WHERE id=ANY(ARRAY(SELECT s.id FROM unnest(sweep_accounts) AS signalled(account_id)
          CROSS JOIN LATERAL (SELECT signal.id,signal.account_id
            FROM opengeni_private.usage_allowance_roster_signals signal
            WHERE signal.data_schema=v_data_schema AND signal.account_id=signalled.account_id
            LIMIT sweep_batch) s
          LEFT JOIN LATERAL (SELECT true AS found FROM opengeni_private.usage_allowance_membership_changes c
              JOIN opengeni_private.usage_allowance_rosters r
                ON r.data_schema=v_data_schema AND r.account_id=c.account_id
                  AND r.superseded_at IS NULL AND r.revision<c.revision
              WHERE c.data_schema=v_data_schema AND c.account_id=s.account_id
              ORDER BY r.revision LIMIT 1) left_behind ON true
          WHERE left_behind.found IS NULL
          LIMIT sweep_batch));
      GET DIAGNOSTICS sweep_cleared=ROW_COUNT;
      UPDATE opengeni_private.usage_allowance_roster_sweeps SET
        after_account=CASE WHEN sweep_lap_end THEN NULL ELSE sweep_accounts[sweep_batch] END,
        next_at=CASE WHEN sweep_marked<sweep_batch AND sweep_cleared<sweep_batch AND sweep_lap_end
            AND EXISTS (SELECT 1 FROM opengeni_private.usage_allowance_roster_signals s
              WHERE s.data_schema=v_data_schema)
          THEN clock_timestamp()+interval '5 seconds' ELSE '-infinity' END
        WHERE data_schema=v_data_schema;
    END IF;
  END IF;
  PERFORM set_config('enable_seqscan',sweep_seqscan,true);
  PERFORM set_config('enable_bitmapscan',sweep_bitmapscan,true);
  -- Superseded rosters that are due in workspaces with nothing queued (a
  -- queued workspace drops them when it folds). The same fence as the fold
  -- above (row with SKIP LOCKED, then a try-lock), so a pass never waits; a
  -- busy workspace stays due. At most fold_limit workspaces a pass, oldest
  -- due first, each one linear pass: the limit counts workspaces, so one
  -- busy workspace with many due rosters cannot fill it. The cutoff is fixed
  -- before the query, so it reads only the due end of the index.
  roster_cutoff:=clock_timestamp()-interval '1 hour';
  FOR target IN SELECT due.account_id,due.workspace_id FROM (
      SELECT r.account_id,r.workspace_id,min(r.superseded_at) AS due_at
      FROM opengeni_private.usage_allowance_rosters r
      WHERE r.superseded_at<=roster_cutoff AND r.data_schema=v_data_schema
      GROUP BY r.account_id,r.workspace_id) due
    WHERE NOT EXISTS (SELECT 1 FROM opengeni_private.usage_allowance_pending q
      WHERE q.workspace_id=due.workspace_id AND q.data_schema=v_data_schema)
    ORDER BY due.due_at,due.workspace_id LIMIT fold_limit
  LOOP
    IF EXISTS (SELECT 1 FROM workspaces WHERE id=target.workspace_id AND account_id=target.account_id
        FOR KEY SHARE SKIP LOCKED)
      AND pg_try_advisory_xact_lock(hashtextextended('usage-allowance:'||target.workspace_id::text,0)) THEN
      BEGIN
        PERFORM usage_allowance_prune_rosters(target.account_id,target.workspace_id);
        pruned:=pruned+1;
      EXCEPTION WHEN OTHERS THEN
        -- Backed off a minute (as a failed fold is), so it cannot hold the
        -- others back.
        RAISE WARNING 'usage allowance roster cleanup of workspace %% failed: %%',target.workspace_id,SQLSTATE;
        UPDATE opengeni_private.usage_allowance_rosters
          SET superseded_at=clock_timestamp()-interval '59 minutes'
          WHERE workspace_id=target.workspace_id AND data_schema=v_data_schema AND superseded_at<=roster_cutoff;
      END;
    ELSE
      busy:=busy+1;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM opengeni_private.usage_maintenance_due
    WHERE data_schema=v_data_schema AND kind='allowance' AND due_at<=clock_timestamp())
    AND NOT EXISTS (SELECT 1 FROM opengeni_private.usage_maintenance_due projection
      JOIN opengeni_private.usage_allowance_membership_changes changes
        ON changes.data_schema=projection.data_schema AND changes.account_id=projection.account_id
      WHERE projection.data_schema=v_data_schema AND projection.kind='allowance'
        AND projection.membership_ready AND changes.revision>projection.seen_membership_revision) THEN
    RETURN folded+pruned+busy;
  END IF;
  INSERT INTO opengeni_private.usage_allowance_capabilities VALUES(pg_backend_pid(),pg_current_xact_id(),
    v_data_schema,'00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000')
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS opened=ROW_COUNT;
  FOR target IN SELECT policy.account_id,policy.workspace_id,
      coalesce(changes.revision,0) AS membership_target_revision
    FROM opengeni_private.workspace_usage_allowances policy
    LEFT JOIN opengeni_private.usage_allowance_membership_changes changes
      ON changes.data_schema=v_data_schema AND changes.account_id=policy.account_id
    WHERE policy.config IS NOT NULL AND (policy.maintenance_next_at<=clock_timestamp()
      OR (policy.maintenance_error IS NULL AND policy.maintenance_membership_revision<coalesce(changes.revision,0)))
    ORDER BY least(policy.maintenance_next_at,CASE WHEN policy.maintenance_error IS NULL
      AND policy.maintenance_membership_revision<coalesce(changes.revision,0) THEN changes.changed_at END),
      policy.workspace_id LIMIT greatest(1,least(coalesce(p_limit,20),100))
  LOOP
    PERFORM set_config('opengeni.account_id',target.account_id::text,true);
    PERFORM set_config('opengeni.workspace_id',target.workspace_id::text,true);
    -- Never wait while holding earlier workspaces' keys (1990): a workspace
    -- someone else holds stays due for a later pass (see the fold above).
    PERFORM 1 FROM workspaces WHERE id=target.workspace_id AND account_id=target.account_id
      FOR KEY SHARE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('usage-allowance:'||target.workspace_id::text,0)) THEN
      busy:=busy+1;
      CONTINUE;
    END IF;
    INSERT INTO opengeni_private.usage_allowance_capabilities VALUES(pg_backend_pid(),pg_current_xact_id(),
      v_data_schema,target.account_id,target.workspace_id) ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS tenant_opened=ROW_COUNT;
    BEGIN
      -- Maintenance folds the queue first, within what is left of the
      -- pass's budget. A workspace whose queue it cannot catch up stays due
      -- for the next pass; rows that commit after this fold take effect
      -- after it (the watermark).
      fold_cap:=greatest(fold_budget,0);
      ws_h:=NULL;
      IF usage_allowance_boundary_between(target.workspace_id,(SELECT state.watermark
          FROM opengeni_private.usage_allowance_fold_state state WHERE state.workspace_id=target.workspace_id),
          clock_timestamp()) THEN
        IF snap_at IS NULL THEN
          snap_at:=clock_timestamp();
          SELECT array_agg(held.classid),array_agg(held.oldest) INTO snap_class,snap_oldest
            FROM (SELECT l.classid,min(l.objid::bigint) AS oldest FROM pg_locks l
              WHERE l.locktype='advisory' AND l.database=db AND l.objsubid=2 AND l.granted
                AND l.pid IS DISTINCT FROM pg_backend_pid() GROUP BY l.classid) held;
        END IF;
        ws_h:=least(snap_at,timestamptz '2020-01-01 00:00:00+00'+snap_oldest[array_position(snap_class,
          (hashtext('usage-allowance-open:'||target.workspace_id::text)::bigint & 4294967295)::oid)]
          *interval '1 second');
      END IF;
      fold_rows:=fold_usage_allowance_pending(target.account_id,target.workspace_id,fold_cap,ws_h);
      fold_budget:=fold_budget-fold_rows;
      SELECT * INTO saved FROM opengeni_private.workspace_usage_allowances WHERE workspace_id=target.workspace_id;
      -- Maintenance rolls the period and moves the watermark to now. A
      -- settlement still open, or still queued (the fold above stopped
      -- short of it, or it committed after the fold read the queue), that
      -- may have settled before a grant expiry or a period end since the
      -- watermark would then count after it; main's writer held the lock
      -- until it committed and the pass skipped the workspace. Skip it the
      -- same way: it stays due for the next pass. The open settlements are
      -- read before the queue (the pass's snapshot above, or read here if
      -- a boundary passed only after the check above), so one that commits
      -- in between is in the queue.
      as_of:=clock_timestamp();
      maintained_wm:=(SELECT state.watermark FROM opengeni_private.usage_allowance_fold_state state
        WHERE state.workspace_id=target.workspace_id);
      crossing_open:=false;
      IF usage_allowance_boundary_between(target.workspace_id,maintained_wm,as_of) THEN
        open_from:=coalesce(ws_h,usage_allowance_settlement_horizon(target.workspace_id,interval '0'));
        open_from:=least(open_from,(SELECT min(q.settled_at) FROM opengeni_private.usage_allowance_pending q
          WHERE q.workspace_id=target.workspace_id AND q.data_schema=v_data_schema));
        crossing_open:=usage_allowance_boundary_between(target.workspace_id,
          greatest(maintained_wm,open_from),as_of);
      END IF;
      IF fold_rows>=fold_cap AND EXISTS (SELECT 1 FROM opengeni_private.usage_allowance_pending
          WHERE workspace_id=target.workspace_id AND data_schema=v_data_schema) THEN
        NULL;
      ELSIF crossing_open THEN
        busy:=busy+1;
      ELSIF saved.config IS NOT NULL AND (saved.maintenance_next_at<=clock_timestamp()
        OR (saved.maintenance_error IS NULL AND saved.maintenance_membership_revision<target.membership_target_revision)) THEN
        IF saved.maintenance_membership_revision<target.membership_target_revision THEN
          saved.maintenance_cursor:=NULL;
        END IF;
        SELECT * INTO p FROM usage_allowance_effective_period(target.workspace_id,saved.config,as_of);
        IF saved.active_period_key IS DISTINCT FROM p.period_key THEN
          UPDATE opengeni_private.workspace_allowance_periods SET closed_at=coalesce(saved.active_end_at,clock_timestamp())
            WHERE workspace_id=target.workspace_id AND period_key=saved.active_period_key AND closed_at IS NULL;
          saved.maintenance_cursor:=NULL;
        END IF;
        UPDATE opengeni_private.workspace_usage_allowances SET active_period_key=p.period_key,active_start_at=p.start_at,
          active_end_at=p.end_at WHERE workspace_id=target.workspace_id;
        PERFORM capture_usage_allowance_period(target.account_id,target.workspace_id,saved.config,clock_timestamp());
        INSERT INTO opengeni_private.workspace_allowance_counters(account_id,workspace_id,period_key,subject_id)
          VALUES(target.account_id,target.workspace_id,p.period_key,'') ON CONFLICT DO NOTHING;
        PERFORM emit_usage_allowance_notifications(target.account_id,target.workspace_id,saved.config,p.period_key,p.end_at,NULL);
        seen:=0; last_subject:=NULL;
        FOR member_row IN SELECT subject_id FROM usage_allowance_members(target.account_id,target.workspace_id)
          WHERE saved.maintenance_cursor IS NULL OR subject_id>saved.maintenance_cursor
          ORDER BY subject_id LIMIT member_limit+1
        LOOP
          seen:=seen+1;
          EXIT WHEN seen>member_limit;
          INSERT INTO opengeni_private.workspace_allowance_counters(account_id,workspace_id,period_key,subject_id)
            VALUES(target.account_id,target.workspace_id,p.period_key,member_row.subject_id) ON CONFLICT DO NOTHING;
          PERFORM emit_usage_allowance_notifications(target.account_id,target.workspace_id,saved.config,
            p.period_key,p.end_at,member_row.subject_id);
          last_subject:=member_row.subject_id;
        END LOOP;
        UPDATE opengeni_private.workspace_usage_allowances SET membership_revision=CASE WHEN seen>member_limit THEN saved.membership_revision ELSE greatest(saved.membership_revision,target.membership_target_revision) END,
          maintenance_membership_revision=greatest(saved.maintenance_membership_revision,target.membership_target_revision),
          maintenance_cursor=CASE WHEN seen>member_limit THEN last_subject END,
          maintenance_next_at=CASE WHEN seen>member_limit
            THEN clock_timestamp()+interval '1 second'
            ELSE least(p.end_at,(SELECT min(expires_at)
              FROM opengeni_private.workspace_allowance_grants
              WHERE workspace_id=target.workspace_id AND remaining>0 AND expires_at>clock_timestamp())) END,
          maintenance_error=NULL WHERE workspace_id=target.workspace_id;
        processed:=processed+1;
        PERFORM usage_allowance_fold_mark(target.account_id,target.workspace_id,as_of);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      UPDATE opengeni_private.workspace_usage_allowances SET maintenance_next_at=clock_timestamp()+interval '1 minute',
        maintenance_error=SQLSTATE WHERE workspace_id=target.workspace_id;
    END;
    IF tenant_opened=1 THEN DELETE FROM opengeni_private.usage_allowance_capabilities
      WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned()
        AND usage_allowance_capabilities.data_schema=v_data_schema
        AND workspace_id=target.workspace_id; END IF;
  END LOOP;
  IF opened=1 THEN DELETE FROM opengeni_private.usage_allowance_capabilities
    WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id_if_assigned()
      AND usage_allowance_capabilities.data_schema=v_data_schema
      AND workspace_id='00000000-0000-0000-0000-000000000000'::uuid; END IF;
  PERFORM set_config('opengeni.account_id',coalesce(previous_account,''),true);
  PERFORM set_config('opengeni.workspace_id',coalesce(previous_workspace,''),true);
  -- Busy workspaces are still due: counting them brings the pump back soon
  -- (1990).
  RETURN processed+folded+pruned+busy;
END $body$
$create$, data_schema);

END
$install$;

-- The two trigger functions this migration replaces begin with the owner
-- trigger guard again, as 1968 wrapped them (the debit trigger's function
-- also stamps edits): each refuses to run for a table whose owner lacks the
-- function owner's rights.
-- The body is otherwise unchanged and runs as a nested block; owner, grants,
-- SET clauses and triggers stay as they are. A body that cannot be wrapped
-- fails the migration.
DO $guard$
DECLARE
  guard constant text :=
    E'BEGIN\n'
    '  -- Opengeni: an owner trigger lends its owner''s rights to no other table owner.\n'
    '  IF NOT EXISTS (\n'
    '    SELECT 1 FROM pg_catalog.pg_class relation\n'
    '    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID\n'
    '      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, ''USAGE'')\n'
    '  ) THEN\n'
    '    RAISE EXCEPTION ''trigger % runs only on tables whose owner holds its function''''s rights'', TG_NAME\n'
    '      USING ERRCODE = ''42501'';\n'
    '  END IF;\n';
  data_namespace constant oid := pg_catalog.to_regnamespace(pg_catalog.quote_ident(pg_catalog.current_schema()));
  routine record;
  body text;
  definition text;
  original_path constant text := pg_catalog.current_setting('search_path');
BEGIN
  -- Render every name fully qualified.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
  FOR routine IN
    SELECT p.oid, p.oid::pg_catalog.regprocedure::text AS signature, p.prosrc AS source
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = data_namespace
      AND p.proname IN ('count_workspace_allowance_debit', 'reverse_video_allowance_refund')
      AND p.prosecdef AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype
    ORDER BY 2
  LOOP
    CONTINUE WHEN pg_catalog.starts_with(routine.source, guard);
    body := pg_catalog.rtrim(routine.source, E' \t\r\n');
    definition := pg_catalog.pg_get_functiondef(routine.oid);
    IF body ~ '(^|\n)\s*#' OR body !~* '(^|\s)END(\s+[a-z_][a-z0-9_]*)?\s*;?$'
      OR pg_catalog.strpos(definition, routine.source) = 0
      OR pg_catalog.strpos(
        pg_catalog.substr(definition, pg_catalog.strpos(definition, routine.source) + 1),
        routine.source) <> 0
    THEN
      RAISE EXCEPTION 'allowance queue: trigger function % cannot be guarded', routine.signature;
    END IF;
    IF pg_catalog.right(body, 1) <> ';' THEN
      body := body || ';';
    END IF;
    EXECUTE pg_catalog.replace(definition, routine.source, guard || body || E'\nEND\n');
  END LOOP;
  PERFORM pg_catalog.set_config('search_path', original_path, true);
END
$guard$;
