-- Soak ledger (database "soak" on the test flexible server; never the app DB).
-- Created idempotently by the exerciser at start.
create table if not exists occurrences (
  id text primary key,                 -- also the fake-model directive id
  run text not null,
  type text not null,                  -- scenario type, e.g. turn.plain, wait.hours
  ws uuid,
  cohort text,                         -- control | pg (Phase B: workspaces moved to Postgres)
  engine text,                         -- engine that owned the work at completion (ENGINE_SQL)
  session_id uuid,
  task_id uuid,
  started_at timestamptz not null default now(),
  due_at timestamptz,                  -- when the product should act (timers, schedules)
  deadline_at timestamptz not null,    -- past this without completion: lost / stuck
  status text not null default 'running', -- running | completed | failed | lost | stuck
  completed_at timestamptz,
  latency_ms double precision,         -- the scenario's headline latency
  double boolean not null default false,  -- ran more than once (DB or model ledger)
  metrics jsonb not null default '{}',
  detail jsonb not null default '{}',
  next_check_at timestamptz not null default now(),
  checks integer not null default 0
);
create index if not exists occurrences_check_idx on occurrences (next_check_at) where status = 'running';
create index if not exists occurrences_type_idx on occurrences (type, started_at);

-- Model ledger, written by the fake model server (one row per model request).
create table if not exists model_requests (
  id bigserial primary key,
  directive_id text,
  step integer not null,
  kind text not null,
  aux boolean not null,
  tool text,
  at timestamptz not null
);
create index if not exists model_requests_directive_idx on model_requests (directive_id, step);

-- Long-lived chats reused for follow-up turns (like a person's ongoing chat).
create table if not exists pool_sessions (
  session_id uuid primary key,
  ws uuid not null,
  sandbox text not null,
  created_at timestamptz not null default now(),
  busy_until timestamptz not null default now(),
  turns integer not null default 0
);

-- Persistent schedules and their expected behaviour.
create table if not exists schedules (
  task_id uuid primary key,
  ws uuid not null,
  kind text not null,                  -- interval | calendar | calendar_tz | overlap_* | pause_resume
  spec jsonb not null,
  policy text,
  created_at timestamptz not null default now(),
  paused jsonb not null default '[]',  -- [[from_ms, to_ms|null], ...]
  status text not null default 'active',
  checked_until timestamptz
);

-- Periodic samples (DB load, stuck-work scan, invariant summary, workflow types).
create table if not exists samples (
  at timestamptz not null default now(),
  kind text not null,
  data jsonb not null
);
create index if not exists samples_kind_at_idx on samples (kind, at);

create table if not exists soak_log (
  at timestamptz not null default now(),
  level text not null,
  msg text not null,
  detail jsonb
);
