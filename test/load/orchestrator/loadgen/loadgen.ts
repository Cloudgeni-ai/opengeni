/**
 * Orchestrator load generator for Opengeni (zero dependencies; Bun).
 *
 *   bun loadgen.ts run --name L1 --sessions 90 --duration 600 [options] > L1.ndjson
 *   bun loadgen.ts analyze L1.ndjson [more.ndjson...]          > L1.summary.json
 *
 * Each virtual session is a closed loop through the public API: create a
 * session, hold its SSE event stream, send a message carrying a fake-model
 * directive, wait for the turn to finish, think, repeat. A share of turns
 * exercise timers (wait_for_input), human-input expiry (request_human_input)
 * and cancellation; once-schedules measure scheduled-task fire delay.
 *
 * Every observation is written as one NDJSON record to stdout (progress goes
 * to stderr). Timestamps: "...At" fields ending in Recv are client receipt
 * times (ms epoch); the others are server event times (occurredAt, ms epoch).
 *
 * Environment: OPENGENI_API_URL (default http://opengeni-api.opengeni.svc.cluster.local:8000),
 * OPENGENI_ACCESS_KEY (required).
 *
 * --tenants <file> (JSON from deploy/tenants.sh, mounted from the Secret
 * loadtest-tenants) spreads sessions over separate organizations: session i
 * uses tenant i % N, and requests to a tenant's workspace carry its workspace
 * key as Bearer next to the deployment access key.
 */

type Json = Record<string, any>;

const API = (process.env.OPENGENI_API_URL ?? "http://opengeni-api.opengeni.svc.cluster.local:8000").replace(/\/$/, "");
const KEY = process.env.OPENGENI_ACCESS_KEY ?? "";
let contract = process.env.OPENGENI_API_CONTRACT ?? "";
// workspaceId -> workspace API key (multi-tenant runs only)
const wsTokens = new Map<string, string>();
function authHeaders(path: string): Record<string, string> {
  const h: Record<string, string> = { "x-opengeni-access-key": KEY };
  const ws = /^\/v1\/workspaces\/([0-9a-f-]{36})/.exec(path)?.[1];
  const token = ws ? wsTokens.get(ws) : undefined;
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

// ── args ─────────────────────────────────────────────────────────────────────
function parseArgs(argv: string[]): { cmd: string; opts: Json; rest: string[] } {
  const [cmd = "help", ...tail] = argv;
  const opts: Json = {};
  const rest: string[] = [];
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = tail[i + 1];
      if (v === undefined || v.startsWith("--")) opts[k] = true;
      else (opts[k] = v), i++;
    } else rest.push(a);
  }
  return { cmd, opts, rest };
}
const num = (v: unknown, d: number) => (v === undefined || v === true ? d : Number(v));

// ── output ───────────────────────────────────────────────────────────────────
const out = (rec: Json) => process.stdout.write(JSON.stringify(rec) + "\n");
const info = (msg: string) => process.stderr.write(`[${new Date().toISOString().slice(11, 19)}] ${msg}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const ts = (iso: unknown) => (typeof iso === "string" ? Date.parse(iso) : null);

// deterministic RNG (mulberry32) so runs are repeatable
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── HTTP with latency records ────────────────────────────────────────────────
const counters = { apiErrors: 0, apiCalls: 0 };
async function api(op: string, method: string, path: string, body?: unknown, attempt = 0): Promise<{ status: number; json: any; ms: number; at: number }> {
  const headers: Record<string, string> = { ...authHeaders(path), "content-type": "application/json" };
  if (contract) headers["x-opengeni-api-contract"] = contract;
  const t0 = performance.now();
  const at = Date.now();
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
  counters.apiCalls++;
  if (json?.code === "API_CONTRACT_CHANGED" && json.apiContractRevision && attempt === 0) {
    contract = json.apiContractRevision;
    return api(op, method, path, body, 1);
  }
  out({ k: "api", op, status, ms: Math.round(ms * 10) / 10, at });
  if (status === 0 || status >= 500 || status === 429) {
    counters.apiErrors++;
    out({ k: "error", where: op, status, detail: JSON.stringify(json).slice(0, 300), at });
  }
  return { status, json, ms, at };
}

// ── SSE session stream ───────────────────────────────────────────────────────
type Ev = { seq: number; type: string; recv: number; data: Json | null };
const PARSED = new Set([
  "turn.queued", "turn.started", "turn.completed", "turn.failed", "turn.cancelled",
  "agent.model.request", "session.wait.started", "session.wait.finished",
  "session.humanInput.requested", "user.humanInputResponse", "user.message", "session.status.changed",
  "session.queue.changed",
]);

class SessionStream {
  lastSeq = 0;
  private waiters: Array<(e: Ev) => boolean> = [];
  private closed = false;
  private ctrl: AbortController | null = null;
  reconnects = 0;
  constructor(private ws: string, private sid: string) {}

  /** Register a consumer; it returns true when it wants no more events. */
  on(fn: (e: Ev) => boolean) {
    this.waiters.push(fn);
  }
  private emit(e: Ev) {
    this.waiters = this.waiters.filter((fn) => !fn(e));
  }
  close() {
    this.closed = true;
    this.ctrl?.abort();
  }
  async run() {
    const dec = new TextDecoder();
    while (!this.closed) {
      this.ctrl = new AbortController();
      try {
        const headers: Record<string, string> = { ...authHeaders(`/v1/workspaces/${this.ws}`), accept: "text/event-stream" };
        if (contract) headers["x-opengeni-api-contract"] = contract;
        const res = await fetch(`${API}/v1/workspaces/${this.ws}/sessions/${this.sid}/events/stream?after=${this.lastSeq}`, { headers, signal: this.ctrl.signal });
        if (!res.ok || !res.body) throw new Error(`stream status ${res.status}`);
        const reader = res.body.getReader();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            this.frame(frame);
          }
        }
      } catch (error) {
        if (this.closed) return;
        out({ k: "error", where: "stream", detail: String(error).slice(0, 200), at: Date.now() });
      }
      if (this.closed) return;
      this.reconnects++;
      await sleep(500);
    }
  }
  private frame(frame: string) {
    let id = NaN;
    let type = "";
    let data = "";
    for (const line of frame.split("\n")) {
      if (line.startsWith("id: ")) id = Number(line.slice(4));
      else if (line.startsWith("event: ")) type = line.slice(7);
      else if (line.startsWith("data: ")) data += line.slice(6);
    }
    if (!type || !Number.isFinite(id)) return;
    if (id <= this.lastSeq) return; // replay after reconnect
    this.lastSeq = id;
    let parsed: Json | null = null;
    if (PARSED.has(type)) {
      try {
        parsed = JSON.parse(data);
      } catch {}
    }
    this.emit({ seq: id, type, recv: Date.now(), data: parsed });
  }
}

// ── turn observation ─────────────────────────────────────────────────────────
type Kind = "normal" | "timer" | "human" | "cancel";
const TERMINAL = new Set(["turn.completed", "turn.failed", "turn.cancelled"]);
const turnIdOf = (e: Ev) => (e.data?.turnId ?? e.data?.payload?.turnId ?? null) as string | null;
const occurred = (e: Ev) => ts(e.data?.occurredAt);

type Cfg = {
  name: string; runId: string; sessions: number; durationMs: number; rampMs: number; thinkMs: number;
  ttfbMs: number; streamMs: number; chunks: number; timerShare: number; humanShare: number; cancelShare: number;
  timerSeconds: number; turnTimeoutMs: number; seed: number; perWorkspace: number; schedules: number;
  shard: number; shards: number; tenants: string; tenantCount: number; intervalTasks: number; intervalSeconds: number;
  scheduleWindowMs: number;
};

function directive(id: string, cfg: Cfg, kind: Kind): string {
  const base: Json = { id, ttfbMs: cfg.ttfbMs, streamMs: cfg.streamMs, chunks: cfg.chunks };
  if (kind === "timer") Object.assign(base, { tool: "wait_for_input", toolArgs: { reason: "Load test timer.", timeoutSeconds: cfg.timerSeconds, reply: "Waiting." }, streamMs: 200, chunks: 2 });
  if (kind === "human")
    Object.assign(base, {
      tool: "request_human_input", streamMs: 200, chunks: 2,
      toolArgs: { questions: [{ id: "q1", kind: "text", prompt: "Load test question?", label: null, helpText: null, skillReview: null, options: [], secret: null, required: true, confirm: null, validation: null }], allowSkip: false, expiresInSeconds: cfg.timerSeconds },
    });
  // A long turn that the generator stops; the re-run after resume answers fast.
  if (kind === "cancel") Object.assign(base, { streamMs: 120_000, chunks: 240, onRepeat: { ttfbMs: 100, streamMs: 300, chunks: 2 } });
  return `Load test ${kind} turn. [[fake ${JSON.stringify(base)}]]`;
}

type Sent = { sendAt: number; acceptedRecv: number; ms: number; status: number; msgSeq: number | null; msgAt: number | null };

/** Observe one turn. Without `sent`, post the message first; with it, the message went in with session create. */
async function runTurn(cfg: Cfg, ws: string, sid: string, stream: SessionStream, idx: number, turnNo: number, kind: Kind, sent?: Sent) {
  const id = turnId(cfg, idx, turnNo);
  const rec: Json = { k: "turn", run: cfg.name, ws, session: sid, idx, turnNo, kind, id, outcome: "timeout" };
  const startedTurns = new Map<string, number>();
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  let msgSeq = Number.POSITIVE_INFINITY;
  let userTurnId: string | null = null;
  let phase: "user" | "follow" = "user";
  let cancelSent = false;
  let pauseDone: Promise<void> = Promise.resolve();
  let finished = false;
  const pending: Ev[] = [];

  const handle = (e: Ev): boolean => {
    if (finished) return true;
    if (e.seq <= msgSeq) {
      if (msgSeq === Number.POSITIVE_INFINITY) pending.push(e);
      return false;
    }
    const tid = turnIdOf(e);
    switch (e.type) {
      case "turn.queued":
        if (!userTurnId) (userTurnId = e.data?.payload?.turnId ?? tid), (rec.turnId = userTurnId), (rec.queuedAt = occurred(e));
        break;
      case "turn.started": {
        const key = tid ?? "?";
        startedTurns.set(key, (startedTurns.get(key) ?? 0) + 1);
        (rec.startTimes ??= []).push(occurred(e)); // >1 for the same turn = recovered/re-run attempt
        if (phase === "user" && rec.startedAt === undefined) (rec.startedAt = occurred(e)), (rec.startedRecv = e.recv), (rec.turnId ??= tid);
        else if (phase === "follow" && rec.followStartedAt === undefined) (rec.followStartedAt = occurred(e)), (rec.followTurnId = tid);
        break;
      }
      case "agent.model.request":
        if (e.data?.payload?.phase === "started" && rec.modelReqAt === undefined) rec.modelReqAt = occurred(e);
        break;
      case "agent.message.delta":
        if (rec.firstDeltaRecv === undefined) rec.firstDeltaRecv = e.recv;
        if (kind === "cancel" && !cancelSent) {
          // Stop a running turn the way the UI does: pause the session, which
          // interrupts the turn's attempt ("cancel" would end the session for
          // good). Stopped = the attempt is quiesced; then resume, which re-runs
          // the same turn (the fake model answers the re-run quickly).
          cancelSent = true;
          pauseDone = (async () => {
            await sleep(1000);
            rec.cancelSentAt = Date.now();
            const r = await api("control_pause", "POST", `/v1/workspaces/${ws}/sessions/${sid}/control`, { action: "pause", clientEventId: `${id}-pause` });
            rec.cancelAcceptedRecv = Date.now();
            rec.cancelStatus = r.status;
          })();
        }
        break;
      case "session.queue.changed":
        if (kind === "cancel" && cancelSent && rec.stoppedAt === undefined && e.data?.payload?.operation === "attempt_quiesced") {
          rec.stoppedAt = occurred(e);
          rec.stoppedRecv = e.recv;
          void (async () => {
            while (rec.cancelAcceptedRecv === undefined) await sleep(50);
            const r = await api("control_resume", "POST", `/v1/workspaces/${ws}/sessions/${sid}/control`, { action: "resume", clientEventId: `${id}-resume` });
            rec.resumeStatus = r.status;
          })();
        }
        break;
      case "session.wait.started":
        rec.deadlineAt = ts(e.data?.payload?.deadlineAt);
        break;
      case "session.wait.finished":
        rec.waitFinishedAt = occurred(e);
        rec.waitOutcome = e.data?.payload?.outcome;
        break;
      case "session.humanInput.requested":
        rec.deadlineAt = ts(e.data?.payload?.request?.expiresAt);
        break;
      case "user.humanInputResponse":
        rec.waitFinishedAt = occurred(e);
        rec.waitOutcome = e.data?.payload?.response?.outcome;
        phase = "follow"; // the same turn resumes as a new execution generation
        break;
    }
    if (TERMINAL.has(e.type)) {
      const term = { type: e.type, at: occurred(e), recv: e.recv };
      if (phase === "user" && (tid === null || tid === rec.turnId)) {
        rec.terminal = term.type;
        rec.completedAt = term.at;
        rec.completedRecv = term.recv;
        if (kind === "timer" && rec.deadlineAt) phase = "follow";
        else if (kind === "human" && rec.deadlineAt && term.type !== "turn.completed") phase = "follow";
        else return finish(term.type);
      } else if (phase === "follow") {
        rec.followTerminal = term.type;
        rec.followCompletedAt = term.at;
        return finish(term.type);
      }
    }
    return false;
  };
  const finish = (type: string) => {
    finished = true;
    rec.outcome = type === "turn.completed" ? "completed" : type === "turn.cancelled" ? "cancelled" : "failed";
    resolveDone();
    return true;
  };
  stream.on(handle);
  if (!sent) {
    const sendAt = Date.now();
    const r = await api("send_message", "POST", `/v1/workspaces/${ws}/sessions/${sid}/events`, {
      type: "user.message", clientEventId: `${id}-msg`, payload: { text: directive(id, cfg, kind) },
    });
    sent = { sendAt, acceptedRecv: Date.now(), ms: r.ms, status: r.status, msgSeq: typeof r.json?.sequence === "number" ? r.json.sequence : null, msgAt: ts(r.json?.occurredAt) };
  }
  rec.sendAt = sent.sendAt;
  rec.acceptedRecv = sent.acceptedRecv;
  rec.apiMs = Math.round(sent.ms);
  rec.apiStatus = sent.status;
  rec.viaCreate = turnNo === 1;
  if (sent.status >= 300 || sent.msgSeq === null) {
    rec.outcome = "rejected";
    msgSeq = -1;
    resolveDone();
  } else {
    msgSeq = sent.msgSeq;
    rec.msgSeq = msgSeq;
    rec.msgAt = sent.msgAt;
    for (const e of pending.splice(0)) handle(e); // events that raced the POST response
  }
  const budget = cfg.turnTimeoutMs + (kind === "timer" || kind === "human" ? cfg.timerSeconds * 1000 : 0);
  await Promise.race([done, sleep(budget)]);
  rec.turnStarts = Object.fromEntries(startedTurns);
  // human-input and stopped turns legitimately start twice (resumed execution generation)
  rec.doubleStart = [...startedTurns.values()].some((n) => n > (kind === "human" || kind === "cancel" ? 2 : 1));
  finished = true; // stop listening (also after a timeout)
  if (cancelSent && rec.resumeStatus === undefined) {
    // never saw the stop: resume anyway so the session keeps working. Resume
    // only after the pause call has returned (a resume that overtakes a late
    // pause leaves the session paused), and once more if the pause timed out
    // client-side, since the server may still apply it afterwards.
    await pauseDone;
    let r = await api("control_resume", "POST", `/v1/workspaces/${ws}/sessions/${sid}/control`, { action: "resume", clientEventId: `${id}-resume` });
    if (rec.cancelStatus === 0 || r.status === 0) {
      await sleep(5000);
      r = await api("control_resume", "POST", `/v1/workspaces/${ws}/sessions/${sid}/control`, { action: "resume", clientEventId: `${id}-resume2` });
    }
    rec.resumeStatus = r.status;
  }
  out(rec);
  return rec;
}

// ── session loop ─────────────────────────────────────────────────────────────
// Ids embed the unique run id: re-running a level under the same name must not
// reuse clientEventIds (the API rejects reused keys with 409 IDEMPOTENCY_KEY_REUSED).
const turnId = (cfg: Cfg, idx: number, turnNo: number) => `${cfg.runId}-s${idx}-t${turnNo}`;
function pickKind(cfg: Cfg, x: number): Kind {
  if (x < cfg.timerShare) return "timer";
  if (x < cfg.timerShare + cfg.humanShare) return "human";
  if (x < cfg.timerShare + cfg.humanShare + cfg.cancelShare) return "cancel";
  return "normal";
}

async function sessionLoop(cfg: Cfg, ws: string, idx: number, endAt: number, rand: () => number) {
  // Session create carries the first message (initialMessage is required).
  const firstKind = pickKind(cfg, rand());
  const sendAt = Date.now();
  const c = await api("create_session", "POST", `/v1/workspaces/${ws}/sessions`, {
    sandboxBackend: "none", metadata: { loadRun: cfg.runId, loadName: cfg.name, loadIdx: idx },
    initialMessage: directive(turnId(cfg, idx, 1), cfg, firstKind),
  });
  if (c.status >= 300 || !c.json?.id) return;
  const sid = c.json.id as string;
  out({ k: "session", run: cfg.name, ws, session: sid, idx, at: c.at });
  const stream = new SessionStream(ws, sid);
  // session.created and the initial user.message share the session's creation time;
  // every event of the stream (after=0) belongs to the first turn or later ones.
  const first: Sent = { sendAt, acceptedRecv: Date.now(), ms: c.ms, status: c.status, msgSeq: 0, msgAt: ts(c.json.createdAt) };
  const firstTurn = runTurn(cfg, ws, sid, stream, idx, 1, firstKind, first);
  void stream.run();
  let turnNo = 1;
  try {
    let rec = await firstTurn;
    for (;;) {
      if (rec.outcome === "timeout" || rec.outcome === "rejected") await sleep(2000);
      const think = -Math.log(1 - rand()) * cfg.thinkMs;
      await sleep(Math.min(think, cfg.thinkMs * 5));
      if (Date.now() >= endAt) break;
      rec = await runTurn(cfg, ws, sid, stream, idx, ++turnNo, pickKind(cfg, rand()));
    }
  } finally {
    stream.close();
    out({ k: "stream", session: sid, reconnects: stream.reconnects });
  }
}

// ── scheduled tasks ──────────────────────────────────────────────────────────
// Once-schedules are spread over the organizations other than the first (which
// holds the interval tasks), one per organization in turn, so the product's
// per-organization start pacing never holds one back behind another fire.
// Each is recorded at creation ("once_task"), so metrics/schedule-fires.py can
// measure them from the database even when the run is stopped early.
async function schedules(cfg: Cfg, wss: string[], startAt: number, endAt: number) {
  if (cfg.intervalTasks > 0) await intervalSchedules(cfg, wss[0]!);
  if (cfg.schedules <= 0) return;
  const window = cfg.scheduleWindowMs > 0 ? cfg.scheduleWindowMs : Math.max(30_000, endAt - startAt - 120_000);
  const tasks: Array<{ id: string; runAt: number; ws: string }> = [];
  for (let i = 0; i < cfg.schedules; i++) {
    const ws = wss.length > 1 ? wss[1 + (i % (wss.length - 1))]! : wss[0]!;
    const runAt = Math.ceil((startAt + 60_000 + (window * i) / cfg.schedules) / 1000) * 1000;
    const r = await api("create_schedule", "POST", `/v1/workspaces/${ws}/scheduled-tasks`, {
      name: `lt-${cfg.runId}-${i}`, status: "active",
      schedule: { type: "once", runAt: new Date(runAt).toISOString().replace(/\.\d+Z$/, "Z"), timeZone: "UTC" },
      runMode: "new_session_per_run", overlapPolicy: "allow_concurrent",
      agentConfig: { prompt: `Scheduled load test. [[fake ${JSON.stringify({ id: `${cfg.runId}-sched${i}`, ttfbMs: 200, streamMs: 500 })}]]`, resources: [], tools: [], sandboxBackend: "none" },
    });
    if (r.json?.id) {
      tasks.push({ id: r.json.id, runAt, ws });
      out({ k: "once_task", run: cfg.name, ws, taskId: r.json.id, runAt });
    } else out({ k: "error", where: "create_once_task", status: r.status, detail: JSON.stringify(r.json).slice(0, 300), at: Date.now() });
  }
  await sleep(endAt - Date.now() + 30_000);
  for (const t of tasks) {
    const ws = t.ws;
    const r = await api("schedule_runs", "GET", `/v1/workspaces/${ws}/scheduled-tasks/${t.id}/runs`);
    const run = Array.isArray(r.json) ? r.json[0] : null;
    const rec: Json = { k: "schedule", run: cfg.name, taskId: t.id, runAt: t.runAt, firedAt: ts(run?.firedAt), status: run?.status ?? "missing", runs: Array.isArray(r.json) ? r.json.length : 0, session: run?.sessionId ?? null };
    if (run?.sessionId) {
      const ev = await api("get_events", "GET", `/v1/workspaces/${ws}/sessions/${run.sessionId}/events?limit=40`);
      const started = Array.isArray(ev.json) ? ev.json.find((e: Json) => e.type === "turn.started") : null;
      rec.turnStartedAt = ts(started?.occurredAt);
    }
    out(rec);
    await api("pause_schedule", "PATCH", `/v1/workspaces/${ws}/scheduled-tasks/${t.id}`, { status: "paused" });
  }
}

/**
 * Recurring tasks firing every --interval-seconds (cutover rehearsal). Each
 * task is recorded with its start time; chaos/cutover-report.py counts the
 * runs per nominal fire time from the database (no double, no missed) across
 * backend switches. The tasks stay active until the report pauses them.
 */
async function intervalSchedules(cfg: Cfg, ws: string) {
  const startAt = new Date(Math.ceil((Date.now() + 90_000) / 60_000) * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  let made = 0;
  for (let i = 0; i < cfg.intervalTasks; i++) {
    const r = await api("create_schedule", "POST", `/v1/workspaces/${ws}/scheduled-tasks`, {
      name: `lt-${cfg.runId}-every${cfg.intervalSeconds}s-${i}`, status: "active",
      schedule: { type: "interval", everySeconds: cfg.intervalSeconds, startAt },
      runMode: "new_session_per_run", overlapPolicy: "allow_concurrent",
      agentConfig: { prompt: `Recurring load test. [[fake ${JSON.stringify({ id: `${cfg.runId}-every${i}`, ttfbMs: 200, streamMs: 500 })}]]`, resources: [], tools: [], sandboxBackend: "none" },
    });
    if (r.json?.id) {
      made++;
      out({ k: "interval_task", run: cfg.name, ws, taskId: r.json.id, everySeconds: cfg.intervalSeconds, startAt: Date.parse(startAt) });
    } else out({ k: "error", where: "create_interval_task", status: r.status, detail: JSON.stringify(r.json).slice(0, 300), at: Date.now() });
  }
  info(`interval tasks: ${made} every ${cfg.intervalSeconds}s from ${startAt}`);
}

// ── run ──────────────────────────────────────────────────────────────────────
async function workspaces(cfg: Cfg): Promise<string[]> {
  if (cfg.tenants) {
    const list = JSON.parse(await Bun.file(cfg.tenants).text()) as Array<{ workspaceId: string; token: string }>;
    const used = list.slice(0, cfg.tenantCount > 0 ? cfg.tenantCount : list.length);
    for (const t of used) wsTokens.set(t.workspaceId, t.token);
    if (!used.length) throw new Error(`no tenants in ${cfg.tenants}`);
    return used.map((t) => t.workspaceId);
  }
  const me = await api("access_me", "GET", "/v1/access/me");
  const count = Math.max(1, Math.ceil(cfg.sessions / cfg.perWorkspace));
  const list = await api("list_workspaces", "GET", "/v1/workspaces");
  const existing: Json[] = Array.isArray(list.json) ? list.json : (list.json?.workspaces ?? list.json?.items ?? []);
  const byName = new Map(existing.map((w) => [w.name, w.id]));
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const name = `loadtest-${String(i).padStart(3, "0")}`;
    let id = byName.get(name);
    if (!id) {
      const r = await api("create_workspace", "POST", "/v1/workspaces", { name, accountId: me.json?.defaultAccountId });
      id = r.json?.id;
    }
    if (id) ids.push(id);
  }
  if (!ids.length && me.json?.defaultWorkspaceId) ids.push(me.json.defaultWorkspaceId);
  return ids;
}

async function run(opts: Json) {
  if (!KEY) throw new Error("OPENGENI_ACCESS_KEY is required");
  const cfg = config(opts);
  const wss = await workspaces(cfg);
  const startAt = Date.now();
  const endAt = startAt + cfg.durationMs;
  out({ k: "meta", cfg, workspaces: wss.length, startAt, endAt, api: API });
  info(`run ${cfg.name}: ${cfg.sessions} sessions over ${wss.length} workspaces, ${cfg.durationMs / 1000}s`);
  const timer = setInterval(() => info(`api calls ${counters.apiCalls}, errors ${counters.apiErrors}`), 30_000);
  // `kill <pid>` (or chaos/abort) ends a run early but still leaves an end record,
  // so level-collect.sh and analyze work on the partial data.
  process.once("SIGTERM", () => {
    out({ k: "end", at: Date.now(), apiCalls: counters.apiCalls, apiErrors: counters.apiErrors, aborted: true });
    info("aborted by SIGTERM");
    process.exit(0);
  });
  const loops: Promise<void>[] = [];
  // --shard i/n: this process drives sessions with idx % n == i; shard 0 owns schedules.
  if (cfg.shard === 0) loops.push(schedules(cfg, wss, startAt, endAt));
  for (let i = 0; i < cfg.sessions; i++) {
    if (i % cfg.shards !== cfg.shard) continue;
    const rand = rng(cfg.seed * 100_003 + i);
    const delay = (cfg.rampMs * i) / cfg.sessions;
    loops.push(sleep(delay).then(() => sessionLoop(cfg, wss[i % wss.length]!, i, endAt, rand)));
  }
  await Promise.all(loops);
  clearInterval(timer);
  out({ k: "end", at: Date.now(), apiCalls: counters.apiCalls, apiErrors: counters.apiErrors });
  info("done");
  // Closed SSE sockets can keep Bun's event loop alive; leave right away so a
  // late SIGTERM cannot append a second (aborted) end record.
  process.exit(0);
}

/**
 * Wake storm: create N idle sessions, then wake all of them with a message at
 * the same instant (a barrier). Records one "storm" turn per session.
 */
async function storm(opts: Json) {
  if (!KEY) throw new Error("OPENGENI_ACCESS_KEY is required");
  const cfg = config({ "ttfb-ms": 200, "stream-ms": 1000, chunks: 3, ...opts, timers: 0, human: 0, cancel: 0, schedules: 0 });
  const wss = await workspaces(cfg);
  const startAt = Date.now();
  out({ k: "meta", cfg, workspaces: wss.length, startAt, endAt: startAt, api: API, mode: "storm" });
  const ready: Array<{ ws: string; sid: string; stream: SessionStream; idx: number }> = [];
  await Promise.all(
    Array.from({ length: cfg.sessions }, async (_, i) => {
      if (i % cfg.shards !== cfg.shard) return;
      await sleep((cfg.rampMs * i) / cfg.sessions);
      const ws = wss[i % wss.length]!;
      const sendAt = Date.now();
      const c = await api("create_session", "POST", `/v1/workspaces/${ws}/sessions`, {
        sandboxBackend: "none", metadata: { loadRun: cfg.runId, loadName: cfg.name, loadIdx: i }, initialMessage: directive(turnId(cfg, i, 1), cfg, "normal"),
      });
      if (c.status >= 300 || !c.json?.id) return;
      const stream = new SessionStream(ws, c.json.id);
      const first = runTurn(cfg, ws, c.json.id, stream, i, 1, "normal", { sendAt, acceptedRecv: Date.now(), ms: c.ms, status: c.status, msgSeq: 0, msgAt: ts(c.json.createdAt) });
      void stream.run();
      const rec = await first;
      if (rec.outcome === "completed") ready.push({ ws, sid: c.json.id, stream, idx: i });
    }),
  );
  // let every session go idle (workflow closes) before the barrier
  const barrier = Number(opts["barrier-at"] ?? Date.now() + num(opts["idle-ms"], 20_000));
  info(`storm ${cfg.name}: ${ready.length} idle sessions, waking at ${new Date(barrier).toISOString()}`);
  out({ k: "storm", at: barrier, sessions: ready.length });
  await Promise.all(ready.map(async (s) => {
    await sleep(barrier - Date.now());
    await runTurn(cfg, s.ws, s.sid, s.stream, s.idx, 2, "normal");
    s.stream.close();
  }));
  out({ k: "end", at: Date.now(), apiCalls: counters.apiCalls, apiErrors: counters.apiErrors });
}

function config(opts: Json): Cfg {
  return {
    name: String(opts.name ?? `run${Date.now()}`),
    // --run-id is shared by all shards of one run (run-level.sh passes it).
    runId: String(opts["run-id"] ?? opts.name ?? `run${Date.now()}`),
    sessions: num(opts.sessions, 10),
    durationMs: num(opts.duration, 300) * 1000,
    rampMs: num(opts.ramp, 60) * 1000,
    thinkMs: num(opts["think-ms"], 3000),
    ttfbMs: num(opts["ttfb-ms"], 1000),
    streamMs: num(opts["stream-ms"], 26_000),
    chunks: num(opts.chunks, 26),
    timerShare: num(opts.timers, 0.05),
    humanShare: num(opts.human, 0.02),
    cancelShare: num(opts.cancel, 0.03),
    timerSeconds: num(opts["timer-seconds"], 30),
    turnTimeoutMs: num(opts["turn-timeout"], 180) * 1000,
    seed: num(opts.seed, 42),
    perWorkspace: num(opts["per-workspace"], 25),
    schedules: num(opts.schedules, 10),
    shard: Number(String(opts.shard ?? "0/1").split("/")[0]),
    shards: Number(String(opts.shard ?? "0/1").split("/")[1]),
    tenants: opts.tenants && opts.tenants !== true ? String(opts.tenants) : "",
    tenantCount: num(opts["tenant-count"], 0),
    intervalTasks: num(opts["interval-tasks"], 0),
    intervalSeconds: num(opts["interval-seconds"], 60),
    scheduleWindowMs: num(opts["schedule-window"], 0) * 1000,
  };
}

// ── analyze ──────────────────────────────────────────────────────────────────
function pct(values: number[]): Json {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return { n: 0 };
  const q = (p: number) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))]!;
  const r = (x: number) => Math.round(x);
  return { n: v.length, p50: r(q(0.5)), p95: r(q(0.95)), p99: r(q(0.99)), max: r(v[v.length - 1]!) };
}

async function analyze(files: string[]) {
  const recs: Json[] = [];
  for (const f of files) {
    for (const line of (await Bun.file(f).text()).split("\n")) if (line.trim()) recs.push(JSON.parse(line));
  }
  const meta = recs.find((r) => r.k === "meta");
  const end = recs.find((r) => r.k === "end");
  const turns = recs.filter((r) => r.k === "turn");
  const ok = turns.filter((t) => t.outcome === "completed" || t.outcome === "cancelled");
  const d = (a: unknown, b: unknown) => (typeof a === "number" && typeof b === "number" ? a - b : NaN);
  const apiByOp: Json = {};
  for (const r of recs.filter((r) => r.k === "api")) (apiByOp[r.op] ??= []).push(r.ms);
  const durationS = meta && end ? (end.at - meta.startAt) / 1000 : NaN;
  const normal = turns.filter((t) => t.kind === "normal");
  const timers = turns.filter((t) => t.kind === "timer");
  const humans = turns.filter((t) => t.kind === "human");
  const cancels = turns.filter((t) => t.kind === "cancel");
  const scheds = recs.filter((r) => r.k === "schedule");
  const summary: Json = {
    run: meta?.cfg?.name, sessions: meta?.cfg?.sessions, durationS: Math.round(durationS),
    turns: { total: turns.length, byOutcome: count(turns.map((t) => t.outcome)), byKind: count(turns.map((t) => t.kind)), doubleStarts: turns.filter((t) => t.doubleStart).length },
    throughputTurnsPerS: Math.round((ok.length / durationS) * 100) / 100,
    apiErrors: recs.filter((r) => r.k === "error" && r.where !== "stream").length,
    streamErrors: recs.filter((r) => r.k === "error" && r.where === "stream").length,
    apiLatencyMs: Object.fromEntries(Object.entries(apiByOp).map(([k, v]) => [k, pct(v as number[])])),
    // message accepted by the API (server time of user.message) → turn.started (server)
    messageToTurnStartMs: pct(turns.map((t) => d(t.startedAt, t.msgAt))),
    // client send → turn.started received over SSE (what a user sees)
    clientSendToTurnStartedRecvMs: pct(turns.map((t) => d(t.startedRecv, t.sendAt))),
    stage1_clientSendToAcceptedMs: pct(turns.map((t) => d(t.acceptedRecv, t.sendAt))),
    stage1to5_acceptedToTurnStartedMs: pct(turns.map((t) => d(t.startedAt, t.msgAt))),
    stage5to7_turnStartedToModelRequestMs: pct(turns.map((t) => d(t.modelReqAt, t.startedAt))),
    stage7to8_modelRequestToFirstDeltaRecvMs: pct(normal.map((t) => d(t.firstDeltaRecv, t.modelReqAt))),
    timeToFirstStreamedEventMs: pct(normal.map((t) => d(t.firstDeltaRecv, t.sendAt))),
    turnDurationMs: pct(normal.map((t) => d(t.completedAt, t.startedAt))),
    endToEndTurnMs: pct(normal.map((t) => d(t.completedRecv, t.sendAt))),
    timerLatenessMs: {
      waitTimerFired: pct(timers.map((t) => d(t.waitFinishedAt, t.deadlineAt))),
      waitTimerNextTurnStarted: pct(timers.map((t) => d(t.followStartedAt, t.deadlineAt))),
      humanInputExpired: pct(humans.map((t) => d(t.waitFinishedAt, t.deadlineAt))),
      humanInputTurnResumed: pct(humans.map((t) => d(t.followStartedAt, t.deadlineAt))),
      missed: timers.filter((t) => t.deadlineAt && !t.waitFinishedAt).length + humans.filter((t) => t.deadlineAt && !t.waitFinishedAt).length,
    },
    cancelToStopMs: {
      serverStop: pct(cancels.map((t) => d(t.stoppedAt, t.cancelSentAt))),
      clientSeesStop: pct(cancels.map((t) => d(t.stoppedRecv, t.cancelSentAt))),
      notStopped: cancels.filter((t) => t.cancelSentAt && t.stoppedAt === undefined).length,
      resumedTurnCompleted: cancels.filter((t) => t.outcome === "completed").length,
    },
    scheduledTaskFireDelayMs: {
      fired: pct(scheds.map((s) => d(s.firedAt, s.runAt))),
      turnStarted: pct(scheds.map((s) => d(s.turnStartedAt, s.runAt))),
      missing: scheds.filter((s) => !s.firedAt).length,
      total: scheds.length,
    },
    streamReconnects: recs.filter((r) => r.k === "stream").reduce((a, r) => a + (r.reconnects ?? 0), 0),
  };
  console.log(JSON.stringify(summary, null, 2));
}
function count(xs: string[]): Json {
  const m: Json = {};
  for (const x of xs) m[x] = (m[x] ?? 0) + 1;
  return m;
}

const { cmd, opts, rest } = parseArgs(process.argv.slice(2));
if (cmd === "run") await run(opts);
else if (cmd === "storm") await storm(opts);
else if (cmd === "analyze") await analyze(rest);
else if (cmd === "pause-tasks") {
  // Pause the interval tasks recorded in NDJSON files (through the API, so the
  // owning engine sees it): bun loadgen.ts pause-tasks [--tenants f] run.ndjson...
  if (opts.tenants && opts.tenants !== true) {
    for (const t of JSON.parse(await Bun.file(String(opts.tenants)).text()) as Array<{ workspaceId: string; token: string }>) wsTokens.set(t.workspaceId, t.token);
  }
  for (const f of rest) {
    for (const line of (await Bun.file(f).text()).split("\n")) {
      if (!line.includes('"interval_task"')) continue;
      const t = JSON.parse(line);
      const r = await api("pause_schedule", "PATCH", `/v1/workspaces/${t.ws}/scheduled-tasks/${t.taskId}`, { status: "paused" });
      info(`paused ${t.taskId}: ${r.status}`);
    }
  }
} else {
  console.error("usage: bun loadgen.ts run --name N --sessions N --duration S [--ramp S --think-ms --ttfb-ms --stream-ms --chunks --timers 0.05 --human 0.02 --cancel 0.03 --timer-seconds 30 --schedules 10 --schedule-window S --per-workspace 25 --seed 42 --tenants f --tenant-count n --interval-tasks n --interval-seconds 60]\n       bun loadgen.ts analyze run.ndjson...\n       bun loadgen.ts pause-tasks [--tenants f] run.ndjson...");
  process.exit(2);
}
