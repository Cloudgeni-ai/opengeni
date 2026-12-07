#!/usr/bin/env python3
"""Markdown report for one level directory produced by run-level.sh / chaos scripts.

    report.py <results/level-dir> > report.md
"""
import csv, json, os, sys

d = sys.argv[1]


def load(name, default=None):
    p = os.path.join(d, name)
    if not os.path.exists(p):
        return default
    with open(p) as f:
        return json.load(f)


def tsv(path):
    p = os.path.join(d, path)
    if not os.path.exists(p):
        return []
    with open(p) as f:
        return list(csv.DictReader(f, delimiter="\t"))


def row(label, s, unit="ms"):
    if not s or not s.get("n"):
        return f"| {label} | – | – | – | – | 0 |"
    return f"| {label} | {s['p50']} | {s['p95']} | {s['p99']} | {s['max']} | {s['n']} |"


s = load("summary.json", {})
lvl = load("level.json", {})
st = load("stages.json")
out = []
P = out.append
P(f"## {s.get('run', os.path.basename(d))}: {s.get('sessions')} sessions, {s.get('durationS')} s")
P("")
t = s.get("turns", {})
P(f"Turns {t.get('total')} ({t.get('byOutcome')}), throughput {s.get('throughputTurnsPerS')} turns/s, double starts seen by client {t.get('doubleStarts')}, API errors {s.get('apiErrors')}, stream errors {s.get('streamErrors')}, stream reconnects {s.get('streamReconnects')}.")
P("")
P("| Metric (ms) | p50 | p95 | p99 | max | n |")
P("|---|---|---|---|---|---|")
for op, v in sorted((s.get("apiLatencyMs") or {}).items()):
    if op in ("send_message", "create_session", "control_pause", "control_resume", "create_schedule"):
        P(row(f"API {op}", v))
P(row("Message accepted → turn.started (dispatch)", s.get("messageToTurnStartMs")))
P(row("Client send → turn.started received", s.get("clientSendToTurnStartedRecvMs")))
P(row("turn.started → first model request", s.get("stage5to7_turnStartedToModelRequestMs")))
P(row("Client send → first streamed delta (TTFE)", s.get("timeToFirstStreamedEventMs")))
tl = s.get("timerLatenessMs", {})
P(row("Timer lateness: wait_for_input fired", tl.get("waitTimerFired")))
P(row("Timer lateness: next turn started", tl.get("waitTimerNextTurnStarted")))
P(row("Human-input expiry lateness", tl.get("humanInputExpired")))
P(row("Human-input expiry → turn resumed", tl.get("humanInputTurnResumed")))
c = s.get("cancelToStopMs", {})
P(row("Stop (pause) → attempt quiesced", c.get("serverStop")))
sc = s.get("scheduledTaskFireDelayMs", {})
P(row("Scheduled task: runAt → fired", sc.get("fired")))
P(row("Scheduled task: runAt → turn.started", sc.get("turnStarted")))
P(row("Turn duration (fake model)", s.get("turnDurationMs")))
P("")
P(f"Missed timers {tl.get('missed')}; stops not observed {c.get('notStopped')}; schedules missing {sc.get('missing')}/{sc.get('total')}.")
if st and st.get("samples"):
    P("")
    P(f"Stage breakdown from Temporal history ({st['samples']} sampled follow-up messages; ms from message accepted):")
    P("")
    P("| Stage | cumulative p50 | p95 | p99 | increment p50 | p95 | p99 |")
    P("|---|---|---|---|---|---|---|")
    names = {"signal": "2 wake signal recorded", "loopTaskStarted": "3a loop task started", "workFound": "3b work found (peek)", "turnDispatched": "4 runAgentTurn scheduled",
             "turnWorkerStarted": "5a turn worker picked up", "turnStartedEvent": "5b turn.started (claimed)", "modelRequest": "7 first model request"}
    for k, label in names.items():
        a, b = st["cumulativeFromAcceptedMs"].get(k, {}), st["stageIncrementMs"].get(k, {})
        P(f"| {label} | {a.get('p50','–')} | {a.get('p95','–')} | {a.get('p99','–')} | {b.get('p50','–')} | {b.get('p95','–')} | {b.get('p99','–')} |")

acc = tsv("accounting.tsv")
if acc:
    P("")
    P("Accounting (database): " + ", ".join(f"{k}={v}" for k, v in acc[0].items()))

az = tsv("azure-pg-summary.tsv")
if az:
    P("")
    P("Postgres (Azure Monitor, 1-minute grain): " + "; ".join(f"{r['metric']} avg {r['avg_of_avg']} max {r['max_of_max']}" for r in az if r["metric"] in ("cpu_percent", "memory_percent", "iops", "read_iops", "write_iops", "disk_iops_consumed_percentage", "active_connections", "storage_used", "tps", "deadlocks")))

pr = tsv("prom-summary.tsv")
if pr:
    P("")
    P("| Component | CPU cores avg | CPU max | memory GiB avg | memory max |")
    P("|---|---|---|---|---|")
    cpu = {r["series"]: r for r in pr if r["query"] == "cpu_cores_by_component"}
    mem = {r["series"]: r for r in pr if r["query"] == "memory_bytes_by_component"}
    for comp in sorted(set(cpu) | set(mem)):
        cc, mm = cpu.get(comp, {}), mem.get(comp, {})
        g = lambda v: f"{float(v) / 2**30:.2f}" if v else "–"
        P(f"| {comp} | {cc.get('avg','–')} | {cc.get('max','–')} | {g(mm.get('avg'))} | {g(mm.get('max'))} |")
    other = [r for r in pr if r["query"] not in ("cpu_cores_by_component", "memory_bytes_by_component")]
    if other:
        P("")
        P("Gauges: " + "; ".join(f"{r['query']}[{r['series']}] avg {r['avg']} max {r['max']}" for r in other))


def statements(db):
    before = {r["queryid"]: r for r in tsv(f"sql-before/{db}-statements.tsv") if "queryid" in r}
    after = [r for r in tsv(f"sql-after/{db}-statements.tsv") if "queryid" in r]
    dur = max(1, s.get("durationS") or 1)
    rows = []
    for r in after:
        b = before.get(r["queryid"], {})
        dc = int(r["calls"]) - int(b.get("calls", 0) or 0)
        dt = float(r["total_ms"]) - float(b.get("total_ms", 0) or 0)
        if dc > 0:
            rows.append((dt, dc, r["query"]))
    rows.sort(reverse=True)
    total_calls = sum(x[1] for x in rows)
    return rows[:8], total_calls / dur


for db in ("opengeni", "temporal"):
    top, rate = statements(db)
    if top:
        P("")
        P(f"Top statements in `{db}` by time during the run (≈{rate:.0f} calls/s across the top 60 statements):")
        P("")
        P("| total ms | calls | calls/s | mean ms | query |")
        P("|---|---|---|---|---|")
        dur = max(1, s.get("durationS") or 1)
        for dt, dc, q in top:
            P(f"| {dt:.0f} | {dc} | {dc / dur:.1f} | {dt / dc:.2f} | `{q[:110].replace('|', '/')}` |")

for db in ("opengeni", "temporal"):
    before = {r["relname"]: r for r in tsv(f"sql-before/{db}-tables.tsv")}
    after = tsv(f"sql-after/{db}-tables.tsv")
    if after:
        P("")
        P(f"Hot tables in `{db}` (after the run; deltas over the run):")
        P("")
        P("| table | live | dead | Δins | Δupd | Δdel | Δautovacuum | size MiB |")
        P("|---|---|---|---|---|---|---|---|")
        def delta(r, k):
            return int(r[k]) - int(before.get(r["relname"], {}).get(k, 0) or 0)
        ranked = sorted(after, key=lambda r: -(delta(r, "n_tup_ins") + delta(r, "n_tup_upd") + delta(r, "n_tup_del")))
        for r in ranked[:10]:
            P(f"| {r['relname']} | {r['n_live_tup']} | {r['n_dead_tup']} | {delta(r,'n_tup_ins')} | {delta(r,'n_tup_upd')} | {delta(r,'n_tup_del')} | {delta(r,'autovacuum_count')} | {int(r['total_bytes']) / 2**20:.1f} |")

conns = tsv("sql-mid/connections.tsv") or tsv("sql-after/connections.tsv")
if conns:
    P("")
    agg = {}
    for r in conns:
        key = f"{r['datname']}/{r['application_name']}"
        agg[key] = agg.get(key, 0) + int(r["count"])
    P(f"Connections under load ({sum(agg.values())} client backends) by database/application: " + ", ".join(f"{k}={v}" for k, v in sorted(agg.items(), key=lambda x: -x[1])))

waits = tsv("waits.tsv")
if waits:
    samples = len({r["at"] for r in waits})
    agg = {}
    for r in waits:
        key = (r["usename"], r["wait_type"], r["wait_event"])
        agg.setdefault(key, []).append(int(r["count"]))
    P("")
    P(f"Active Postgres sessions by wait event ({samples} samples during the run; mean and max sessions per sample):")
    P("")
    P("| user | wait type | wait event | mean | max |")
    P("|---|---|---|---|---|")
    for (u, t, e), v in sorted(agg.items(), key=lambda kv: -sum(kv[1]))[:12]:
        P(f"| {u} | {t} | {e} | {sum(v) / samples:.1f} | {max(v)} |")
print("\n".join(out))
