/**
 * Continuous soak exerciser for Opengeni (pre-merge soak of the Postgres
 * orchestrator). Runs in-cluster as one pod, forever, at a realistic 1x rate.
 *
 * Every workflow type is exercised through the public API (as a person or a
 * product would) and recorded per occurrence in the soak database
 * (soak/schema.sql): started, completed, failed, lost, stuck, double, latency.
 * Occurrences live in Postgres, not memory, so the exerciser can restart (or be
 * redeployed with a new image) without losing track of hour- and day-long
 * timers. Completion is checked against the application database (read-only)
 * and the fake model's durable ledger (model_requests).
 *
 *   bun soak/exerciser.ts run        # the continuous loop
 *   bun soak/exerciser.ts once <type> # start one occurrence of a scenario and exit
 *   bun soak/exerciser.ts tools      # print the agent tools the fake model saw
 *
 * Env: OPENGENI_API_URL, OPENGENI_ACCESS_KEY, SOAK_TENANTS (JSON file of
 * {name, workspaceId, token}), SOAK_DATABASE_URL, APP_DATABASE_URL (read-only
 * use), FAKE_MODEL_URL, SOAK_RUN (run label), SOAK_RATE (rate multiplier,
 * default 1), SOAK_SANDBOX (sandbox backend for sandbox scenarios, default
 * opensandbox; "none" disables them), SOAK_PG_WORKSPACES (comma list: the
 * Phase B cohort moved to Postgres), ENGINE_SQL (query returning the engine of
 * workspace $1; default: the deployment's OPENGENI_ORCHESTRATOR value),
 * SOAK_ONLY / SOAK_SKIP (comma lists of scenario types). For `once`:
 * SOAK_ONCE_TENANT (tenant name or workspace id) and SOAK_ONCE_SECONDS (timer
 * length), e.g. a 24-hour wait.days on a Postgres workspace:
 *   SOAK_ONCE_TENANT=lt-tenant-000 SOAK_ONCE_SECONDS=86400 bun soak/exerciser.ts once wait.days
 */
type Json = Record<string, any>;
const env = process.env;
const API = (env.OPENGENI_API_URL ?? "http://opengeni-api.opengeni.svc.cluster.local:8000").replace(/\/$/, "");
const KEY = env.OPENGENI_ACCESS_KEY ?? "";
const FAKE = (env.FAKE_MODEL_URL ?? "http://fake-model.opengeni-loadtest.svc.cluster.local:8080").replace(/\/$/, "");
const RUN = env.SOAK_RUN ?? "soak";
const RATE = Number(env.SOAK_RATE ?? 1);
const SANDBOX = env.SOAK_SANDBOX ?? "opensandbox";
const PG_COHORT = new Set((env.SOAK_PG_WORKSPACES ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const ONLY = new Set((env.SOAK_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const SKIP = new Set((env.SOAK_SKIP ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const DEFAULT_ENGINE = env.OPENGENI_ORCHESTRATOR ?? "temporal";

const SQL = (Bun as any).SQL;
// Pools larger than the checker's concurrency: Bun 1.3.5 SQL can hang every query when
// far more concurrent queries are queued than the pool has connections (seen 2026-12-09).
const soak = new SQL(env.SOAK_DATABASE_URL, { max: 16 });
const app = new SQL(env.APP_DATABASE_URL, { max: 16, connection: { default_transaction_read_only: "on", application_name: "soak-exerciser" } });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const now = () => Date.now();
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const uuid = () => crypto.randomUUID();
const MIN = 60_000;
const HOUR = 60 * MIN;
const say = (msg: string) => process.stderr.write(`[${new Date().toISOString().slice(0, 19)}Z] ${msg}\n`);
async function log(level: string, msg: string, detail?: Json) {
  say(`${level} ${msg}${detail ? " " + JSON.stringify(detail).slice(0, 400) : ""}`);
  try {
    await soak`insert into soak_log (level, msg, detail) values (${level}, ${msg}, ${detail ?? null})`;
  } catch {}
}

// ── deterministic-enough randomness (seeded per process) ────────────────────
let seed = Number(env.SOAK_SEED ?? Date.now() % 2 ** 31);
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const between = (a: number, b: number) => a + Math.floor(rand() * (b - a + 1));
const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;

// ── tenants ─────────────────────────────────────────────────────────────────
type Tenant = { name: string; workspaceId: string; token: string; cohort: string };
const tenants: Tenant[] = (JSON.parse(await Bun.file(env.SOAK_TENANTS ?? "/tenants/tenants.json").text()) as Tenant[]).map((t) => ({
  ...t,
  cohort: PG_COHORT.has(t.workspaceId) || PG_COHORT.has(t.name) ? "pg" : "control",
}));
if (!tenants.length) throw new Error("no tenants");
const tokenOf = new Map(tenants.map((t) => [t.workspaceId, t.token]));
const cohortOf = (ws: string) => tenants.find((t) => t.workspaceId === ws)?.cohort ?? "control";
const onceTenant = env.SOAK_ONCE_TENANT ? tenants.find((t) => t.name === env.SOAK_ONCE_TENANT || t.workspaceId === env.SOAK_ONCE_TENANT) : undefined;
if (env.SOAK_ONCE_TENANT && !onceTenant) throw new Error(`unknown tenant ${env.SOAK_ONCE_TENANT}`);
const tenant = () => onceTenant ?? pick(tenants);

// ── API ─────────────────────────────────────────────────────────────────────
let contract: string | null = null;
const apiStats = { calls: 0, errors: 0 };
async function api(op: string, method: string, path: string, body?: unknown, ws?: string): Promise<{ status: number; json: any; ms: number }> {
  const headers: Record<string, string> = { "content-type": "application/json", "x-opengeni-access-key": KEY };
  const wsId = ws ?? /\/v1\/workspaces\/([0-9a-f-]{36})/.exec(path)?.[1];
  const token = wsId ? tokenOf.get(wsId) : undefined;
  headers.authorization = `Bearer ${token ?? KEY}`;
  if (contract) headers["x-opengeni-api-contract"] = contract;
  const t0 = performance.now();
  let status = 0;
  let json: any = null;
  try {
    const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    status = res.status;
    const text = await res.text();
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text.slice(0, 300) };
    }
  } catch (error) {
    json = { error: String(error).slice(0, 300) };
  }
  const ms = performance.now() - t0;
  apiStats.calls++;
  apiLatency.push({ op, ms, status });
  if (json?.code === "API_CONTRACT_CHANGED" && json.apiContractRevision && contract !== json.apiContractRevision) {
    contract = json.apiContractRevision;
    return api(op, method, path, body, ws);
  }
  if (status === 0 || status >= 500 || status === 429) {
    apiStats.errors++;
    await log("warn", `api ${op} ${status}`, { path, detail: JSON.stringify(json).slice(0, 300) });
  }
  return { status, json, ms };
}
const apiLatency: Array<{ op: string; ms: number; status: number }> = [];

// ── directives for the fake model ───────────────────────────────────────────
type Step = { tool?: string; toolArgs?: Json; invokeName?: string; text?: string; ttfbMs?: number; streamMs?: number; chunks?: number };
function directive(id: string, d: Json & { steps?: Step[] }, label: string) {
  return `Soak ${label}. [[fake ${JSON.stringify({ id, ...d })}]]`;
}
const TOOLS = {
  wait: env.TOOL_WAIT ?? "wait_for_input",
  human: env.TOOL_HUMAN ?? "request_human_input",
  goalSet: env.TOOL_GOAL_SET ?? "goal_set",
  goalComplete: env.TOOL_GOAL_COMPLETE ?? "goal_complete",
  spawn: env.TOOL_SPAWN ?? "opengeni__session_create",
  shell: env.TOOL_SHELL ?? "exec_command",
};
const humanQuestion = (expiresInSeconds: number) => ({
  questions: [{ id: "q1", kind: "single_select", prompt: "Soak: proceed?", label: null, helpText: null, skillReview: null, secret: null, required: true, confirm: null, validation: null,
    options: [{ id: "yes", label: "Yes", description: null, recommended: true, preview: null }, { id: "no", label: "No", description: null, recommended: null, preview: null }] }],
  allowSkip: false,
  expiresInSeconds,
});

// ── occurrences ─────────────────────────────────────────────────────────────
type Occ = {
  id: string; type: string; ws: string; cohort: string; session_id: string | null; task_id: string | null;
  started_at: Date; due_at: Date | null; deadline_at: Date; status: string; metrics: Json; detail: Json; checks: number;
};
async function begin(o: { id?: string; type: string; ws: string; session?: string | null; task?: string | null; dueAt?: number | null; deadlineMs: number; detail?: Json; metrics?: Json; firstCheckMs?: number }) {
  const id = o.id ?? `${RUN}-${o.type}-${uuid().slice(0, 13)}`;
  // Phase B: the engine that owned the workspace when the work started (work spanning a move shows start→end engines).
  const detail = env.ENGINE_SQL ? { ...(o.detail ?? {}), engineAtStart: await engineOf(o.ws) } : o.detail;
  await soak`insert into occurrences (id, run, type, ws, cohort, session_id, task_id, due_at, deadline_at, detail, metrics, next_check_at)
    values (${id}, ${RUN}, ${o.type}, ${o.ws}, ${cohortOf(o.ws)}, ${o.session ?? null}, ${o.task ?? null},
      ${o.dueAt ? new Date(o.dueAt) : null}, ${new Date(now() + o.deadlineMs)}, ${detail ?? {}}, ${o.metrics ?? {}},
      ${new Date(now() + (o.firstCheckMs ?? 15_000))})
    on conflict (id) do nothing`;
  return id;
}
async function update(id: string, patch: { session?: string; metrics?: Json; detail?: Json; nextCheckMs?: number }) {
  await soak`update occurrences set
      session_id = coalesce(${patch.session ?? null}::uuid, session_id),
      metrics = metrics || ${patch.metrics ?? {}}::jsonb,
      detail = detail || ${patch.detail ?? {}}::jsonb,
      next_check_at = ${new Date(now() + (patch.nextCheckMs ?? 15_000))}
    where id = ${id}`;
}
async function engineOf(ws: string): Promise<string> {
  if (!env.ENGINE_SQL) return DEFAULT_ENGINE;
  try {
    const rows = await app.unsafe(env.ENGINE_SQL, [ws]);
    return String(Object.values(rows[0] ?? {})[0] ?? DEFAULT_ENGINE);
  } catch {
    return "unknown";
  }
}
async function finish(o: Occ, status: string, latencyMs: number | null, metrics: Json = {}, detail: Json = {}, double = false) {
  const engine = await engineOf(o.ws);
  await soak`update occurrences set status = ${status}, completed_at = now(), latency_ms = ${latencyMs},
      metrics = metrics || ${metrics}::jsonb, detail = detail || ${detail}::jsonb, engine = ${engine}, double = ${double}
    where id = ${o.id} and status = 'running'`;
}

// ── application database probes (read-only) ─────────────────────────────────
const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : null);
const diff = (a: Date | null | undefined, b: Date | null | undefined) => (a && b ? ms(b)! - ms(a)! : null);

/**
 * The turn a user message started, with its lifecycle timestamps. With a
 * clientEventId: the turn of that user message; without: the session's first
 * turn and its trigger event (a user message for new chats, a delivered system
 * update for scheduled runs and wakes).
 */
async function turnFacts(sessionId: string, clientEventId: string | null) {
  const rows = await app`
    with m as (
      select id, sequence, occurred_at from session_events
      where session_id = ${sessionId}
        and ((${clientEventId}::text is not null and type = 'user.message' and client_event_id = ${clientEventId})
          or (${clientEventId}::text is null and id = (select trigger_event_id from session_turns where session_id = ${sessionId} order by position limit 1)))
      order by sequence limit 1),
    t as (select st.id, st.status from session_turns st join m on st.trigger_event_id = m.id where st.session_id = ${sessionId}),
    e as (
      select e.type, e.occurred_at, e.sequence, e.payload from session_events e join t on e.turn_id = t.id where e.session_id = ${sessionId})
    select m.occurred_at as msg_at, m.sequence as msg_seq,
      (select count(*) from t)::int as turns_for_msg,
      (select id from t limit 1) as turn_id, (select status from t limit 1) as turn_status,
      (select count(*) from session_turn_attempts a join t on a.turn_id = t.id)::int as attempts,
      (select count(*) from session_turn_attempts a join t on a.turn_id = t.id where a.outcome = 'completed')::int as completed_attempts,
      (select count(*) from session_turn_attempts a join t on a.turn_id = t.id where a.outcome like 'interrupted%')::int as interrupted_attempts,
      (select min(occurred_at) from e where type = 'turn.queued') as queued_at,
      (select min(occurred_at) from e where type = 'turn.started') as started_at,
      (select max(occurred_at) from e where type = 'turn.started') as last_started_at,
      (select count(*) from e where type = 'turn.started')::int as starts,
      (select min(occurred_at) from e where type = 'agent.model.request') as model_at,
      (select min(occurred_at) from e where type = 'agent.model.request' and sequence > (select max(sequence) from e where type = 'turn.started')) as model_last_at,
      (select min(occurred_at) from e where type = 'agent.model.request' and payload->>'phase' = 'first_byte' and sequence > (select max(sequence) from e where type = 'turn.started')) as first_byte_at,
      (select json_object_agg(p, ms) from (select payload->>'phase' as p, sum((payload->>'durationMs')::float8) as ms
         from session_events e2 join t on e2.turn_id = t.id where e2.session_id = ${sessionId} and e2.type = 'turn.startup.phase.completed'
           and e2.sequence > coalesce((select max(sequence) from e where type = 'turn.started'), 0) group by 1) ph) as phases,
      (select max(occurred_at) from e where type in ('turn.completed','turn.failed','turn.cancelled')) as ended_at,
      (select type from e where type in ('turn.completed','turn.failed','turn.cancelled') order by sequence desc limit 1) as terminal
    from m`;
  return rows[0] as Json | undefined;
}
async function eventsAfter(sessionId: string, afterSeq: number, types: string[]) {
  return (await app`select type, occurred_at, sequence, turn_id, payload from session_events
      where session_id = ${sessionId} and sequence > ${afterSeq} and type in ${app(types)} order by sequence`) as Json[];
}
/** Model ledger: requests per step for a directive id (first requests = step 0, non-auxiliary). */
async function ledgerOf(id: string) {
  const rows = (await soak`select step, count(*)::int as n, min(at) as first_at from model_requests where directive_id = ${id} and not aux group by step order by step`) as Json[];
  return { steps: Object.fromEntries(rows.map((r) => [r.step, r.n])), firstAt: rows[0]?.first_at ?? null };
}

// ── session helpers ─────────────────────────────────────────────────────────
async function createSession(ws: string, text: string, opts: { sandbox?: string; title?: string; metadata?: Json } = {}) {
  const body: Json = {
    initialMessage: text,
    sandboxBackend: opts.sandbox ?? "none",
    metadata: { soakRun: RUN, ...(opts.metadata ?? {}) },
  };
  if (opts.title) body.title = opts.title;
  const r = await api("create_session", "POST", `/v1/workspaces/${ws}/sessions`, body);
  return { id: (r.json?.id ?? r.json?.session?.id ?? null) as string | null, status: r.status, ms: r.ms, json: r.json };
}
async function sendMessage(ws: string, sid: string, clientEventId: string, text: string) {
  return api("send_message", "POST", `/v1/workspaces/${ws}/sessions/${sid}/events`, { type: "user.message", clientEventId, payload: { text } });
}

/** Client-side stream for time to first streamed event (stage 8), closed at the first delta or after maxMs. */
async function firstDelta(ws: string, sid: string, afterSeq: number, maxMs: number): Promise<number | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), maxMs);
  try {
    const headers: Record<string, string> = { "x-opengeni-access-key": KEY, authorization: `Bearer ${tokenOf.get(ws) ?? KEY}`, accept: "text/event-stream" };
    if (contract) headers["x-opengeni-api-contract"] = contract;
    const res = await fetch(`${API}/v1/workspaces/${ws}/sessions/${sid}/events/stream?after=${afterSeq}`, { headers, signal: ctrl.signal });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return null;
      buf += dec.decode(value, { stream: true });
      if (buf.includes("event: agent.message.delta") || buf.includes("event: agent.message\n")) return now();
      if (buf.length > 200_000) buf = buf.slice(-1000);
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

// Pool of long-lived chats per workspace (follow-up turns, sandbox turns).
async function poolSession(sandbox: string): Promise<{ sid: string; ws: string } | null> {
  const rows = (await soak`update pool_sessions set busy_until = now() + interval '20 minutes', turns = turns + 1
      where session_id = (select session_id from pool_sessions where sandbox = ${sandbox} and busy_until < now() order by random() limit 1 for update skip locked)
      returning session_id, ws`) as Json[];
  if (rows[0]) return { sid: rows[0].session_id, ws: rows[0].ws };
  const max = sandbox === "none" ? 6 * tenants.length : Number(env.SOAK_SANDBOX_POOL ?? 12);
  const [{ n }] = (await soak`select count(*)::int as n from pool_sessions where sandbox = ${sandbox}`) as Json[];
  if (n >= max) return null;
  const t = tenant();
  const id = `${RUN}-pool-${uuid().slice(0, 13)}`;
  const s = await createSession(t.workspaceId, directive(id, { ttfbMs: 200, streamMs: 1000, chunks: 4 }, "pool chat"), { sandbox, metadata: { soakPool: true } });
  if (!s.id) return null;
  await soak`insert into pool_sessions (session_id, ws, sandbox, busy_until) values (${s.id}, ${t.workspaceId}, ${sandbox}, now() + interval '2 minutes')`;
  return null; // usable after its first turn
}
async function releasePool(sid: string, afterMs = 0) {
  await soak`update pool_sessions set busy_until = ${new Date(now() + afterMs)} where session_id = ${sid}`;
}

// ── scenarios ───────────────────────────────────────────────────────────────
type Check = { status?: "completed" | "failed" | "stuck"; latency?: number | null; metrics?: Json; detail?: Json; double?: boolean; nextCheckMs?: number };
type Scenario = { type: string; perHour: number; start: () => Promise<void>; check: (o: Occ) => Promise<Check> };

/**
 * Generic check of a directive-driven turn: terminal state, stage timings,
 * exactly one turn for the message, model ledger first request exactly once.
 * `expectStarts`: legitimate turn.started count (resumed human input / pause = 2).
 */
async function checkTurn(o: Occ, opts: { clientEventId: string | null; expectStarts?: number; expectFirst?: number; terminalOk?: string[] } = { clientEventId: null }): Promise<Check> {
  if (!o.session_id) return { status: "failed", detail: { reason: "no session" } };
  const f = await turnFacts(o.session_id, opts.clientEventId);
  if (!f) return { nextCheckMs: 15_000 };
  if (!f.terminal) return { nextCheckMs: f.started_at ? 10_000 : 5_000, metrics: { turnStatus: f.turn_status } };
  const ledger = await ledgerOf(o.id);
  const first = ledger.steps[0] ?? 0;
  // Double execution: two turns for one message, two attempts that both
  // completed, or more first model requests than attempts (an attempt whose
  // model work ran twice). A recoverable failure and its retry attempt are a
  // retry, not a double; retries are counted separately.
  const double = f.turns_for_msg > 1 || f.completed_attempts > 1 || first > Math.max(f.attempts, opts.expectFirst ?? 1);
  const ok = (opts.terminalOk ?? ["turn.completed"]).includes(f.terminal);
  const phases: Json = {};
  for (const [k, v] of Object.entries((f.phases ?? {}) as Json)) phases[`phase_${k}Ms`] = Math.round(Number(v));
  const metrics = {
    apiAcceptMs: o.metrics.apiMs ?? null,
    dispatchMs: diff(f.msg_at, f.started_at),
    queuedMs: diff(f.msg_at, f.queued_at),
    startToModelMs: diff(f.last_started_at, f.model_last_at),
    firstByteMs: diff(f.model_last_at, f.first_byte_at),
    modelLedgerMs: f.started_at && ledger.firstAt ? ms(ledger.firstAt)! - ms(f.started_at)! : null,
    turnMs: diff(f.msg_at, f.ended_at),
    ttfeMs: o.metrics.firstDeltaAt && o.metrics.sentAt ? o.metrics.firstDeltaAt - o.metrics.sentAt : null,
    starts: f.starts, attempts: f.attempts, retries: Math.max(0, f.attempts - 1), interruptedAttempts: f.interrupted_attempts,
    turnsForMsg: f.turns_for_msg, modelFirstRequests: first, ledgerSteps: ledger.steps, ...phases,
  };
  return { status: ok ? "completed" : "failed", latency: metrics.turnMs, metrics, detail: { terminal: f.terminal }, double };
}

/** Plain new chat: one turn, a streamed answer, a generated title. */
const turnPlain: Scenario = {
  type: "turn.plain", perHour: 240,
  async start() {
    const t = tenant();
    const id = `${RUN}-plain-${uuid().slice(0, 13)}`;
    const d = { ttfbMs: between(200, 1500), streamMs: between(2000, 20_000), chunks: 12 };
    const sentAt = now();
    const s = await createSession(t.workspaceId, directive(id, d, "new chat"));
    await begin({ id, type: this.type, ws: t.workspaceId, session: s.id, deadlineMs: 15 * MIN, metrics: { apiMs: s.ms, sentAt, apiStatus: s.status } });
    if (!s.id) return;
    const first = await firstDelta(t.workspaceId, s.id, 0, 3 * MIN);
    if (first) await update(id, { metrics: { firstDeltaAt: first }, nextCheckMs: 5000 });
  },
  check: (o) => checkTurn(o, { clientEventId: null }),
};

/** Title generation of every new chat (sessionTitleWorkflow). */
const titleGen: Scenario = {
  type: "title", perHour: 0, // started by checkTitle for each plain chat
  async start() {},
  async check(o) {
    const rows = (await app`select title, title_source, created_at,
        (select min(occurred_at) from session_events e where e.session_id = sessions.id and e.type = 'session.title_set') as title_at,
        (select count(*) from session_events e where e.session_id = sessions.id and e.type = 'session.title_set')::int as title_sets
      from sessions where id = ${o.session_id}`) as Json[];
    const r = rows[0];
    if (!r) return { status: "failed", detail: { reason: "session gone" } };
    // Latency: session created → first generated title event.
    if (r.title && r.title_source && r.title_source !== "user" && r.title_at)
      return { status: "completed", latency: ms(r.title_at)! - ms(r.created_at)!, metrics: { titleMs: ms(r.title_at)! - ms(r.created_at)!, titleSets: r.title_sets }, detail: { source: r.title_source } };
    return { nextCheckMs: 20_000 };
  },
};

/** Follow-up turn in an existing chat (the bulk of real traffic). */
function followUp(type: string, perHour: number, sandbox: string, make: (id: string) => { text: string; expectStarts?: number }, deadlineMs: number): Scenario {
  return {
    type, perHour,
    async start() {
      const p = await poolSession(sandbox);
      if (!p) return;
      const id = `${RUN}-${type.replace(/\W/g, "")}-${uuid().slice(0, 13)}`;
      const { text } = make(id);
      const sentAt = now();
      const r = await sendMessage(p.ws, p.sid, `${id}-msg`, text);
      await begin({ id, type, ws: p.ws, session: p.sid, deadlineMs, metrics: { apiMs: r.ms, sentAt, apiStatus: r.status }, detail: { msgSeq: r.json?.sequence ?? null } });
      if (r.status >= 300) {
        await releasePool(p.sid);
        await update(id, { detail: { rejected: r.status, body: JSON.stringify(r.json).slice(0, 200) }, nextCheckMs: 0 });
        return;
      }
      // Stage 8: first streamed event at the client, on the session's event stream.
      const first = await firstDelta(p.ws, p.sid, Number(r.json?.sequence ?? 0), 3 * MIN);
      if (first) await update(id, { metrics: { firstDeltaAt: first }, nextCheckMs: 5_000 });
    },
    async check(o) {
      if (o.detail.rejected) return { status: "failed", detail: { reason: `send rejected ${o.detail.rejected}` } };
      const c = await checkTurn(o, { clientEventId: `${o.id}-msg`, expectStarts: make(o.id).expectStarts });
      if (c.status) await releasePool(o.session_id!, between(5_000, 60_000));
      return c;
    },
  };
}
const turnFollow = followUp("turn.followup", 700, "none", (id) => ({ text: directive(id, { ttfbMs: between(200, 2000), streamMs: between(3000, 45_000), chunks: 20 }, "follow-up") }), 15 * MIN);
const turnLong = followUp("turn.long", 50, "none", (id) => ({ text: directive(id, { ttfbMs: 1000, streamMs: between(3 * MIN, 6 * MIN), chunks: 120 }, "long turn") }), 25 * MIN);
const turnSandbox = followUp("turn.sandbox", 120, SANDBOX, (id) => ({
  text: directive(id, { steps: [{ tool: TOOLS.shell, toolArgs: { cmd: `echo soak-${id} && uname -sr && df -h /workspace | tail -1` } }, { text: "Ran the command.", streamMs: 1500, chunks: 4 }] }, "sandbox command"),
}), 20 * MIN);

/** Human input: answered by the exerciser, or left to expire. */
function humanInput(type: string, perHour: number, answer: boolean): Scenario {
  return {
    type, perHour,
    async start() {
      const t = tenant();
      const id = `${RUN}-${answer ? "hia" : "hie"}-${uuid().slice(0, 13)}`;
      const expires = answer ? 3600 : between(120, 900);
      const s = await createSession(t.workspaceId, directive(id, { steps: [{ tool: TOOLS.human, toolArgs: humanQuestion(expires) }, { text: "Thanks, continuing.", streamMs: 1000 }] }, answer ? "human input answered" : "human input expiry"));
      await begin({ id, type, ws: t.workspaceId, session: s.id, dueAt: answer ? null : now() + expires * 1000, deadlineMs: (answer ? 30 * MIN : expires * 1000 + 20 * MIN), detail: { expires, answerAfterMs: answer ? between(5_000, 120_000) : null } });
    },
    async check(o) {
      if (!o.session_id) return { status: "failed", detail: { reason: "no session" } };
      const req = ((await app`select id, status, expires_at, created_at, updated_at from session_human_input_requests where session_id = ${o.session_id} order by created_at limit 1`) as Json[])[0];
      if (!req) return { nextCheckMs: 10_000 };
      if (answer && !o.detail.answeredAt && req.status === "pending") {
        if (now() - ms(req.created_at)! < o.detail.answerAfterMs) return { nextCheckMs: 5_000 };
        const r = await api("human_input_answer", "POST", `/v1/workspaces/${o.ws}/sessions/${o.session_id}/events`, {
          type: "user.humanInputResponse", clientEventId: `${o.id}-answer`, payload: { requestId: req.id, response: { outcome: "answered", answers: [{ questionId: "q1", values: ["yes"] }] } },
        });
        return { metrics: { answerApiMs: r.ms, answerStatus: r.status }, detail: { answeredAt: now() }, nextCheckMs: 5_000 };
      }
      // The turn resumes (a second execution generation) and completes.
      const rows = await eventsAfter(o.session_id, 0, ["user.humanInputResponse", "turn.started", "turn.completed", "turn.failed", "turn.cancelled"]);
      const resp = rows.find((e) => e.type === "user.humanInputResponse");
      const terminalAfter = resp ? rows.find((e) => e.sequence > resp.sequence && e.type.startsWith("turn.") && e.type !== "turn.started") : null;
      if (!terminalAfter) return { nextCheckMs: answer ? 5_000 : 30_000, metrics: { requestStatus: req.status } };
      const ledger = await ledgerOf(o.id);
      const resumedAt = rows.find((e) => resp && e.sequence > resp.sequence && e.type === "turn.started")?.occurred_at ?? null;
      const metrics: Json = {
        responseToResumeMs: diff(resp?.occurred_at, resumedAt),
        expiryLatenessMs: !answer && req.expires_at && resp ? ms(resp.occurred_at)! - ms(req.expires_at)! : null,
        requestStatus: req.status, ledgerSteps: ledger.steps,
      };
      const double = (ledger.steps[0] ?? 0) > 1 || (ledger.steps[1] ?? 0) > 1;
      const latency = answer ? diff(resp?.occurred_at, terminalAfter.occurred_at) : metrics.expiryLatenessMs;
      return { status: terminalAfter.type === "turn.completed" ? "completed" : "failed", latency, metrics, double, detail: { terminal: terminalAfter.type } };
    },
  };
}

/** Timers: wait_for_input with a timeout; the session wakes and runs a follow-up turn. */
function timer(type: string, perHour: number, minS: number, maxS: number): Scenario {
  return {
    type, perHour,
    async start() {
      const t = tenant();
      const id = `${RUN}-${type.replace(/\W/g, "")}-${uuid().slice(0, 13)}`;
      const seconds = env.SOAK_ONCE_SECONDS ? Number(env.SOAK_ONCE_SECONDS) : between(minS, maxS);
      const s = await createSession(t.workspaceId, directive(id, { steps: [{ tool: TOOLS.wait, toolArgs: { reason: `Soak timer ${seconds}s.`, timeoutSeconds: seconds, reply: "Waiting." } }, { text: "Woke up.", streamMs: 500 }] }, `timer ${seconds}s`));
      await begin({ id, type, ws: t.workspaceId, session: s.id, dueAt: now() + seconds * 1000, deadlineMs: seconds * 1000 + 30 * MIN, detail: { seconds }, firstCheckMs: 30_000 });
    },
    async check(o) {
      if (!o.session_id) return { status: "failed", detail: { reason: "no session" } };
      const rows = await eventsAfter(o.session_id, 0, ["session.wait.started", "session.wait.finished", "turn.started", "turn.completed", "turn.failed"]);
      const started = rows.find((e) => e.type === "session.wait.started");
      const finished = rows.find((e) => e.type === "session.wait.finished");
      const dueIn = ms(o.due_at)! - now();
      if (!finished) return { nextCheckMs: dueIn > 10 * MIN ? Math.min(dueIn - 5 * MIN, HOUR) : 20_000, metrics: { waitStarted: !!started } };
      const wakeTurnStart = rows.find((e) => e.sequence > finished.sequence && e.type === "turn.started");
      const wakeTurnEnd = rows.find((e) => e.sequence > finished.sequence && (e.type === "turn.completed" || e.type === "turn.failed"));
      if (!wakeTurnEnd) return { nextCheckMs: 15_000 };
      const deadline = ms(started?.payload?.deadlineAt) ?? ms(o.due_at)!;
      const ledger = await ledgerOf(o.id);
      const metrics = { timerLatenessMs: ms(finished.occurred_at)! - deadline, wakeToTurnMs: diff(finished.occurred_at, wakeTurnStart?.occurred_at), outcome: finished.payload?.outcome ?? null, ledgerSteps: ledger.steps };
      const double = (ledger.steps[0] ?? 0) > 1 || rows.filter((e) => e.type === "session.wait.finished").length > 1;
      return { status: wakeTurnEnd.type === "turn.completed" ? "completed" : "failed", latency: metrics.timerLatenessMs, metrics, double };
    },
  };
}

/** Child session via the session_create tool; the parent is woken when it finishes. */
const childSession: Scenario = {
  type: "child.session", perHour: 30,
  async start() {
    const t = tenant();
    const id = `${RUN}-child-${uuid().slice(0, 13)}`;
    const childText = directive(`${id}-c`, { ttfbMs: 300, streamMs: between(2000, 20_000), chunks: 6 }, "child task");
    // session_create is a deferred tool: load it with tool_search, then call it (directly or through tool_invoke).
    const s = await createSession(t.workspaceId, directive(id, {
      steps: [
        { tool: "tool_search", toolArgs: { query: "", names: [TOOLS.spawn] } },
        { tool: `${TOOLS.spawn}|tool_invoke`, invokeName: TOOLS.spawn, toolArgs: { initialMessage: childText, title: "Soak child" } },
        { text: "Started a child.", streamMs: 500 },
      ],
      wakeSteps: [{ text: "Child finished; noted.", streamMs: 300 }],
    }, "parent with child"));
    await begin({ id, type: this.type, ws: t.workspaceId, session: s.id, deadlineMs: 30 * MIN });
  },
  async check(o) {
    if (!o.session_id) return { status: "failed", detail: { reason: "no session" } };
    const child = ((await app`select id, created_at from sessions where parent_session_id = ${o.session_id} order by created_at limit 1`) as Json[])[0];
    if (!child) return { nextCheckMs: 10_000 };
    const cf = await turnFacts(child.id, null);
    if (!cf?.terminal) return { nextCheckMs: 10_000 };
    // Parent wake after the child's result: a later parent turn starts.
    const parentTurns = (await app`select st.id, st.source, st.created_at, st.status from session_turns st where st.session_id = ${o.session_id} order by st.position`) as Json[];
    const wake = parentTurns.find((t) => ms(t.created_at)! >= ms(cf.ended_at)! - 1000 && t !== parentTurns[0]);
    if (!wake && now() - ms(cf.ended_at)! < 5 * MIN) return { nextCheckMs: 10_000 };
    const ledger = await ledgerOf(`${o.id}-c`);
    const metrics = { childDispatchMs: diff(cf.msg_at, cf.started_at), childTurnMs: diff(cf.msg_at, cf.ended_at), parentWakeMs: wake ? ms(wake.created_at)! - ms(cf.ended_at)! : null, parentWoken: !!wake, childLedger: ledger.steps };
    return { status: cf.terminal === "turn.completed" ? "completed" : "failed", latency: metrics.childTurnMs, metrics, double: (ledger.steps[0] ?? 0) > 1 || cf.turns_for_msg > 1 };
  },
};

/** Goal with an automatic continuation turn that completes it. */
const goalContinuation: Scenario = {
  type: "goal.continuation", perHour: 20,
  async start() {
    const t = tenant();
    const id = `${RUN}-goal-${uuid().slice(0, 13)}`;
    // First turn sets the goal; the automatic continuation turn completes it.
    const steps: Step[] = [
      { tool: TOOLS.goalSet, toolArgs: { text: `Soak goal ${id}: finish in a continuation turn.`, successCriteria: "A continuation turn calls goal_complete." } },
      { text: "Goal set; continuing later.", streamMs: 500 },
    ];
    const wakeSteps: Step[] = [
      { tool: TOOLS.goalComplete, toolArgs: { evidence: "Soak continuation ran." } },
      { text: "Goal complete.", streamMs: 300 },
    ];
    const s = await createSession(t.workspaceId, directive(id, { steps, wakeSteps }, "goal"));
    await begin({ id, type: this.type, ws: t.workspaceId, session: s.id, deadlineMs: 30 * MIN });
  },
  async check(o) {
    if (!o.session_id) return { status: "failed", detail: { reason: "no session" } };
    const rows = await eventsAfter(o.session_id, 0, ["goal.set", "goal.continuation", "goal.completed", "turn.started"]);
    const set = rows.find((e) => e.type === "goal.set");
    const done = rows.find((e) => e.type === "goal.completed");
    if (!done) return { nextCheckMs: 15_000, metrics: { goalSet: !!set, continuations: rows.filter((e) => e.type === "goal.continuation").length } };
    const ledger = await ledgerOf(o.id);
    const cont = rows.find((e) => e.type === "goal.continuation");
    return { status: "completed", latency: diff(set?.occurred_at, done.occurred_at), metrics: { continuationDelayMs: diff(set?.occurred_at, cont?.occurred_at), turns: rows.filter((e) => e.type === "turn.started").length, ledgerSteps: ledger.steps }, double: Object.values(ledger.steps).some((n: any) => n > 1) };
  },
};

/** Stop a running turn (pause) and resume it; the re-run answers quickly. */
const cancelTurn: Scenario = {
  type: "cancel", perHour: 30,
  async start() {
    const t = tenant();
    const id = `${RUN}-cancel-${uuid().slice(0, 13)}`;
    const s = await createSession(t.workspaceId, directive(id, { ttfbMs: 300, streamMs: 120_000, chunks: 240, onRepeat: { ttfbMs: 100, streamMs: 300, chunks: 2 } }, "turn to stop"));
    await begin({ id, type: this.type, ws: t.workspaceId, session: s.id, deadlineMs: 20 * MIN, detail: { stopAfterMs: between(3_000, 20_000) }, firstCheckMs: 3_000 });
  },
  async check(o) {
    if (!o.session_id) return { status: "failed", detail: { reason: "no session" } };
    const rows = await eventsAfter(o.session_id, 0, ["turn.started", "session.queue.changed", "turn.completed", "turn.failed", "turn.cancelled"]);
    const started = rows.find((e) => e.type === "turn.started");
    if (!started) return { nextCheckMs: 3_000 };
    if (!o.detail.pausedAt) {
      if (now() - ms(started.occurred_at)! < o.detail.stopAfterMs) return { nextCheckMs: 2_000 };
      const at = now();
      const r = await api("control_pause", "POST", `/v1/workspaces/${o.ws}/sessions/${o.session_id}/control`, { action: "pause", clientEventId: `${o.id}-pause` });
      return { detail: { pausedAt: at, pauseStatus: r.status }, metrics: { pauseApiMs: r.ms }, nextCheckMs: 1_000 };
    }
    const quiesced = rows.find((e) => e.type === "session.queue.changed" && e.payload?.operation === "attempt_quiesced");
    if (!quiesced && now() - o.detail.pausedAt < 3 * MIN) return { nextCheckMs: 1_000 };
    if (!o.detail.resumedAt) {
      const r = await api("control_resume", "POST", `/v1/workspaces/${o.ws}/sessions/${o.session_id}/control`, { action: "resume", clientEventId: `${o.id}-resume` });
      return { detail: { resumedAt: now(), resumeStatus: r.status, stoppedAt: ms(quiesced?.occurred_at) }, nextCheckMs: 3_000 };
    }
    const end = rows.find((e) => e.type === "turn.completed" || e.type === "turn.failed" || e.type === "turn.cancelled");
    if (!end) return { nextCheckMs: 5_000 };
    const ledger = await ledgerOf(o.id);
    const stopMs = o.detail.stoppedAt ? o.detail.stoppedAt - o.detail.pausedAt : null;
    // Pause + resume makes two attempts; a worker shutdown (rolling deploy) or
    // a dead worker adds sequential ones. Double = more than one completed
    // attempt, or more first-step model calls than attempts.
    const f = await turnFacts(o.session_id, null);
    const attempts = f?.attempts ?? 2;
    return { status: end.type === "turn.completed" ? "completed" : "failed", latency: stopMs, metrics: { cancelToStopMs: stopMs, starts: rows.filter((e) => e.type === "turn.started").length, attempts, ledgerSteps: ledger.steps }, double: (f?.completed_attempts ?? 0) > 1 || (ledger.steps[0] ?? 0) > Math.max(attempts, 2) };
  },
};

/** Archive a finished chat, then restore it; history must survive. */
const archiveRestore: Scenario = {
  type: "archive.restore", perHour: 15,
  async start() {
    const t = tenant();
    const id = `${RUN}-arch-${uuid().slice(0, 13)}`;
    const s = await createSession(t.workspaceId, directive(id, { ttfbMs: 200, streamMs: 1000 }, "chat to archive"));
    await begin({ id, type: this.type, ws: t.workspaceId, session: s.id, deadlineMs: 2 * HOUR, firstCheckMs: 30_000 });
  },
  async check(o) {
    if (!o.session_id) return { status: "failed", detail: { reason: "no session" } };
    const s = ((await app`select archived_at, content_archive_state, content_archived_at, content_restore_requested_at, updated_at, (select count(*) from session_events e where e.session_id = sessions.id)::int as events from sessions where id = ${o.session_id}`) as Json[])[0];
    if (!s) return { status: "failed", detail: { reason: "session gone" } };
    if (!o.detail.archiveAt) {
      const f = await turnFacts(o.session_id, null);
      if (!f?.terminal) return { nextCheckMs: 15_000 };
      const r = await api("archive", "PUT", `/v1/workspaces/${o.ws}/sessions/${o.session_id}/archive`, { archived: true });
      return { detail: { archiveAt: now(), archiveStatus: r.status, eventsBefore: s.events }, nextCheckMs: 30_000 };
    }
    if (!o.detail.restoreAt) {
      // Wait for the content archive (sessionArchiveRequestWorkflow) when the product does one; restore after at most 30 min.
      if (s.content_archive_state !== "archived" && now() - o.detail.archiveAt < 30 * MIN) return { nextCheckMs: 60_000, detail: { contentState: s.content_archive_state } };
      const r = await api("unarchive", "PUT", `/v1/workspaces/${o.ws}/sessions/${o.session_id}/archive`, { archived: false });
      return { detail: { restoreAt: now(), restoreStatus: r.status, contentArchived: s.content_archive_state === "archived", contentArchivedMs: s.content_archived_at ? ms(s.content_archived_at)! - o.detail.archiveAt : null }, nextCheckMs: 3_000 };
    }
    // Restored: not archived and no content archive state (content_restore_requested_at stays as history).
    if (s.archived_at || s.content_archive_state) return { nextCheckMs: 3_000, metrics: { contentState: s.content_archive_state } };
    const r = await api("events_after_restore", "GET", `/v1/workspaces/${o.ws}/sessions/${o.session_id}/events?limit=200`);
    const n = Array.isArray(r.json) ? r.json.length : Array.isArray(r.json?.events) ? r.json.events.length : null;
    // Restore latency: the row's last update (restore completion) after the restore request; else the check time.
    const restoredAt = ms(s.updated_at)! >= o.detail.restoreAt ? ms(s.updated_at)! : now();
    return { status: r.status === 200 && n !== null && n > 0 ? "completed" : "failed", latency: restoredAt - o.detail.restoreAt, metrics: { restoreMs: restoredAt - o.detail.restoreAt, eventsAfter: n, eventsBefore: o.detail.eventsBefore, contentArchivedMs: o.detail.contentArchivedMs ?? null } };
  },
};

/** Knowledge entry save → indexing (knowledgeIndexingWorkflow). */
const knowledgeIndex: Scenario = {
  type: "knowledge.index", perHour: 20,
  async start() {
    const t = tenant();
    const id = `${RUN}-kn-${uuid().slice(0, 13)}`;
    const r = await api("knowledge_save", "POST", `/v1/workspaces/${t.workspaceId}/knowledge/entries`, {
      operationId: uuid(), expectedVersion: 0, entry: { title: `Soak fact ${id}`, kind: "fact", content: `The soak exerciser saved ${id} at ${iso(now())}.` },
    });
    const entryId = r.json?.entry?.id ?? r.json?.entryId ?? r.json?.id ?? null;
    await begin({ id, type: this.type, ws: t.workspaceId, deadlineMs: 30 * MIN, firstCheckMs: 5_000, detail: { entryId, saveStatus: r.status, body: r.status >= 300 ? JSON.stringify(r.json).slice(0, 300) : undefined }, metrics: { apiMs: r.ms } });
  },
  async check(o) {
    if (!o.detail.entryId) return { status: "failed", detail: { reason: `save ${o.detail.saveStatus}` } };
    // knowledge_index_jobs has no completion timestamp: the check polls every 5 s (latency granularity).
    const rows = (await app.unsafe(env.KNOWLEDGE_INDEXED_SQL ?? `select case when state = 'ready' then now() end as indexed_at, state, attempts, last_failure from knowledge_index_jobs where entry_id = $1 order by generation desc limit 1`, [o.detail.entryId]).catch((e: unknown) => [{ error: String(e).slice(0, 200) }])) as Json[];
    if (rows[0]?.error) return { status: "failed", detail: { reason: rows[0].error } };
    const at = rows[0]?.indexed_at ?? null;
    if (!at) return { nextCheckMs: 5_000, metrics: { jobState: rows[0]?.state ?? null, attempts: rows[0]?.attempts ?? null } };
    return { status: "completed", latency: ms(at as Date)! - ms(o.started_at)! };
  },
};

/** Document indexing: a knowledge drop (raw text) is stored, parsed, chunked and embedded (documentIndexWorkflow). */
const documentIndex: Scenario = {
  type: "document.index", perHour: 20,
  async start() {
    const t = tenant();
    const id = `${RUN}-doc-${uuid().slice(0, 13)}`;
    const text = Array.from({ length: between(3, 12) }, (_, i) => `Section ${i + 1} of soak document ${id}. The orchestrator soak checks that indexing completes exactly once.`).join("\n\n");
    const r = await api("knowledge_drop", "POST", `/v1/workspaces/${t.workspaceId}/knowledge/drops`, { text, title: `Soak document ${id}` });
    const documentId = r.json?.id ?? r.json?.document?.id ?? null;
    await begin({ id, type: this.type, ws: t.workspaceId, deadlineMs: 30 * MIN, firstCheckMs: 3_000, detail: { documentId, dropStatus: r.status, body: r.status >= 300 ? JSON.stringify(r.json).slice(0, 300) : undefined }, metrics: { apiMs: r.ms } });
  },
  async check(o) {
    if (!o.detail.documentId) return { status: "failed", detail: { reason: `drop ${o.detail.dropStatus}` } };
    const d = ((await app`select status, indexed_at, chunk_count, error, updated_at from documents where id = ${o.detail.documentId}`) as Json[])[0];
    if (!d) return { status: "failed", detail: { reason: "document gone" } };
    if (d.status === "failed") return { status: "failed", detail: { reason: String(d.error ?? "failed").slice(0, 200) } };
    if (d.status !== "ready") return { nextCheckMs: 3_000, metrics: { docStatus: d.status } };
    return { status: "completed", latency: ms(d.indexed_at ?? d.updated_at)! - ms(o.started_at)!, metrics: { chunks: d.chunk_count } };
  },
};

/**
 * Recordings without audio: import a meeting transcript
 * (recordingImportedSummaryWorkflow runs; its summary chat starts only on a
 * subscription model, so with the fake metered model it records
 * "no_subscription" and ends), then delete the meeting after a while
 * (recordingDeletionWorkflow). Live audio capture and speech-to-text are not
 * exercised (no audio provider in the test environment).
 */
const recording: Scenario = {
  type: "recording", perHour: 10,
  async start() {
    const t = tenant();
    const id = `${RUN}-rec-${uuid().slice(0, 13)}`;
    const segments = Array.from({ length: between(4, 12) }, (_, i) => ({ startMilliseconds: i * 15_000, speaker: i % 2 ? "Kari" : "Ola", text: `Soak meeting ${id}, point ${i + 1}: the orchestrator handled the timer.` }));
    const r = await api("recording_import", "POST", `/v1/workspaces/${t.workspaceId}/recordings/import-transcript`, { title: `Soak meeting ${id}`, segments, language: "en" });
    await begin({ id, type: this.type, ws: t.workspaceId, deadlineMs: 40 * MIN, firstCheckMs: 10_000, detail: { recordingId: r.json?.id ?? null, importStatus: r.status, deleteAfterMs: between(30_000, 5 * MIN), body: r.status >= 300 ? JSON.stringify(r.json).slice(0, 300) : undefined }, metrics: { apiMs: r.ms } });
  },
  async check(o) {
    const rid = o.detail.recordingId;
    if (!rid) return { status: "failed", detail: { reason: `import ${o.detail.importStatus}` } };
    const rec = ((await app`select state, updated_at, audio_deleted_at, error_code from recordings where id = ${rid}`) as Json[])[0];
    if (!o.detail.deleteAt) {
      if (now() - ms(o.started_at)! < o.detail.deleteAfterMs) return { nextCheckMs: 10_000, metrics: { recState: rec?.state ?? null } };
      const r = await api("recording_delete", "DELETE", `/v1/workspaces/${o.ws}/recordings/${rid}`);
      if (r.status >= 300) return { status: "failed", detail: { reason: `delete ${r.status}`, body: JSON.stringify(r.json).slice(0, 200) } };
      return { nextCheckMs: 5_000, detail: { deleteAt: now(), deleteStatus: r.status } };
    }
    if (rec && rec.state !== "deleted") return { nextCheckMs: 5_000, metrics: { recStateAfterDelete: rec.state } };
    return { status: "completed", latency: now() - o.detail.deleteAt, metrics: { deletionMs: now() - o.detail.deleteAt } };
  },
};

/** One-off scheduled task (once) firing a new chat; fire delay from runAt. */
const scheduleOnce: Scenario = {
  type: "schedule.once", perHour: 30,
  async start() {
    const t = tenant();
    const id = `${RUN}-once-${uuid().slice(0, 13)}`;
    const runAt = Math.ceil((now() + between(3, 30) * MIN) / 1000) * 1000;
    const r = await api("create_schedule", "POST", `/v1/workspaces/${t.workspaceId}/scheduled-tasks`, {
      name: `soak once ${id}`, status: "active", schedule: { type: "once", runAt: iso(runAt), timeZone: "UTC" },
      runMode: "new_session_per_run", overlapPolicy: "allow_concurrent",
      agentConfig: { prompt: directive(id, { ttfbMs: 200, streamMs: 1000 }, "scheduled once"), resources: [], tools: [], sandboxBackend: "none" },
    });
    await begin({ id, type: this.type, ws: t.workspaceId, task: r.json?.id ?? null, dueAt: runAt, deadlineMs: runAt - now() + 20 * MIN, firstCheckMs: runAt - now() + 5_000, detail: { createStatus: r.status } });
  },
  async check(o) {
    if (!o.task_id) return { status: "failed", detail: { reason: `create ${o.detail.createStatus}` } };
    const runs = (await app`select id, scheduled_at, fired_at, status, session_id from scheduled_task_runs where task_id = ${o.task_id} order by fired_at`) as Json[];
    if (!runs.length || !runs[0].session_id) return { nextCheckMs: 10_000 };
    const f = await turnFacts(runs[0].session_id, null);
    if (!f?.terminal) return { nextCheckMs: 10_000 };
    const ledger = await ledgerOf(o.id);
    const fireDelay = ms(runs[0].fired_at)! - ms(o.due_at)!;
    return { status: f.terminal === "turn.completed" ? "completed" : "failed", latency: fireDelay, metrics: { fireDelayMs: fireDelay, nominalToTurnStartMs: diff(o.due_at, f.started_at), runs: runs.length, ledgerSteps: ledger.steps }, double: runs.length > 1 || (ledger.steps[0] ?? 0) > 1 };
  },
};

/** Sandbox-free account deletion is not reachable in configured (access-key) mode; see README. */

const SCENARIOS: Scenario[] = [
  turnPlain, titleGen, turnFollow, turnLong, turnSandbox,
  humanInput("human.answered", 40, true), humanInput("human.expired", 20, false),
  timer("wait.minutes", 60, 60, 15 * 60), timer("wait.hours", 6, HOUR / 1000, 6 * HOUR / 1000), timer("wait.days", 1, 24 * HOUR / 1000, 50 * HOUR / 1000),
  childSession, goalContinuation, cancelTurn, archiveRestore, knowledgeIndex, documentIndex, recording, scheduleOnce,
].filter((s) => (ONLY.size === 0 || ONLY.has(s.type)) && !SKIP.has(s.type) && !(s.type === "turn.sandbox" && SANDBOX === "none"));
const byType = new Map(SCENARIOS.map((s) => [s.type, s]));

// ── persistent schedules (interval, calendar, overlap policies, pause/resume) ─
const SCHEDULE_KINDS: Array<{ kind: string; spec: (start: string, i: number) => Json; policy: string; streamMs: number }> = [
  { kind: "interval", spec: (start) => ({ type: "interval", everySeconds: 600, startAt: start }), policy: "allow_concurrent", streamMs: 2000 },
  { kind: "calendar", spec: (_s, i) => ({ type: "calendar", timeZone: "UTC", hour: i % 24, minute: 7 + (i % 3) * 20 }), policy: "allow_concurrent", streamMs: 2000 },
  { kind: "calendar_tz", spec: (_s, i) => ({ type: "calendar", timeZone: "Europe/Oslo", hour: (i * 5) % 24, minute: 13 }), policy: "allow_concurrent", streamMs: 2000 },
  // An existing-chat schedule every 5 min whose turn streams for 7 min: overlap policies decide.
  { kind: "overlap_skip", spec: (start) => ({ type: "interval", everySeconds: 300, startAt: start }), policy: "skip", streamMs: 7 * MIN },
  { kind: "overlap_buffer_one", spec: (start) => ({ type: "interval", everySeconds: 300, startAt: start }), policy: "buffer_one", streamMs: 7 * MIN },
  { kind: "overlap_steer", spec: (start) => ({ type: "interval", everySeconds: 300, startAt: start }), policy: "steer", streamMs: 7 * MIN },
  { kind: "pause_resume", spec: (start) => ({ type: "interval", everySeconds: 300, startAt: start }), policy: "allow_concurrent", streamMs: 2000 },
];
async function ensureSchedules() {
  const have = new Set(((await soak`select kind || ':' || ws as k from schedules where status <> 'deleted'`) as Json[]).map((r) => r.k));
  const start = iso(Math.ceil((now() + 2 * MIN) / MIN) * MIN);
  let i = 0;
  for (const t of tenants) {
    for (const k of SCHEDULE_KINDS) {
      i++;
      // calendar: 6 tasks per workspace spread over the day; others: one each
      const copies = k.kind === "calendar" ? 6 : 1;
      for (let c = 0; c < copies; c++) {
        const key = `${k.kind}${copies > 1 ? `#${c}` : ""}:${t.workspaceId}`;
        if (have.has(key)) continue;
        const kindName = `${k.kind}${copies > 1 ? `#${c}` : ""}`;
        const prompt = directive(`${RUN}-sched-${kindName}-${t.name}`, { ttfbMs: 300, streamMs: k.streamMs, chunks: 20 }, `schedule ${kindName}`);
        let body: Json;
        if (k.kind.startsWith("overlap_")) {
          const s = await createSession(t.workspaceId, directive(`${RUN}-sched-host-${kindName}-${t.name}`, { ttfbMs: 200, streamMs: 500 }, "schedule host chat"));
          if (!s.id) continue;
          body = { name: `soak ${kindName}`, schedule: k.spec(start, i * 6 + c), prompt, targetSessionId: s.id, runMode: "existing_session", overlapPolicy: k.policy, status: "active" };
        } else {
          body = { name: `soak ${kindName}`, status: "active", schedule: k.spec(start, i * 6 + c), runMode: "new_session_per_run", overlapPolicy: k.policy,
            agentConfig: { prompt, resources: [], tools: [], sandboxBackend: "none" } };
        }
        const r = await api("create_schedule", "POST", `/v1/workspaces/${t.workspaceId}/scheduled-tasks`, body);
        if (!r.json?.id) {
          await log("warn", `schedule ${kindName} create failed`, { status: r.status, body: JSON.stringify(r.json).slice(0, 300) });
          continue;
        }
        await soak`insert into schedules (task_id, ws, kind, spec, policy) values (${r.json.id}, ${t.workspaceId}, ${kindName}, ${body.schedule}, ${k.policy}) on conflict do nothing`;
      }
    }
  }
}

/** Expected nominal fire times of a schedule in [from, to). */
function nominals(spec: Json, createdMs: number, from: number, to: number): number[] {
  const out: number[] = [];
  if (spec.type === "interval") {
    const start = Date.parse(spec.startAt ?? new Date(createdMs).toISOString());
    const step = spec.everySeconds * 1000;
    for (let t = start + Math.max(0, Math.ceil((from - start) / step)) * step; t < to; t += step) out.push(t);
  } else if (spec.type === "calendar") {
    for (let d = from - 26 * HOUR; d < to + 26 * HOUR; d += 24 * HOUR) {
      const day = new Date(d);
      const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: spec.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(day);
      const t = zonedToUtc(ymd, spec.hour, spec.minute, spec.timeZone);
      if (t >= from && t < to && !out.includes(t)) out.push(t);
    }
    out.sort((a, b) => a - b);
  }
  return out;
}
function zonedToUtc(ymd: string, hour: number, minute: number, tz: string): number {
  const guess = Date.parse(`${ymd}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`);
  const offset = (t: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(t).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
  };
  return guess - offset(guess - offset(guess));
}

/** Per nominal fire of each persistent schedule: one occurrence (fired once, delay; missed; doubled). */
async function checkSchedules() {
  const tasks = (await soak`select * from schedules where status <> 'deleted'`) as Json[];
  const horizon = now() - 10 * MIN; // a fire is judged 10 minutes after its nominal time
  for (const t of tasks) {
    const from = Math.max(ms(t.checked_until) ?? ms(t.created_at)!, ms(t.created_at)!);
    if (horizon <= from) continue;
    const paused = (t.paused as Array<[number, number | null]>) ?? [];
    const want = nominals(t.spec, ms(t.created_at)!, from, horizon).filter((n) => !paused.some(([a, b]) => n >= a && n < (b ?? Infinity)));
    const runs = (await app`select scheduled_at, fired_at, status, session_id, trigger_type from scheduled_task_runs where task_id = ${t.task_id} and fired_at >= ${new Date(from - 30 * MIN)}`) as Json[];
    // scheduled_at is not set by every engine (null on Temporal): match a scheduled run to the nominal
    // time by scheduled_at when present, else by fired_at in [n - 10 s, n + 4 min) (intervals are >= 5 min).
    const used = new Set<Json>();
    for (const n of want) {
      const mine = runs.filter((r) => r.trigger_type === "scheduled" && !used.has(r) &&
        (r.scheduled_at ? Math.abs(ms(r.scheduled_at)! - n) < 1000 : ms(r.fired_at)! >= n - 10_000 && ms(r.fired_at)! < n + 4 * MIN));
      mine.forEach((r) => used.add(r));
      const id = `${RUN}-schedfire-${t.task_id}-${n}`;
      const type = `schedule.${String(t.kind).replace(/#\d+$/, "")}`;
      const delay = mine[0] ? ms(mine[0].fired_at)! - n : null;
      // overlap policies legitimately skip (skip) or coalesce (buffer_one, steer) fires while busy
      // (a skipped fire is recorded as a run with status "skipped"; a coalesced one may leave no run).
      const tolerated = !mine.length && String(t.kind).startsWith("overlap_") ? "policy" : null;
      await soak`insert into occurrences (id, run, type, ws, cohort, task_id, started_at, due_at, deadline_at, status, completed_at, latency_ms, double, metrics, detail, engine)
        values (${id}, ${RUN}, ${type}, ${t.ws}, ${cohortOf(t.ws)}, ${t.task_id}, ${new Date(n)}, ${new Date(n)}, ${new Date(n + 10 * MIN)},
          ${mine.length ? "completed" : tolerated ? "completed" : "lost"}, now(), ${delay}, ${mine.length > 1},
          ${{ fireDelayMs: delay, runs: mine.length, statuses: mine.map((r) => r.status) }}, ${{ policy: t.policy, skippedByPolicy: !!tolerated }}, ${await engineOf(t.ws)})
        on conflict (id) do nothing`;
    }
    await soak`update schedules set checked_until = ${new Date(horizon)} where task_id = ${t.task_id}`;
  }
}

/**
 * While the exerciser is stopped (soak/deploy.sh stop) its persistent schedules
 * would keep firing turns into whatever runs next (load levels). "schedules stop"
 * pauses them (status stopped, a pause window so checkSchedules skips it);
 * the run loop resumes them at start.
 */
async function stopSchedules() {
  const tasks = (await soak`select task_id, ws, status, paused from schedules where status not in ('deleted', 'stopped')`) as Json[];
  let n = 0;
  for (const t of tasks) {
    if (t.status === "active") {
      const r = await api("pause_schedule", "POST", `/v1/workspaces/${t.ws}/scheduled-tasks/${t.task_id}/pause`, {});
      if (r.status >= 300) {
        await log("warn", "schedule stop failed", { status: r.status, body: JSON.stringify(r.json).slice(0, 200) });
        continue;
      }
    }
    const paused = (t.paused as Array<[number, number | null]>) ?? [];
    if (!paused.length || paused[paused.length - 1]![1] !== null) paused.push([now(), null]);
    await soak`update schedules set status = 'stopped', paused = ${paused} where task_id = ${t.task_id}`;
    n++;
  }
  console.log(`schedules stopped: ${n} of ${tasks.length}`);
}
async function resumeSchedules() {
  const tasks = (await soak`select task_id, ws, paused from schedules where status = 'stopped'`) as Json[];
  for (const t of tasks) {
    const r = await api("resume_schedule", "POST", `/v1/workspaces/${t.ws}/scheduled-tasks/${t.task_id}/resume`, {});
    if (r.status >= 300) {
      await log("warn", "schedule resume failed", { status: r.status, body: JSON.stringify(r.json).slice(0, 200) });
      continue;
    }
    const paused = (t.paused as Array<[number, number | null]>) ?? [];
    if (paused.length) paused[paused.length - 1]![1] = now() + 60_000;
    await soak`update schedules set status = 'active', paused = ${paused} where task_id = ${t.task_id}`;
  }
  if (tasks.length) await log("info", `schedules resumed: ${tasks.length}`);
}

/** pause_resume tasks: paused 15 minutes of every hour. */
async function pauseResume() {
  const minute = new Date().getUTCMinutes();
  const want = minute >= 30 && minute < 45 ? "paused" : "active";
  // Skip stopped tasks: "schedules stop" (soak/deploy.sh stop) runs while this
  // loop is still alive and must not be undone by it.
  const tasks = (await soak`select task_id, ws, status, paused from schedules where kind = 'pause_resume' and status not in ('deleted', 'stopped')`) as Json[];
  for (const t of tasks) {
    if (t.status === want) continue;
    const r = await api(want === "paused" ? "pause_schedule" : "resume_schedule", "POST", `/v1/workspaces/${t.ws}/scheduled-tasks/${t.task_id}/${want === "paused" ? "pause" : "resume"}`, {});
    if (r.status >= 300) {
      await log("warn", `schedule ${want} failed`, { status: r.status, body: JSON.stringify(r.json).slice(0, 200) });
      continue;
    }
    const paused = (t.paused as Array<[number, number | null]>) ?? [];
    if (want === "paused") paused.push([now(), null]);
    else if (paused.length) paused[paused.length - 1]![1] = now() + 60_000; // the first fire after resume may land up to a minute later
    await soak`update schedules set status = ${want}, paused = ${paused} where task_id = ${t.task_id}`;
    await soak`insert into occurrences (id, run, type, ws, cohort, task_id, deadline_at, status, completed_at, latency_ms, metrics)
      values (${`${RUN}-pr-${t.task_id}-${now()}`}, ${RUN}, ${`schedule.${want === "paused" ? "pause" : "resume"}`}, ${t.ws}, ${cohortOf(t.ws)}, ${t.task_id}, now(), 'completed', now(), ${r.ms}, ${{ apiStatus: r.status }})`;
  }
}

// ── background workflow types (maintenance, reapers, wakes) ─────────────────
async function sampleWorkflowTypes() {
  // Temporal visibility (Temporal mode); the Postgres orchestrator's job tables (Postgres mode).
  const data: Json = {};
  try {
    if (env.TEMPORAL_VISIBILITY_URL) {
      const vis = new SQL(env.TEMPORAL_VISIBILITY_URL, { max: 1, connection: { default_transaction_read_only: "on" } });
      data.temporal = await vis`select workflow_type_name as type, status, count(*)::int as n,
          percentile_cont(0.5) within group (order by extract(epoch from (close_time - start_time))) as p50_s,
          max(extract(epoch from (coalesce(close_time, now()) - start_time))) as max_s
        from executions_visibility where start_time > now() - interval '15 minutes' or close_time > now() - interval '15 minutes' or status = 1
        group by 1, 2 order by 1, 2`;
      await vis.close();
    }
  } catch (e) {
    data.temporalError = String(e).slice(0, 200);
  }
  try {
    data.postgres = await app.unsafe(env.PG_JOBS_SQL ?? `select name as type, state as status, count(*)::int as n from opengeni_jobs.job where created_on > now() - interval '15 minutes' or state in ('created','retry','active') group by 1, 2 order by 1, 2`);
  } catch (e) {
    data.postgresError = String(e).slice(0, 120);
  }
  await soak`insert into samples (kind, data) values ('workflow_types', ${data})`;
}

// ── stuck-work scan and invariant summary ───────────────────────────────────
async function stuckScan() {
  const rows = (await app`
    select
      (select count(*) from session_turns where status = 'queued' and created_at < now() - interval '10 minutes')::int as turns_queued_10m,
      (select count(*) from session_turns where status = 'running' and updated_at < now() - interval '30 minutes')::int as turns_running_30m,
      (select count(*) from session_human_input_requests where status = 'pending' and expires_at < now() - interval '5 minutes')::int as human_input_overdue_5m,
      (select count(*) from scheduled_task_runs where status in ('queued','dispatching') and fired_at < now() - interval '10 minutes')::int as schedule_runs_stuck_10m,
      (select count(*) from sessions where status = 'running' and active_turn_id is null and updated_at < now() - interval '30 minutes')::int as sessions_running_without_turn_30m`.catch((e: unknown) => [{ error: String(e).slice(0, 300) }])) as Json[];
  const data: Json = { ...(rows[0] ?? {}) };
  // Phase B: the product's own stuck-work checker metric (a PromQL returning one number), when the PR has it.
  if (env.STUCK_PROMQL) {
    try {
      const r = (await (await fetch(`${PROM}/api/v1/query?query=${encodeURIComponent(env.STUCK_PROMQL)}`, { signal: AbortSignal.timeout(20_000) })).json()) as Json;
      data.product_stuck_work = Math.round(((r.data?.result ?? []) as Json[]).reduce((a, x) => a + Number(x.value[1]), 0));
    } catch (e) {
      data.productStuckError = String(e).slice(0, 120);
    }
  }
  await soak`insert into samples (kind, data) values ('stuck', ${data})`;
  // Occurrences past their deadline: lost (never progressed) or stuck (progressed, never finished).
  await soak`update occurrences set status = case when metrics ? 'turnStatus' or detail ? 'answeredAt' or detail ? 'archiveAt' then 'stuck' else 'lost' end,
      completed_at = now() where status = 'running' and deadline_at < now()`;
}
async function dbSample() {
  const r = (await app`select
      (select sum(xact_commit + xact_rollback)::bigint from pg_stat_database) as xacts,
      (select sum(calls)::bigint from pg_stat_statements) as statements,
      (select wal_bytes::bigint from pg_stat_wal) as wal_bytes,
      (select count(*)::int from pg_stat_activity where backend_type = 'client backend') as connections,
      (select count(*)::int from pg_stat_activity where wait_event_type = 'Lock') as lock_waits,
      (select count(*)::int from pg_locks where not granted) as locks_not_granted,
      (select json_object_agg(coalesce(application_name, '?'), n) from (select application_name, count(*)::int n from pg_stat_activity where backend_type = 'client backend' group by 1) a) as by_app,
      (select json_object_agg(w, n) from (select wait_event_type || ':' || wait_event as w, count(*)::int n from pg_stat_activity
         where state = 'active' and wait_event is not null and backend_type = 'client backend' group by 1) a) as waits,
      (select count(*)::int from pg_locks where locktype = 'object' and classid = 'pg_database'::regclass and objid = 0 and not granted) as notify_queue_waits`.catch((e: unknown) => [{ error: String(e).slice(0, 200) }])) as Json[];
  const lat = apiLatency.splice(0);
  const byOp: Json = {};
  for (const x of lat) (byOp[x.op] ??= []).push(x.ms);
  const pct = (xs: number[], p: number) => (xs.length ? xs.sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null);
  const api: Json = {};
  for (const [op, xs] of Object.entries(byOp)) api[op] = { n: (xs as number[]).length, p50: pct(xs as number[], 0.5), p95: pct(xs as number[], 0.95), p99: pct(xs as number[], 0.99) };
  await soak`insert into samples (kind, data) values ('db', ${r[0] ?? {}}), ('api', ${{ ...api, errors: apiStats.errors, calls: apiStats.calls }})`;
}

/**
 * Product metrics from the in-cluster Prometheus, every minute (table samples, kind 'prom'):
 * the Postgres orchestrator's stuck-work checker, its stage histogram and drain gauges.
 * Override or extend with PROM_SAMPLES (JSON object name → PromQL). Empty results are skipped.
 */
const PROM_QUERIES: Record<string, string> = {
  stuck_found_total: "sum by (kind, action) (opengeni_orchestrator_stuck_work_total)",
  stuck_now: "max by (kind) (opengeni_orchestrator_stuck_work)",
  stuck_persistent: "max by (kind) (opengeni_orchestrator_stuck_work_persistent)",
  stuck_oldest_s: "max by (kind) (opengeni_orchestrator_stuck_work_oldest_seconds)",
  stuck_check_age_s: "time() - max by (scope) (opengeni_orchestrator_stuck_check_last_success_timestamp_seconds)",
  stage_p50_s: "histogram_quantile(0.5, sum by (backend, stage, le) (rate(opengeni_orchestrator_stage_seconds_bucket[5m])))",
  stage_p95_s: "histogram_quantile(0.95, sum by (backend, stage, le) (rate(opengeni_orchestrator_stage_seconds_bucket[5m])))",
  temporal_owned_sessions: "max by (state) (opengeni_orchestrator_temporal_owned_sessions)",
  temporal_owned_work: "max by (kind) (opengeni_orchestrator_temporal_owned_work)",
  // Inputs of the chart's OverdueWork, CoordinatorMissing, EngineNotRunning and
  // ListenDisconnected alerts (PR head 4afdcca and later; empty before).
  postgres_overdue_work: "max by (kind) (opengeni_orchestrator_postgres_overdue_work)",
  unattended_due_sessions: "max(opengeni_orchestrator_unattended_due_sessions)",
  engine_not_running: "sum by (component) (opengeni_orchestrator_engine_not_running)",
  listen_connected: "min by (component) (opengeni_orchestrator_listen_connected)",
  postgres_owned_work: "max by (kind) (opengeni_orchestrator_postgres_owned_work)",
  hints_per_s: "sum(rate(opengeni_orchestrator_hints_total[5m]))",
  hint_statements_per_s: "sum(rate(opengeni_orchestrator_hint_statements_total[5m]))",
  ...(env.PROM_SAMPLES ? (JSON.parse(env.PROM_SAMPLES) as Record<string, string>) : {}),
};
async function promSample() {
  const data: Json = {};
  await Promise.all(Object.entries(PROM_QUERIES).map(async ([name, q]) => {
    try {
      const r = (await (await fetch(`${PROM}/api/v1/query?query=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(20_000) })).json()) as Json;
      const out: Json = {};
      for (const x of (r.data?.result ?? []) as Json[]) {
        const v = Number(x.value[1]);
        if (!Number.isFinite(v)) continue;
        out[Object.values(x.metric as Json).join("/") || "value"] = Math.round(v * 1000) / 1000;
      }
      if (Object.keys(out).length) data[name] = out;
    } catch (e) {
      data[`${name}_error`] = String(e).slice(0, 120);
    }
  }));
  if (Object.keys(data).length) await soak`insert into samples (kind, data) values ('prom', ${data})`;
}

/** Hot tables of the app database: dead tuples, autovacuum/autoanalyze counts, size (every 15 minutes). */
async function tableSample() {
  const rows = (await app`select relname, n_live_tup::bigint live, n_dead_tup::bigint dead, autovacuum_count::int autovacuums, autoanalyze_count::int autoanalyzes,
      (n_tup_ins + n_tup_upd + n_tup_del)::bigint writes, pg_total_relation_size(relid)::bigint bytes
    from pg_stat_user_tables order by n_tup_ins + n_tup_upd + n_tup_del desc limit 15`) as Json[];
  await soak`insert into samples (kind, data) values ('tables', ${{ tables: rows }})`;
}

/** API, worker, Temporal and fake-model CPU (cores) and memory (MiB) per workload, from the in-cluster Prometheus (cAdvisor). */
const PROM = (env.PROM_URL ?? "http://loadtest-prometheus.opengeni-loadtest.svc.cluster.local:9090").replace(/\/$/, "");
async function resourceSample() {
  const sel = `namespace=~"opengeni|opengeni-platform|opengeni-loadtest",container!="",container!="POD"`;
  const wl = (q: string) => `sum by (namespace, workload) (label_replace(label_replace(${q}, "workload", "$1", "pod", "(.+)"), "workload", "$1", "pod", "(.+?)(-[a-z0-9]{6,10}-[a-z0-9]{5}|-[0-9]+)"))`;
  const query = async (q: string) => {
    const r = await fetch(`${PROM}/api/v1/query?query=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(20_000) });
    const j = (await r.json()) as Json;
    return Object.fromEntries(((j.data?.result ?? []) as Json[]).map((x) => [`${x.metric.namespace}/${x.metric.workload}`, Number(x.value[1])]));
  };
  const [cpu, mem, pods] = await Promise.all([
    query(wl(`rate(container_cpu_usage_seconds_total{${sel}}[2m])`)),
    query(wl(`container_memory_working_set_bytes{${sel}}`)),
    query(wl(`(max by (namespace, pod) (container_memory_working_set_bytes{${sel}}) * 0 + 1)`)),
  ]);
  const data: Json = {};
  for (const k of Object.keys(cpu)) data[k] = { cpu: Math.round(cpu[k]! * 1000) / 1000, memMiB: Math.round((mem[k] ?? 0) / 2 ** 20), pods: pods[k] ?? null };
  await soak`insert into samples (kind, data) values ('resources', ${data})`;
}

// ── loops ───────────────────────────────────────────────────────────────────
async function every(ms: number, name: string, fn: () => Promise<void>) {
  for (;;) {
    try {
      await fn();
    } catch (e) {
      await log("error", `${name} failed`, { error: String(e).slice(0, 400) });
    }
    await sleep(ms);
  }
}
async function arrivals() {
  // Poisson arrivals per scenario at perHour × SOAK_RATE.
  const gap = (s: Scenario) => (-Math.log(1 - rand()) * HOUR) / (s.perHour * RATE);
  const next = new Map(SCENARIOS.map((s) => [s.type, s.perHour * RATE > 0 ? now() + Math.min(gap(s), 5 * MIN) : Infinity]));
  for (;;) {
    for (const s of SCENARIOS) {
      if (s.perHour * RATE <= 0 || now() < next.get(s.type)!) continue;
      next.set(s.type, now() + gap(s));
      void s.start().catch((e) => log("error", `${s.type} start failed`, { error: String(e).slice(0, 300) }));
      if (s === turnPlain) void titleOccurrence();
    }
    await sleep(250);
  }
}
async function titleOccurrence() {
  await sleep(2000);
  const rows = (await soak`select id, ws, session_id from occurrences where type = 'turn.plain' and session_id is not null and started_at > now() - interval '1 minute' and not exists (select 1 from occurrences t where t.id = occurrences.id || '-title') order by started_at desc limit 1`) as Json[];
  for (const r of rows) await begin({ id: `${r.id}-title`, type: "title", ws: r.ws, session: r.session_id, deadlineMs: 15 * MIN, firstCheckMs: 20_000 });
}
async function checker() {
  for (;;) {
    const due = (await soak`select * from occurrences where status = 'running' and next_check_at <= now() order by next_check_at limit 200`) as Occ[];
    // Bounded concurrency (CHECK_CONCURRENCY, default 8): see the pool note at the top.
    const queue = [...due];
    const one = async (o: Occ) => {
        const s = byType.get(o.type);
        if (!s) return soak`update occurrences set next_check_at = now() + interval '1 hour' where id = ${o.id}`;
        try {
          const c = await s.check(o);
          if (c.status) await finish(o, c.status, c.latency ?? null, c.metrics, c.detail, c.double ?? false);
          else await soak`update occurrences set checks = checks + 1, next_check_at = ${new Date(now() + (c.nextCheckMs ?? 15_000))},
              metrics = metrics || ${c.metrics ?? {}}::jsonb, detail = detail || ${c.detail ?? {}}::jsonb where id = ${o.id}`;
        } catch (e) {
          await soak`update occurrences set next_check_at = now() + interval '1 minute', detail = detail || ${{ checkError: String(e).slice(0, 200) }}::jsonb where id = ${o.id}`;
        }
    };
    await Promise.all(Array.from({ length: Number(env.CHECK_CONCURRENCY ?? 8) }, async () => {
      for (let o = queue.shift(); o; o = queue.shift()) await one(o);
    }));
    await sleep(due.length ? 200 : 2000);
  }
}

// ── main ────────────────────────────────────────────────────────────────────
await soak.unsafe(await Bun.file(new URL("./schema.sql", import.meta.url)).text()).simple();
const [cmd, arg] = process.argv.slice(2);
if (cmd === "tools") {
  console.log(JSON.stringify(await (await fetch(`${FAKE}/tools${arg ? `?name=${arg}` : ""}`)).json(), null, 2));
  process.exit(0);
}
if (cmd === "schedules") {
  if (arg === "stop") await stopSchedules();
  else if (arg === "resume") await resumeSchedules();
  else throw new Error("schedules stop|resume");
  process.exit(0);
}
if (cmd === "once") {
  const s = byType.get(arg ?? "");
  if (!s) throw new Error(`unknown scenario ${arg}; one of ${[...byType.keys()].join(", ")}`);
  // once <type> [count]: count starts, five at a time (job bursts for soak/h2h-jobcost.sh).
  let left = Math.max(1, Number(process.argv[4] ?? 1));
  await Promise.all(Array.from({ length: Math.min(5, left) }, async () => {
    while (left > 0) {
      left--;
      await s.start();
    }
  }));
  process.exit(0);
}
await log("info", `exerciser start run=${RUN} rate=${RATE} sandbox=${SANDBOX} tenants=${tenants.length} pgCohort=${PG_COHORT.size} scenarios=${SCENARIOS.map((s) => s.type).join(",")}`);
if (env.SOAK_SCHEDULES !== "0") {
  await resumeSchedules().catch((e) => log("error", "resumeSchedules failed", { error: String(e).slice(0, 400) }));
  void every(10 * MIN, "ensureSchedules", ensureSchedules);
}
void every(MIN, "checkSchedules", checkSchedules);
void every(MIN, "pauseResume", pauseResume);
void every(5 * MIN, "stuckScan", stuckScan);
void every(MIN, "dbSample", dbSample);
void every(MIN, "resourceSample", resourceSample);
void every(15 * MIN, "tableSample", tableSample);
void every(MIN, "promSample", promSample);
void every(5 * MIN, "workflowTypes", sampleWorkflowTypes);
void checker();
await arrivals();
